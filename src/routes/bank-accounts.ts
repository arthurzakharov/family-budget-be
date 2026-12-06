import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { bankAccounts, bankTransfers, transferSide } from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, chosenUserId, recordId } from "@/lib/access";
import { usedBankAccounts } from "@/lib/bank-accounts";
import { recordCurrency } from "@/lib/currencies";
import { visibleRecord, visibleTo } from "@/lib/records";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type {
  BankAccount,
  BankTransfer,
  CurrencyCode,
} from "@/types/responses";

/** Renaming keeps the currency: an account's currency never changes. */
const accountSchema = z.object({ name: Schemas.name });

const newAccountSchema = accountSchema.extend({ currency: Schemas.currency });

const side = z.enum(transferSide.enumValues, {
  error: "errors.transferSide",
});

const transferSchema = z
  .object({
    groupId: Schemas.groupId,
    date: Schemas.date(),
    fromSide: side,
    fromAccountId: Schemas.bankAccountId,
    toSide: side,
    toAccountId: Schemas.bankAccountId,
    amountCents: Schemas.amountCents,
    currency: Schemas.currency,
    note: Schemas.note,
    userId: Schemas.recordUserId,
  })
  .transform((t, ctx) => {
    // A bank side needs its account; cash and crypto never keep one.
    const from = Schemas.withBankAccount(
      { source: t.fromSide, bankAccountId: t.fromAccountId },
      ctx,
      "fromAccountId",
    );
    const to = Schemas.withBankAccount(
      { source: t.toSide, bankAccountId: t.toAccountId },
      ctx,
      "toAccountId",
    );
    if (from.source === to.source && from.bankAccountId === to.bankAccountId) {
      ctx.addIssue({
        code: "custom",
        message: "errors.sameTransferSide",
        path: ["toSide"],
      });
    }
    return {
      ...t,
      fromAccountId: from.bankAccountId,
      toAccountId: to.bankAccountId,
    };
  });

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

const ACCOUNT_NOT_FOUND = "errors.bankAccountNotFound";
const TRANSFER_NOT_FOUND = "errors.recordNotFound";

/**
 * Bank accounts and the transfers between them, cash, crypto and the deposit. Everyone reads the accounts,
 * only the admin adds, renames and deletes them; an account a record uses
 * cannot be deleted. Transfers work like other group records: everyone reads
 * them, non-viewers change them, both only within the user's groups.
 */
export function createBankAccountRoutes(db: Db) {
  async function listAccounts(workspaceId: string): Promise<BankAccount[]> {
    const [accounts, used] = await Promise.all([
      db
        .select({
          id: bankAccounts.id,
          name: bankAccounts.name,
          currency: bankAccounts.currency,
        })
        .from(bankAccounts)
        .where(eq(bankAccounts.workspaceId, workspaceId))
        .orderBy(bankAccounts.createdAt, bankAccounts.id),
      usedBankAccounts(db, workspaceId),
    ]);
    return accounts.map((a) => ({ ...a, inUse: used.has(a.id) }));
  }

  /** The workspace's account with `id`, or 404. */
  async function findAccount(workspaceId: string, id: string) {
    const all = await listAccounts(workspaceId);
    const found = all.find((a) => a.id === id);
    if (!found) throw new ApiError(404, ACCOUNT_NOT_FOUND);
    return { found, all };
  }

  function assertFreeName(all: BankAccount[], name: string, ownId?: string) {
    const taken = all.some(
      (a) => a.id !== ownId && a.name.toLowerCase() === name.toLowerCase(),
    );
    if (taken) throw new ApiError(400, "errors.bankAccountNameTaken");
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

  /** Throws unless the group is usable; answers with the transfer's currency. */
  async function assertValidTransfer(
    user: CurrentUser,
    body: {
      groupId: string;
      fromAccountId: string | null;
      toAccountId: string | null;
      currency?: CurrencyCode | undefined;
    },
    existingCurrency?: string,
  ): Promise<CurrencyCode> {
    await assertUsableGroup(db, user, body.groupId);
    // Without rates yet, money cannot change currency on the way.
    return recordCurrency(db, {
      workspaceId: user.workspaceId,
      accountIds: [body.fromAccountId, body.toAccountId],
      requested: body.currency,
      existing: existingCurrency,
    });
  }

  const admin = requireUser(db, { admin: true });
  const reader = requireUser(db);
  const editor = requireUser(db, { edit: true });

  return new Hono<AppEnv>()
    .get("/expenses/banks", reader, async (c) =>
      c.json<BankAccount[]>(await listAccounts(c.var.user.workspaceId)),
    )
    .post(
      "/expenses/banks",
      admin,
      validate("json", newAccountSchema),
      async (c) => {
        const { name, currency: requested } = c.req.valid("json");
        const { workspaceId } = c.var.user;
        assertFreeName(await listAccounts(workspaceId), name);
        const currency = await recordCurrency(db, {
          workspaceId,
          accountIds: [],
          requested,
        });
        const [created] = await db
          .insert(bankAccounts)
          .values({ workspaceId, name, currency })
          .returning({
            id: bankAccounts.id,
            name: bankAccounts.name,
            currency: bankAccounts.currency,
          });
        return c.json<BankAccount>({ ...created!, inUse: false }, 201);
      },
    )
    .put(
      "/expenses/banks/:id",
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
          .update(bankAccounts)
          .set({ name })
          .where(eq(bankAccounts.id, found.id));
        return c.json<BankAccount>({ ...found, name });
      },
    )
    .delete("/expenses/banks/:id", admin, async (c) => {
      const { found } = await findAccount(
        c.var.user.workspaceId,
        c.req.param("id"),
      );
      if (found.inUse) throw new ApiError(400, "errors.bankAccountInUse");
      await db.delete(bankAccounts).where(eq(bankAccounts.id, found.id));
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
