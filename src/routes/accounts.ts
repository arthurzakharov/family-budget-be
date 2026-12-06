import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import {
  accounts,
  bankTransfers,
  moneySource,
  transferSide,
} from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, chosenUserId, recordId } from "@/lib/access";
import { usedAccounts } from "@/lib/accounts";
import { recordCurrency } from "@/lib/currencies";
import { visibleRecord, visibleTo } from "@/lib/records";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { Account, BankTransfer, CurrencyCode } from "@/types/responses";

/** Renaming keeps the kind and currency: they never change. */
const accountSchema = z.object({ name: Schemas.name });

const newAccountSchema = accountSchema.extend({
  kind: z.enum(moneySource.enumValues, { error: "errors.accountKind" }),
  currency: Schemas.currency,
});

const side = z.enum(transferSide.enumValues, {
  error: "errors.transferSide",
});

const transferSchema = z
  .object({
    groupId: Schemas.groupId,
    date: Schemas.date(),
    fromSide: side,
    fromAccountId: Schemas.sideAccountId,
    toSide: side,
    toAccountId: Schemas.sideAccountId,
    amountCents: Schemas.amountCents,
    currency: Schemas.currency,
    note: Schemas.note,
    userId: Schemas.recordUserId,
  })
  .transform((t, ctx) => {
    // Bank and cash sides need their account; crypto and the deposit never keep one.
    const from = Schemas.withAccount(
      { source: t.fromSide, accountId: t.fromAccountId },
      ctx,
      "fromAccountId",
    );
    const to = Schemas.withAccount(
      { source: t.toSide, accountId: t.toAccountId },
      ctx,
      "toAccountId",
    );
    if (from.source === to.source && from.accountId === to.accountId) {
      ctx.addIssue({
        code: "custom",
        message: "errors.sameTransferSide",
        path: ["toSide"],
      });
    }
    return {
      ...t,
      fromAccountId: from.accountId,
      toAccountId: to.accountId,
    };
  });

const accountColumns = {
  id: accounts.id,
  kind: accounts.kind,
  name: accounts.name,
  currency: accounts.currency,
};

const transferColumns = {
  id: bankTransfers.id,
  userId: bankTransfers.userId,
  groupId: bankTransfers.groupId,
  date: bankTransfers.date,
  fromSide: bankTransfers.fromSide,
  fromAccountId: bankTransfers.fromAccountId,
  toSide: bankTransfers.toSide,
  toAccountId: bankTransfers.toAccountId,
  amountCents: bankTransfers.amountCents,
  currency: bankTransfers.currency,
  note: bankTransfers.note,
};

const ACCOUNT_NOT_FOUND = "errors.accountNotFound";
const TRANSFER_NOT_FOUND = "errors.recordNotFound";

/**
 * Accounts (bank accounts and cash) and the transfers between them, crypto
 * and the deposit. Everyone reads the accounts, only the admin adds, renames
 * and deletes them; an account a record uses cannot be deleted. Transfers work like other group records: everyone reads
 * them, non-viewers change them, both only within the user's groups.
 */
