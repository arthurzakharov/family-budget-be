import { and, eq, or, type SQL } from "drizzle-orm";
import type { Db } from "@/db/client";
import { transfers } from "@/db/schema";
import type { AccountPurpose, SavingsTransaction } from "@/types/responses";

/** Savings: the purposes whose money is followed on their own pages. */
export type SavingsPurpose = Exclude<AccountPurpose, "current">;

/**
 * The transfers to or from `purpose` (among those `where` lets through), as
 * savings transactions, oldest first: money in is a deposit, money out a
 * withdrawal. A transfer between two accounts' savings of the purpose is
 * both: a withdrawal from one and a deposit into the other.
 */
export async function savingsTransactions(
  db: Db,
  purpose: SavingsPurpose,
  where: SQL,
): Promise<SavingsTransaction[]> {
  const rows = await db
    .select({
      id: transfers.id,
      userId: transfers.userId,
      groupId: transfers.groupId,
      date: transfers.date,
      amountCents: transfers.amountCents,
      currency: transfers.currency,
      note: transfers.note,
      pending: transfers.pending,
      fromAccountId: transfers.fromAccountId,
      fromPurpose: transfers.fromPurpose,
      toAccountId: transfers.toAccountId,
      toPurpose: transfers.toPurpose,
    })
    .from(transfers)
    .where(
      and(
        where,
        or(
          eq(transfers.fromPurpose, purpose),
          eq(transfers.toPurpose, purpose),
        ),
      ),
    )
    .orderBy(transfers.date, transfers.createdAt);
  return rows.flatMap(
    ({ id, fromAccountId, fromPurpose, toAccountId, toPurpose, ...t }) => {
      const found: SavingsTransaction[] = [];
      if (fromPurpose === purpose) {
        found.push({
          ...t,
          id: `${id}:withdrawal`,
          transferId: id,
          type: "withdrawal",
          accountId: fromAccountId!,
          otherAccountId: toAccountId,
          otherPurpose: toPurpose,
        });
      }
      if (toPurpose === purpose) {
        found.push({
          ...t,
          id: `${id}:deposit`,
          transferId: id,
          type: "deposit",
          accountId: toAccountId!,
          otherAccountId: fromAccountId,
          otherPurpose: fromPurpose,
        });
      }
      return found;
    },
  );
}
