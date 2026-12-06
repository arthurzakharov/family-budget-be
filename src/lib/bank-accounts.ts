import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import {
  bankAccounts,
  bankTransfers,
  expenseEntries,
  plannedPayments,
} from "@/db/schema";
import { ApiError } from "@/errors";

/**
 * Throws 400 `errors.bankAccount` unless every given account is one of the
 * workspace's; `null` (cash) is always fine.
 */
export async function assertBankAccounts(
  db: Db,
  workspaceId: string,
  ids: (string | null)[],
): Promise<void> {
  const wanted = [...new Set(ids.filter((id) => id !== null))];
  if (wanted.length === 0) return;
  const found = await db
    .select({ id: bankAccounts.id })
    .from(bankAccounts)
    .where(
      and(
        eq(bankAccounts.workspaceId, workspaceId),
        inArray(bankAccounts.id, wanted),
      ),
    );
  if (found.length !== wanted.length) {
    throw new ApiError(400, "errors.bankAccount");
  }
}

/** Ids of the workspace's bank accounts that some record uses. */
export async function usedBankAccounts(
  db: Db,
  workspaceId: string,
): Promise<Set<string>> {
  const [entries, payments, transfers] = await Promise.all([
    db
      .selectDistinct({ id: expenseEntries.bankAccountId })
      .from(expenseEntries)
      .where(eq(expenseEntries.workspaceId, workspaceId)),
    db
      .selectDistinct({ id: plannedPayments.bankAccountId })
      .from(plannedPayments)
      .where(eq(plannedPayments.workspaceId, workspaceId)),
    db
      .selectDistinct({
        from: bankTransfers.fromAccountId,
        to: bankTransfers.toAccountId,
      })
      .from(bankTransfers)
      .where(eq(bankTransfers.workspaceId, workspaceId)),
  ]);
  return new Set([
    ...[...entries, ...payments].flatMap(({ id }) => (id ? [id] : [])),
    ...transfers.flatMap(({ from, to }) =>
      [from, to].filter((id) => id !== null),
    ),
  ]);
}
