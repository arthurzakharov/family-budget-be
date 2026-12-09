import { and, eq, or, type SQL } from "drizzle-orm";
import type { Db } from "@/db/client";
import { transactions } from "@/db/schema";
import type { AccountPurpose, SavingsTransaction } from "@/types/responses";

/** Savings: the purposes whose money is followed on their own pages. */
export type SavingsPurpose = Exclude<AccountPurpose, "current">;

/**
 * The transactions to or from `purpose` (among those `where` lets through),
 * as savings transactions, oldest first: money in is a deposit, money out a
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
      id: transactions.id,
      userId: transactions.userId,
      groupId: transactions.groupId,
      date: transactions.date,
      amountCents: transactions.amountCents,
      currency: transactions.currency,
      note: transactions.note,
      pending: transactions.pending,
      placeId: transactions.placeId,
      categoryId: transactions.categoryId,
      fromAccountId: transactions.fromAccountId,
      fromPurpose: transactions.fromPurpose,
      toAccountId: transactions.toAccountId,
      toPurpose: transactions.toPurpose,
    })
    .from(transactions)
    .where(
      and(
        where,
        or(
          eq(transactions.fromPurpose, purpose),
          eq(transactions.toPurpose, purpose),
        ),
      ),
    )
    .orderBy(transactions.date, transactions.createdAt);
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
