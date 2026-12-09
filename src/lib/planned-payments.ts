import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { plannedPayments, transactions } from "@/db/schema";
import { workspaceCategories } from "@/lib/categories";
import { momentOf, nextDay } from "@/lib/dates";
import { occurrencesBetween } from "@/lib/schedule";
import type { CategoryKind } from "@/types/responses";

/**
 * The first day a planned payment may still make an entry on: its start, or
 * the day after its latest entry.
 */
export const firstOpenDate = (payment: {
  startDate: string;
  lastDoneDate: string | null;
}): string =>
  payment.lastDoneDate !== null && payment.lastDoneDate >= payment.startDate
    ? nextDay(payment.lastDoneDate)
    : payment.startDate;

/**
 * The sides of an expense or income at an account's everyday money: an
 * expense leaves it, income reaches it.
 */
export const sidesOf = (
  kind: CategoryKind,
  accountId: string,
): {
  fromAccountId: string | null;
  fromPurpose: "current" | null;
  toAccountId: string | null;
  toPurpose: "current" | null;
} =>
  kind === "expense"
    ? {
        fromAccountId: accountId,
        fromPurpose: "current" as const,
        toAccountId: null,
        toPurpose: null,
      }
    : {
        fromAccountId: null,
        fromPurpose: null,
        toAccountId: accountId,
        toPurpose: "current" as const,
      };

/**
 * Turns every planned payment of the workspace that has come due by `today`
 * into transactions (expenses or income), one per due date, then remembers the latest date.
 * Runs before anything reads transactions, so no scheduler is needed. Two requests
 * at once cannot make one twice: they are unique per payment and day.
 */
export async function makeDueEntries(
  db: Db,
  workspaceId: string,
  today: string,
): Promise<void> {
  const due = await db
    .select()
    .from(plannedPayments)
    .where(
      and(
        eq(plannedPayments.workspaceId, workspaceId),
        lte(plannedPayments.startDate, today),
        or(
          isNull(plannedPayments.lastDoneDate),
          sql`${plannedPayments.lastDoneDate} < ${today}`,
        ),
      ),
    );

  if (due.length === 0) return;
  const categories = await workspaceCategories(db, workspaceId);
  const kindOf = (categoryId: string) =>
    categories.find((c) => c.id === categoryId)?.kind ?? "expense";
  for (const payment of due) {
    const dates = occurrencesBetween(payment, firstOpenDate(payment), today);
    if (dates.length === 0) continue;
    await db.transaction(async (tx) => {
      await tx
        .insert(transactions)
        .values(
          dates.map((date) => ({
            workspaceId,
            userId: payment.userId,
            groupId: payment.groupId,
            date,
            ...sidesOf(kindOf(payment.categoryId), payment.accountId),
            categoryId: payment.categoryId,
            amountCents: payment.amountCents,
            currency: payment.currency,
            note: payment.note,
            plannedPaymentId: payment.id,
            needsConfirmation: !payment.fixedAmount,
            // Due on a day, not at a time.
            startedAt: momentOf(date, null),
            completedAt: momentOf(date, null),
          })),
        )
        .onConflictDoNothing();
      await tx
        .update(plannedPayments)
        .set({ lastDoneDate: dates.at(-1)! })
        .where(eq(plannedPayments.id, payment.id));
    });
  }
}
