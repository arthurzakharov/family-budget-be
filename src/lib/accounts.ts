import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { transfers, expenseEntries, plannedPayments } from "@/db/schema";

/** Ids of the workspace's accounts that some record uses. */
export async function usedAccounts(
  db: Db,
  workspaceId: string,
): Promise<Set<string>> {
  const [entries, payments, moves] = await Promise.all([
    db
      .selectDistinct({ id: expenseEntries.accountId })
      .from(expenseEntries)
      .where(eq(expenseEntries.workspaceId, workspaceId)),
    db
      .selectDistinct({ id: plannedPayments.accountId })
      .from(plannedPayments)
      .where(eq(plannedPayments.workspaceId, workspaceId)),
    db
      .selectDistinct({
        from: transfers.fromAccountId,
        to: transfers.toAccountId,
      })
      .from(transfers)
      .where(eq(transfers.workspaceId, workspaceId)),
  ]);
  return new Set([
    ...[...entries, ...payments].map(({ id }) => id),
    ...moves.flatMap(({ from, to }) => [from, to].filter((id) => id !== null)),
  ]);
}
