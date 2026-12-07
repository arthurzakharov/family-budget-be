import { Hono } from "hono";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { accounts, expenseEntries, transfers } from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, chosenUserId } from "@/lib/access";
import { findLikeEntries, findLikeTransfers } from "@/lib/lookalikes";
import { fillUncategorized, placeIdFor } from "@/lib/places";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import {
  readStatement,
  type Statement,
  type StatementRow,
} from "@/lib/statements";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type {
  CurrencyCode,
  ImportPreview,
  ImportResult,
  ImportSuspect,
  MoneySource,
} from "@/types/responses";

/** Statements are small; this keeps a wrong file from filling the memory. */
export const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;

const file = z
  .instanceof(File, { error: "errors.importFile" })
  .refine((f) => f.size > 0 && f.size <= MAX_STATEMENT_BYTES, {
    error: "errors.importFile",
  });

/** The other account of transfer rows (e.g. where top-ups come from). */
const transferAccountId = z
  .uuid({ error: "errors.importTransferAccount" })
  .optional();

const previewSchema = z.object({
  file,
  /** The account it would go into, to find rows that are there already. */
  accountId: Schemas.accountId.optional(),
  /** With `accountId`, also finds transfers that are there already. */
  transferAccountId,
});

const importSchema = z.object({
  file,
  accountId: Schemas.accountId,
  /** Needed when there are transfer rows. */
  transferAccountId,
  groupId: Schemas.groupId,
  userId: Schemas.recordUserId,
  /** Keys of suspects (see `ImportPreview.suspects`) that are separate payments, to import anyway. */
  keep: z
    .union([z.string(), z.array(z.string())], { error: "errors.importKeep" })
    .optional()
    .transform((keys) => new Set(keys === undefined ? [] : [keys].flat())),
});

type ImportAccount = { id: string; kind: MoneySource; currency: CurrencyCode };

/** A transfer row's two ends: money in comes from the other account; money out goes to it. */
const endsOf = (
  row: StatementRow,
  account: ImportAccount,
  other: ImportAccount,
): [ImportAccount, ImportAccount] =>
  row.kind === "income" ? [other, account] : [account, other];

