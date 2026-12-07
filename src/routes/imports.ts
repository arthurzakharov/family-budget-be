import { Hono } from "hono";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { accounts, expenseEntries } from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, chosenUserId } from "@/lib/access";
import { fillUncategorized, placeIdFor } from "@/lib/places";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import { readStatement, type Statement } from "@/lib/statements";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type {
  CurrencyCode,
  ImportPreview,
  ImportResult,
} from "@/types/responses";

/** Statements are small; this keeps a wrong file from filling the memory. */
export const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;

const file = z
  .instanceof(File, { error: "errors.importFile" })
  .refine((f) => f.size > 0 && f.size <= MAX_STATEMENT_BYTES, {
    error: "errors.importFile",
  });

const previewSchema = z.object({
  file,
  /** The account it would go into, to count rows imported there before. */
  accountId: Schemas.accountId.optional(),
});

const importSchema = z.object({
  file,
  accountId: Schemas.accountId,
  groupId: Schemas.groupId,
  userId: Schemas.recordUserId,
});

/**
 * Bank statements turned into entries. A preview reads a statement and says
 * what it holds; an import adds its rows as entries of one group, user and
 * account. Rows imported into the account before are left out, so importing
 * a statement twice (or two that overlap) adds every row once. Each row's
 * description becomes its place, and the entry takes the category the place
 * suggests for its kind, or none, waiting for the admin to give the place one.
 * Both are for non-viewers, within their groups.
 */
export function createImportRoutes(db: Db) {
  async function read(f: File): Promise<Statement> {
    return readStatement(await f.text());
  }

  /** The workspace's account, or 400 `errors.account`. */
  async function findAccount(user: CurrentUser, id: string) {
    const [found] = await db
      .select({
        id: accounts.id,
        kind: accounts.kind,
        currency: accounts.currency,
      })
      .from(accounts)
      .where(
        and(eq(accounts.id, id), eq(accounts.workspaceId, user.workspaceId)),
      );
    if (!found) throw new ApiError(400, "errors.account");
    return found;
  }

  /** Of these row fingerprints, those already imported into the account. */
  async function importedKeys(
    accountId: string,
    keys: string[],
  ): Promise<number> {
    if (keys.length === 0) return 0;
    const found = await db
      .select({ key: expenseEntries.importKey })
      .from(expenseEntries)
      .where(
        and(
          eq(expenseEntries.accountId, accountId),
          inArray(expenseEntries.importKey, keys),
        ),
      );
    return found.length;
  }

  const currenciesOf = (statement: Statement): CurrencyCode[] => [
    ...new Set(statement.rows.map((r) => r.currency)),
  ];

  const editor = requireUser(db, { edit: true });

  return new Hono<AppEnv>()
    .post(
      "/expenses/imports/preview",
      editor,
      validate("form", previewSchema),
      async (c) => {
        const { file: f, accountId } = c.req.valid("form");
        const statement = await read(f);
        const dates = statement.rows.map((r) => r.date).toSorted();
        const duplicates = accountId
          ? await importedKeys(
              (await findAccount(c.var.user, accountId)).id,
              statement.rows.map((r) => r.key),
            )
          : 0;
        return c.json<ImportPreview>({
          format: statement.format,
          columns: statement.columns,
          rows: statement.rows.length,
          skipped: statement.skipped,
          duplicates,
          currencies: currenciesOf(statement),
          from: dates[0] ?? null,
          till: dates.at(-1) ?? null,
        });
      },
    )
    .post(
      "/expenses/imports",
      editor,
      validate("form", importSchema),
      async (c) => {
        const { file: f, accountId, groupId, userId } = c.req.valid("form");
        const user = c.var.user;
        const statement = await read(f);
        if (!statement.format) throw new ApiError(400, "errors.importFormat");
        const account = await findAccount(user, accountId);
        if (statement.rows.some((r) => r.currency !== account.currency)) {
          throw new ApiError(400, "errors.importCurrency");
        }
        await assertUsableGroup(db, user, groupId);
        const owner = (await chosenUserId(db, user, userId)) ?? user.id;

        // One place per name; new names make new places.
        const placeIds = new Map<string, string | null>();
        for (const { place } of statement.rows) {
          const name = place.toLowerCase();
          if (!placeIds.has(name)) {
            placeIds.set(name, await placeIdFor(db, user.workspaceId, place));
          }
        }

        const added =
          statement.rows.length === 0
            ? []
            : await db
                .insert(expenseEntries)
                .values(
                  statement.rows.map((r) => ({
                    workspaceId: user.workspaceId,
                    userId: owner,
                    groupId,
                    date: r.date,
                    kind: r.kind,
                    categoryId: null,
                    amountCents: r.amountCents,
                    currency: account.currency,
                    source: account.kind,
                    accountId: account.id,
                    placeId: placeIds.get(r.place.toLowerCase())!,
                    importKey: r.key,
                  })),
                )
                .onConflictDoNothing()
                .returning({ id: expenseEntries.id });

        // The new entries take their places' categories.
        const ids = added.map((e) => e.id);
        const usedPlaces = [...placeIds.values()].filter((id) => id !== null);
        await fillUncategorized(db, usedPlaces);
        const uncategorized =
          ids.length === 0
            ? []
            : await db
                .select({ id: expenseEntries.id })
                .from(expenseEntries)
                .where(
                  and(
                    inArray(expenseEntries.id, ids),
                    isNull(expenseEntries.categoryId),
                  ),
                );

        return c.json<ImportResult>(
          {
            format: statement.format,
            added: ids.length,
            duplicates: statement.rows.length - ids.length,
            skipped: statement.skipped,
            uncategorized: uncategorized.length,
          },
          201,
        );
      },
    );
}
