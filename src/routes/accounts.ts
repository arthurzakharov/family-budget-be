import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import {
  accountIcons,
  accountPurpose,
  accounts,
  moneySource,
} from "@/db/schema";
import { ApiError } from "@/errors";
import { recordId } from "@/lib/access";
import { accountBalances, usedAccounts, usedPurposes } from "@/lib/accounts";
import { recordCurrency } from "@/lib/currencies";
import { ICON_HEADERS, iconSchema, iconType } from "@/lib/icons";
import * as Schemas from "@/lib/schemas";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { Account, AccountPurpose } from "@/types/responses";

const purpose = z.enum(accountPurpose.enumValues, {
  error: "errors.accountPurpose",
});

/** At least one purpose, each once, in list order. */
const purposes = z
  .array(purpose, { error: "errors.accountPurposes" })
  .min(1, { error: "errors.accountPurposes" })
  .transform((picked) =>
    accountPurpose.enumValues.filter((p) => picked.includes(p)),
  );

/**
 * Editing keeps the kind and currency: they never change. The IBANs, the
 * purposes and the opening balance and its day stay when left out.
 */
const accountSchema = z.object({
  name: Schemas.name,
  iban: Schemas.iban.optional(),
  debitIban: Schemas.iban.optional(),
  purposes: purposes.optional(),
  openingBalanceCents: Schemas.balanceCents.optional(),
  openingDate: Schemas.date("errors.openingDate").nullable().optional(),
});

const newAccountSchema = accountSchema.extend({
  kind: z.enum(moneySource.enumValues, { error: "errors.accountKind" }),
  currency: Schemas.currency,
});

const accountColumns = {
  id: accounts.id,
  kind: accounts.kind,
  name: accounts.name,
  currency: accounts.currency,
  iban: accounts.iban,
  debitIban: accounts.debitIban,
  openingBalanceCents: accounts.openingBalanceCents,
  openingDate: accounts.openingDate,
  purposes: accounts.purposes,
};

const ACCOUNT_NOT_FOUND = "errors.accountNotFound";

/**
 * Accounts (bank accounts and cash) with their purposes. Everyone reads them
 * with their balances (see `accountBalances`), only the admin adds, edits and
 * deletes them; an account a record uses cannot be deleted.
 */