/**
 * Bank statements turned into entries. A preview reads a statement and says
 * what it holds; an import adds its rows as entries of one group, user and
 * account. Rows imported before are left out, so importing a statement twice
 * (or two that overlap) adds every row once. Rows that look like a record
 * already there (one added by hand, say) are suspects: the preview lists
 * them, and the import leaves them out unless the user keeps them. Each row's description becomes
 * its place, and the entry takes the category the place suggests for its
 * kind, or none, waiting for the admin to give the place one. Rows that move
 * money between the household's own accounts (top-ups) become transfers
 * between the account and `transferAccountId` instead.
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

  /**
   * The other account of a statement's transfers, or 400
   * `errors.importTransferAccount` when it is missing or the import's own
   * account, `errors.account` when it is not the workspace's and
   * `errors.importCurrency` when it is in another currency.
   */
  async function findTransferAccount(
    user: CurrentUser,
    account: ImportAccount,
    id: string | undefined,
  ): Promise<ImportAccount> {
    if (id === undefined || id === account.id) {
      throw new ApiError(400, "errors.importTransferAccount");
    }
    const other = await findAccount(user, id);
    if (other.currency !== account.currency) {
      throw new ApiError(400, "errors.importCurrency");
    }
    return other;
  }

  /**
   * Keys of the statement's rows imported before: entries into the account,
   * transfers into the workspace.
   */
  async function importedBefore(
    user: CurrentUser,
    accountId: string,
    statement: Statement,
  ): Promise<Set<string | null>> {
    const keys = (transfer: boolean) =>
      statement.rows.filter((r) => r.transfer === transfer).map((r) => r.key);
    const [entryKeys, transferKeys] = [keys(false), keys(true)];
    const [entries, moves] = await Promise.all([
      entryKeys.length === 0
        ? []
        : db
            .select({ key: expenseEntries.importKey })
            .from(expenseEntries)
            .where(
              and(
                eq(expenseEntries.accountId, accountId),
                inArray(expenseEntries.importKey, entryKeys),
              ),
            ),
      transferKeys.length === 0
        ? []
        : db
            .select({ key: transfers.importKey })
            .from(transfers)
            .where(
              and(
                eq(transfers.workspaceId, user.workspaceId),
                inArray(transfers.importKey, transferKeys),
              ),
            ),
    ]);
    return new Set([...entries, ...moves].map((r) => r.key));
  }

  /**
   * What importing the statement into `account` would do: the rows not
   * imported before, how many were, and which of the new ones look like a
   * record already there. Transfer rows are only compared with `other`.
   */
  async function plan(
    user: CurrentUser,
    statement: Statement,
    account: ImportAccount,
    other: ImportAccount | null,
  ) {
    const before = await importedBefore(user, account.id, statement);
    const fresh = statement.rows.filter((r) => !before.has(r.key));
    const entryRows = fresh.filter((r) => !r.transfer);
    const transferRows = other ? fresh.filter((r) => r.transfer) : [];
    const [entryMatches, transferMatches] = await Promise.all([
      findLikeEntries(db, user, entryRows),
      findLikeTransfers(
        db,
        user,
        transferRows.map((r) => {
          const [from, to] = endsOf(r, account, other!);
          return {
            date: r.date,
            amountCents: r.amountCents,
            currency: r.currency,
            fromAccountId: from.id,
            toAccountId: to.id,
          };
        }),
      ),
    ]);
    const suspects: ImportSuspect[] = [
      ...entryRows.map((r, i) => [r, entryMatches[i]!] as const),
      ...transferRows.map((r, i) => [r, transferMatches[i]!] as const),
    ]
      .filter(([, matches]) => matches.length > 0)
      .map(([r, matches]) => ({
        key: r.key,
        date: r.date,
        kind: r.kind,
        amountCents: r.amountCents,
        currency: r.currency,
        place: r.place,
        transfer: r.transfer,
        matches,
      }))
      .toSorted((a, b) => a.date.localeCompare(b.date));
    return {
      fresh,
      duplicates: statement.rows.length - fresh.length,
      suspects,
    };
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
        const { file: f, accountId, transferAccountId } = c.req.valid("form");
        const user = c.var.user;
        const statement = await read(f);
        const dates = statement.rows.map((r) => r.date).toSorted();
        let found = { duplicates: 0, suspects: [] as ImportSuspect[] };
        if (accountId) {
          const account = await findAccount(user, accountId);
          const other =
            transferAccountId && statement.rows.some((r) => r.transfer)
              ? await findTransferAccount(user, account, transferAccountId)
              : null;
          found = await plan(user, statement, account, other);
        }
        return c.json<ImportPreview>({
          format: statement.format,
          columns: statement.columns,
          rows: statement.rows.length,
          transfers: statement.rows.filter((r) => r.transfer).length,
          skipped: statement.skipped,
          duplicates: found.duplicates,
          suspects: found.suspects,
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
        const {
          file: f,
          accountId,
          transferAccountId,
          groupId,
          userId,
          keep,
        } = c.req.valid("form");
        const user = c.var.user;
        const statement = await read(f);
        if (!statement.format) throw new ApiError(400, "errors.importFormat");
        const account = await findAccount(user, accountId);
        if (statement.rows.some((r) => r.currency !== account.currency)) {
          throw new ApiError(400, "errors.importCurrency");
        }
        // Transfers need the other account: another one of the workspace, in the same currency.
        const other = statement.rows.some((r) => r.transfer)
          ? await findTransferAccount(user, account, transferAccountId)
          : null;
        await assertUsableGroup(db, user, groupId);
        const owner = (await chosenUserId(db, user, userId)) ?? user.id;

        // New rows, without the suspects the user did not keep.
        const { fresh, suspects } = await plan(user, statement, account, other);
        const dropped = new Set(
          suspects.filter((s) => !keep.has(s.key)).map((s) => s.key),
        );
        const rows = fresh.filter((r) => !dropped.has(r.key));
        const entryRows = rows.filter((r) => !r.transfer);
        const transferRows = rows.filter((r) => r.transfer);

        const moved =
          transferRows.length === 0
            ? []
            : await db
                .insert(transfers)
                .values(
                  transferRows.map((r) => {
                    const [from, to] = endsOf(r, account, other!);
                    return {
                      workspaceId: user.workspaceId,
                      userId: owner,
                      groupId,
                      date: r.date,
                      fromSide: from.kind,
                      fromAccountId: from.id,
                      toSide: to.kind,
                      toAccountId: to.id,
                      amountCents: r.amountCents,
                      currency: account.currency,
                      importKey: r.key,
                    };
                  }),
                )
                .onConflictDoNothing()
                .returning({ id: transfers.id });

        // One place per name; new names make new places.
        const placeIds = new Map<string, string | null>();
        for (const { place } of entryRows) {
          const name = place.toLowerCase();
          if (!placeIds.has(name)) {
            placeIds.set(name, await placeIdFor(db, user.workspaceId, place));
          }
        }

        const added =
          entryRows.length === 0
            ? []
            : await db
                .insert(expenseEntries)
                .values(
                  entryRows.map((r) => ({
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
                    startedAt: r.startedAt,
                    completedAt: r.completedAt,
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
            transfers: moved.length,
            duplicates: statement.rows.length - ids.length - moved.length,
            skipped: statement.skipped,
            uncategorized: uncategorized.length,
          },
          201,
        );
      },
    );
}
