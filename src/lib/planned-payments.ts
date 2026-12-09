import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { plannedPayments, transactions } from "@/db/schema";
import { occurrencesBetween } from "@/lib/schedule";
import type { AccountPurpose, CurrencyCode } from "@/types/responses";

/**
 * What makes a transaction an occurrence of a planned payment: its sides,
 * place, amount and currency (and so its kind). Category, group and note may
 * differ.
 */
export type PlanTemplate = {
  fromAccountId: string | null;
  fromPurpose: AccountPurpose | null;
  toAccountId: string | null;
  toPurpose: AccountPurpose | null;
  placeId: string | null;
  amountCents: number;
  currency: CurrencyCode;
};

type Plan = PlanTemplate & {
  id: string;
  startDate: string;
  intervalMonths: number;
  endDate: string | null;
};

const TEMPLATE_KEYS = [
  "fromAccountId",
  "fromPurpose",
  "toAccountId",
  "toPurpose",
  "placeId",
  "amountCents",
  "currency",
] as const satisfies readonly (keyof PlanTemplate)[];

/** Whether two records move the same money: same sides, place, amount and currency. */
export const sameTemplate = (a: PlanTemplate, b: PlanTemplate): boolean =>
  TEMPLATE_KEYS.every((key) => a[key] === b[key]);

/** Months since year 0 of a `YYYY-MM-DD` date. */
const monthIndex = (date: string) =>
  Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;

/**
 * The period of a schedule `date` falls in: 0 for the `intervalMonths`
 * calendar months from the start's month on, 1 for the next ones, negative
 * before the start.
 */
export const periodOf = (
  plan: { startDate: string; intervalMonths: number },
  date: string,
): number =>
  Math.floor(
    (monthIndex(date) - monthIndex(plan.startDate)) / plan.intervalMonths,
  );

/** Whether `date` is within the schedule: in its first period or later, and not after its end. */
const covers = (plan: Plan, date: string) =>
  periodOf(plan, date) >= 0 && (plan.endDate === null || date <= plan.endDate);

const planColumns = {
  id: plannedPayments.id,
  startDate: plannedPayments.startDate,
  intervalMonths: plannedPayments.intervalMonths,
  endDate: plannedPayments.endDate,
  fromAccountId: plannedPayments.fromAccountId,
  fromPurpose: plannedPayments.fromPurpose,
  toAccountId: plannedPayments.toAccountId,
  toPurpose: plannedPayments.toPurpose,
  placeId: plannedPayments.placeId,
  amountCents: plannedPayments.amountCents,
  currency: plannedPayments.currency,
};

/** "<plan id>:<period>" for the period a linked transaction fills. */
const periodKey = (plan: Plan, date: string) =>
  `${plan.id}:${periodOf(plan, date)}`;

/** The periods the linked transactions fill, as `periodKey`s. */
const filledPeriods = (
  plans: Plan[],
  links: { id: string | null; date: string }[],
) =>
  new Set(
    links.flatMap(({ id, date }) => {
      const plan = plans.find((p) => p.id === id);
      return plan ? [periodKey(plan, date)] : [];
    }),
  );

/** The days of the workspace's transactions linked to planned payments. */
export const plannedLinks = (
  db: Db,
  workspaceId: string,
): Promise<{ id: string | null; date: string }[]> =>
  db
    .select({ id: transactions.plannedPaymentId, date: transactions.date })
    .from(transactions)
    .where(
      and(
        eq(transactions.workspaceId, workspaceId),
        isNotNull(transactions.plannedPaymentId),
      ),
    );

/**
 * Finds the planned payment each new transaction is an occurrence of: one
 * with its template whose period of the transaction's day no transaction
 * fills yet. Loads the workspace's planned payments and links once; each
 * match fills its period, so a batch (an import) links one transaction per
 * period.
 */
export async function planMatcher(
  db: Db,
  workspaceId: string,
): Promise<(t: PlanTemplate & { date: string }) => string | null> {
  const [plans, links] = await Promise.all([
    db
      .select(planColumns)
      .from(plannedPayments)
      .where(eq(plannedPayments.workspaceId, workspaceId))
      .orderBy(plannedPayments.createdAt),
    plannedLinks(db, workspaceId),
  ]);
  const filled = filledPeriods(plans, links);
  return (t) => {
    const plan = plans.find(
      (p) =>
        sameTemplate(p, t) &&
        covers(p, t.date) &&
        !filled.has(periodKey(p, t.date)),
    );
    if (!plan) return null;
    filled.add(periodKey(plan, t.date));
    return plan.id;
  };
}

/**
 * Links the workspace's other transactions of the plan's template that no
 * planned payment has yet: the earliest of each period it has none in, past
 * ones too (so the history shows them), e.g. every month's salary once one
 * is marked as planned. Not after its end.
 */
export async function linkMatching(
  db: Db,
  workspaceId: string,
  planId: string,
): Promise<void> {
  const [plan] = await db
    .select(planColumns)
    .from(plannedPayments)
    .where(eq(plannedPayments.id, planId));
  const rows = await db
    .select({
      id: transactions.id,
      date: transactions.date,
      plannedPaymentId: transactions.plannedPaymentId,
      fromAccountId: transactions.fromAccountId,
      fromPurpose: transactions.fromPurpose,
      toAccountId: transactions.toAccountId,
      toPurpose: transactions.toPurpose,
      placeId: transactions.placeId,
      amountCents: transactions.amountCents,
      currency: transactions.currency,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.workspaceId, workspaceId),
        eq(transactions.amountCents, plan!.amountCents),
      ),
    )
    .orderBy(transactions.date, transactions.createdAt);
  const filled = new Set(
    rows
      .filter((r) => r.plannedPaymentId === plan!.id)
      .map((r) => periodOf(plan!, r.date)),
  );
  for (const r of rows) {
    const period = periodOf(plan!, r.date);
    if (
      r.plannedPaymentId !== null ||
      !sameTemplate(plan!, r) ||
      filled.has(period) ||
      (plan!.endDate !== null && r.date > plan!.endDate)
    ) {
      continue;
    }
    filled.add(period);
    await db
      .update(transactions)
      .set({ plannedPaymentId: plan!.id })
      .where(
        and(eq(transactions.id, r.id), isNull(transactions.plannedPaymentId)),
      );
  }
}

/**
 * The occurrences of planned payments from `from` to `to` (both included)
 * that no transaction of their period fulfils yet, by date. `links` are the
 * days of the transactions linked to planned payments.
 */
export function unfulfilled<P extends Plan>(
  plans: P[],
  links: { id: string | null; date: string }[],
  from: string,
  to: string,
): { plan: P; date: string }[] {
  const filled = filledPeriods(plans, links);
  return plans
    .flatMap((plan) =>
      occurrencesBetween(plan, from, to)
        .filter((date) => !filled.has(periodKey(plan, date)))
        .map((date) => ({ plan, date })),
    )
    .toSorted((a, b) => a.date.localeCompare(b.date));
}