export function createAccountRoutes(db: Db) {
  /** The workspace's accounts, with their balances. */
  async function listAccounts(workspaceId: string): Promise<Account[]> {
    const [all, used, balances] = await Promise.all([
      db
        .select({ ...accountColumns, iconAt: accountIcons.updatedAt })
        .from(accounts)
        .leftJoin(accountIcons, eq(accountIcons.accountId, accounts.id))
        .where(eq(accounts.workspaceId, workspaceId))
        .orderBy(accounts.createdAt, accounts.id),
      usedAccounts(db, workspaceId),
      accountBalances(db, workspaceId),
    ]);
    return all.map(({ iconAt, ...a }) => ({
      ...a,
      balanceCents: balances.get(a.id) ?? 0,
      iconVersion: iconAt ? String(iconAt.getTime()) : null,
      inUse: used.has(a.id),
    }));
  }

  /** One account, as listed. */
  async function listedAccount(workspaceId: string, id: string) {
    const all = await listAccounts(workspaceId);
    return all.find((a) => a.id === id)!;
  }

  /** The workspace's account with `id`, or 404. */
  async function findAccount(workspaceId: string, id: string) {
    const all = await listAccounts(workspaceId);
    const found = all.find((a) => a.id === id);
    if (!found) throw new ApiError(404, ACCOUNT_NOT_FOUND);
    return { found, all };
  }

  /**
   * Throws unless no other account has the name, and no other account has
   * either IBAN as its IBAN or debit IBAN (statement rows must tell one
   * account).
   */
  function assertFree(
    all: Account[],
    {
      name,
      iban,
      debitIban,
    }: {
      name: string;
      iban?: string | null | undefined;
      debitIban?: string | null | undefined;
    },
    ownId?: string,
  ) {
    const others = all.filter((a) => a.id !== ownId);
    if (others.some((a) => a.name.toLowerCase() === name.toLowerCase())) {
      throw new ApiError(400, "errors.accountNameTaken");
    }
    const taken = new Set(others.flatMap((a) => [a.iban, a.debitIban]));
    if ([iban, debitIban].some((i) => i && taken.has(i))) {
      throw new ApiError(400, "errors.ibanTaken");
    }
  }

  /** Cash is everyday money only: 400 `errors.accountPurposes` otherwise. */
  function assertKindPurposes(kind: string, picked: AccountPurpose[]) {
    if (kind === "cash" && picked.some((p) => p !== "current")) {
      throw new ApiError(400, "errors.accountPurposes");
    }
  }

  const admin = requireUser(db, { admin: true });
  const reader = requireUser(db);

  return new Hono<AppEnv>()
    .get("/expenses/accounts", reader, async (c) =>
      c.json<Account[]>(await listAccounts(c.var.user.workspaceId)),
    )
    .post(
      "/expenses/accounts",
      admin,
      validate("json", newAccountSchema),
      async (c) => {
        const {
          name,
          kind,
          currency: requested,
          iban = null,
          debitIban = null,
          purposes = ["current"],
          openingBalanceCents = 0,
          openingDate = null,
        } = c.req.valid("json");
        const { workspaceId } = c.var.user;
        assertFree(await listAccounts(workspaceId), { name, iban, debitIban });
        assertKindPurposes(kind, purposes);
        const currency = await recordCurrency(db, {
          workspaceId,
          sides: [],
          requested,
        });
        const [created] = await db
          .insert(accounts)
          .values({
            workspaceId,
            kind,
            name,
            currency,
            iban,
            debitIban,
            purposes,
            openingBalanceCents,
            openingDate,
          })
          .returning({ id: accounts.id });
        return c.json<Account>(
          await listedAccount(workspaceId, created!.id),
          201,
        );
      },
    )
    .put(
      "/expenses/accounts/:id",
      admin,
      validate("json", accountSchema),
      async (c) => {
        const body = c.req.valid("json");
        const { workspaceId } = c.var.user;
        const { found, all } = await findAccount(
          workspaceId,
          c.req.param("id"),
        );
        const changes = {
          name: body.name,
          iban: body.iban === undefined ? found.iban : body.iban,
          debitIban:
            body.debitIban === undefined ? found.debitIban : body.debitIban,
          purposes: body.purposes ?? found.purposes,
          openingBalanceCents:
            body.openingBalanceCents ?? found.openingBalanceCents,
          openingDate:
            body.openingDate === undefined
              ? found.openingDate
              : body.openingDate,
        };
        assertFree(all, changes, found.id);
        assertKindPurposes(found.kind, changes.purposes);
        // Records keep the purposes they use.
        const used = await usedPurposes(db, found.id);
        if ([...used].some((p) => !changes.purposes.includes(p))) {
          throw new ApiError(400, "errors.purposeInUse");
        }
        await db.update(accounts).set(changes).where(eq(accounts.id, found.id));
        return c.json<Account>(await listedAccount(workspaceId, found.id));
      },
    )
    .get("/expenses/accounts/:id/icon", reader, async (c) => {
      const id = recordId(c.req.param("id"), "errors.iconNotFound");
      const [icon] = await db
        .select({
          contentType: accountIcons.contentType,
          data: accountIcons.data,
        })
        .from(accountIcons)
        .innerJoin(accounts, eq(accounts.id, accountIcons.accountId))
        .where(
          and(
            eq(accountIcons.accountId, id),
            eq(accounts.workspaceId, c.var.user.workspaceId),
          ),
        );
      if (!icon) throw new ApiError(404, "errors.iconNotFound");
      return c.body(Buffer.from(icon.data, "base64"), 200, {
        ...ICON_HEADERS,
        "Content-Type": icon.contentType,
      });
    })
    .put(
      "/expenses/accounts/:id/icon",
      admin,
      validate("form", iconSchema),
      async (c) => {
        const { workspaceId } = c.var.user;
        const { found } = await findAccount(workspaceId, c.req.param("id"));
        const bytes = new Uint8Array(
          await c.req.valid("form").file.arrayBuffer(),
        );
        const contentType = iconType(bytes);
        if (!contentType) throw new ApiError(400, "errors.iconFile");
        const icon = {
          contentType,
          data: Buffer.from(bytes).toString("base64"),
          updatedAt: new Date(),
        };
        await db
          .insert(accountIcons)
          .values({ accountId: found.id, ...icon })
          .onConflictDoUpdate({ target: accountIcons.accountId, set: icon });
        return c.json<Account>(await listedAccount(workspaceId, found.id));
      },
    )
    .delete("/expenses/accounts/:id/icon", admin, async (c) => {
      const { workspaceId } = c.var.user;
      const { found } = await findAccount(workspaceId, c.req.param("id"));
      await db.delete(accountIcons).where(eq(accountIcons.accountId, found.id));
      return c.json<Account>(await listedAccount(workspaceId, found.id));
    })
    .delete("/expenses/accounts/:id", admin, async (c) => {
      const { found } = await findAccount(
        c.var.user.workspaceId,
        c.req.param("id"),
      );
      if (found.inUse) throw new ApiError(400, "errors.accountInUse");
      await db.delete(accounts).where(eq(accounts.id, found.id));
      return c.body(null, 204);
    });
}
