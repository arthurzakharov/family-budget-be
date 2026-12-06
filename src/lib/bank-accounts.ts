import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { bankTransfers, expenseEntries, plannedPayments } from "@/db/schema";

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