export function createAccountRoutes(db: Db) {
  async function listAccounts(workspaceId: string): Promise<Account[]> {
    const [all, used] = await Promise.all([
      db
        .select(accountColumns)
        .from(accounts)
        .where(eq(accounts.workspaceId, workspaceId))
        .orderBy(accounts.createdAt, accounts.id),
      usedAccounts(db, workspaceId),
    ]);
    return all.map((a) => ({ ...a, inUse: used.has(a.id) }));
  }

  /** The workspace's account with `id`, or 404. */
  async function findAccount(workspaceId: string, id: string) {
    const all = await listAccounts(workspaceId);
    const found = all.find((a) => a.id === id);
    if (!found) throw new ApiError(404, ACCOUNT_NOT_FOUND);
    return { found, all };
  }

  function assertFreeName(all: Account[], name: string, ownId?: string) {
    const taken = all.some(
      (a) => a.id !== ownId && a.name.toLowerCase() === name.toLowerCase(),
    );
    if (taken) throw new ApiError(400, "errors.accountNameTaken");
  }

  async function findTransfer(user: CurrentUser, id: string) {
    const [found] = await db
      .select(transferColumns)
      .from(bankTransfers)
      .where(
        visibleRecord(bankTransfers, user, recordId(id, TRANSFER_NOT_FOUND)),
      );
    if (!found) throw new ApiError(404, TRANSFER_NOT_FOUND);
    return found;
  }

  /** Throws unless the group and accounts are usable; answers with the transfer's currency. */
  async function assertValidTransfer(
    user: CurrentUser,
    body: {
      groupId: string;
      fromSide: string;
      fromAccountId: string | null;
      toSide: string;
      toAccountId: string | null;
      currency?: CurrencyCode | undefined;
    },
    existingCurrency?: string,
  ): Promise<CurrencyCode> {
    await assertUsableGroup(db, user, body.groupId);
    // Without rates yet, money cannot change currency on the way.
    return recordCurrency(db, {
      workspaceId: user.workspaceId,
      sides: [
        { source: body.fromSide, accountId: body.fromAccountId },
        { source: body.toSide, accountId: body.toAccountId },
      ],
      requested: body.currency,
      existing: existingCurrency,
    });
  }

  const admin = requireUser(db, { admin: true });
  const reader = requireUser(db);
  const editor = requireUser(db, { edit: true });

  return new Hono<AppEnv>()
    .get("/expenses/accounts", reader, async (c) =>
      c.json<Account[]>(await listAccounts(c.var.user.workspaceId)),
    )
    .post(
      "/expenses/accounts",
      admin,
      validate("json", newAccountSchema),
      async (c) => {
        const { name, kind, currency: requested } = c.req.valid("json");
        const { workspaceId } = c.var.user;
        assertFreeName(await listAccounts(workspaceId), name);
        const currency = await recordCurrency(db, {
          workspaceId,
          sides: [],
          requested,
        });
        const [created] = await db
          .insert(accounts)
          .values({ workspaceId, kind, name, currency })
          .returning(accountColumns);
        return c.json<Account>({ ...created!, inUse: false }, 201);
      },
    )
    .put(
      "/expenses/accounts/:id",
      admin,
      validate("json", accountSchema),
      async (c) => {
        const { name } = c.req.valid("json");
        const { found, all } = await findAccount(
          c.var.user.workspaceId,
          c.req.param("id"),
        );
        assertFreeName(all, name, found.id);
        await db
          .update(accounts)
          .set({ name })
          .where(eq(accounts.id, found.id));
        return c.json<Account>({ ...found, name });
      },
    )
    .delete("/expenses/accounts/:id", admin, async (c) => {
      const { found } = await findAccount(
        c.var.user.workspaceId,
        c.req.param("id"),
      );
      if (found.inUse) throw new ApiError(400, "errors.accountInUse");
      await db.delete(accounts).where(eq(accounts.id, found.id));
      return c.body(null, 204);
    })
    .get("/expenses/transfers", reader, async (c) =>
      c.json<BankTransfer[]>(
        await db
          .select(transferColumns)
          .from(bankTransfers)
          .where(visibleTo(bankTransfers, c.var.user))
          .orderBy(bankTransfers.date, bankTransfers.createdAt),
      ),
    )
    .post(
      "/expenses/transfers",
      editor,
      validate("json", transferSchema),
      async (c) => {
        const { userId, ...body } = c.req.valid("json");
        const user = c.var.user;
        const currency = await assertValidTransfer(user, body);
        const owner = (await chosenUserId(db, user, userId)) ?? user.id;
        const [created] = await db
          .insert(bankTransfers)
          .values({
            ...body,
            currency,
            workspaceId: user.workspaceId,
            userId: owner,
          })
          .returning(transferColumns);
        return c.json<BankTransfer>(created!, 201);
      },
    )
    .put(
      "/expenses/transfers/:id",
      editor,
      validate("json", transferSchema),
      async (c) => {
        const { userId, ...body } = c.req.valid("json");
        const user = c.var.user;
        const existing = await findTransfer(user, c.req.param("id"));
        const currency = await assertValidTransfer(
          user,
          body,
          existing.currency,
        );
        // Keeps the user unless the admin picked another one.
        const owner = await chosenUserId(db, user, userId);
        const [updated] = await db
          .update(bankTransfers)
          .set({ ...body, currency, ...(owner && { userId: owner }) })
          .where(eq(bankTransfers.id, existing.id))
          .returning(transferColumns);
        return c.json<BankTransfer>(updated!);
      },
    )
    .delete("/expenses/transfers/:id", editor, async (c) => {
      const existing = await findTransfer(c.var.user, c.req.param("id"));
      await db.delete(bankTransfers).where(eq(bankTransfers.id, existing.id));
      return c.body(null, 204);
    });
}
