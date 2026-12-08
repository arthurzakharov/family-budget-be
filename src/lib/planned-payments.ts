import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { expenseEntries, plannedPayments } from "@/db/schema";
import { workspaceCategories } from "@/lib/categories";
import { momentOf, nextDay } from "@/lib/dates";
import { occurrencesBetween } from "@/lib/schedule";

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
 * Turns every planned payment of the workspace that has come due by `today`
 * into expense entries, one per due date, then remembers the latest date.
 * Runs before anything reads entries, so no scheduler is needed. Two requests
 * at once cannot make an entry twice: entries are unique per payment and day.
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
        .insert(expenseEntries)
        .values(
          dates.map((date) => ({
            workspaceId,
            userId: payment.userId,
            groupId: payment.groupId,
            date,
            kind: kindOf(payment.categoryId),
            categoryId: payment.categoryId,
            amountCents: payment.amountCents,
            currency: payment.currency,
            source: payment.source,
            accountId: payment.accountId,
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
