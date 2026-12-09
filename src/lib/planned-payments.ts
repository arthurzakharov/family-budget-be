import { and, eq, inArray, isNotNull, isNull, min } from "drizzle-orm";
import type { Db } from "@/db/client";
import {
  plannedPaymentAmounts,
  plannedPayments,
  transactions,
} from "@/db/schema";
import {
  covers,
  occurrencesBetween,
  periodOf,
  type Schedule,
} from "@/lib/schedule";
import type {
  AccountPurpose,
  CurrencyCode,
  PlannedAmountChange,
} from "@/types/responses";

/**
 * Where a transaction's money moves: its sides, place and currency (and so
 * its kind). A planned payment's occurrence moves its money, and its amount
 * on that day. Category, group and note may differ.
 */
export type PlanSides = {
  fromAccountId: string | null;
  fromPurpose: AccountPurpose | null;
  toAccountId: string | null;
  toPurpose: AccountPurpose | null;
  placeId: string | null;
  currency: CurrencyCode;
};

/** A planned payment as far as matching and its occurrences go. */
export type Plan = PlanSides &
  Schedule & {
    id: string;
    amountCents: number;
    amountChanges: PlannedAmountChange[];
  };

const SIDE_KEYS = [
  "fromAccountId",
  "fromPurpose",
  "toAccountId",
  "toPurpose",
  "placeId",
  "currency",
] as const satisfies readonly (keyof PlanSides)[];

/** Whether two records move money the same way: same sides, place and currency. */
export const sameSides = (a: PlanSides, b: PlanSides): boolean =>
  SIDE_KEYS.every((key) => a[key] === b[key]);

/** The plan's amount on `date`: its latest change by then, or its own amount before any. */
export const amountOn = (
  plan: Pick<Plan, "amountCents" | "amountChanges">,
  date: string,
): number =>
  plan.amountChanges.findLast((c) => c.fromDate <= date)?.amountCents ??
  plan.amountCents;

/** Whether a transaction of `date` is an occurrence of the plan: its money, its amount that day, within its periods. */
export const isOccurrence = (
  plan: Plan,
  t: PlanSides & { amountCents: number; date: string },
): boolean =>
  sameSides(plan, t) &&
  covers(plan, t.date) &&
  amountOn(plan, t.date) === t.amountCents;

export const planColumns = {
  id: plannedPayments.id,
  anchorDate: plannedPayments.anchorDate,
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

/** The amount changes of each planned payment, by date. */
export async function amountChanges(
  db: Db,
  planIds: string[],
): Promise<Map<string, PlannedAmountChange[]>> {
  const rows =
    planIds.length === 0
      ? []
      : await db
          .select({
            id: plannedPaymentAmounts.plannedPaymentId,
            fromDate: plannedPaymentAmounts.fromDate,
            amountCents: plannedPaymentAmounts.amountCents,
          })
          .from(plannedPaymentAmounts)
          .where(inArray(plannedPaymentAmounts.plannedPaymentId, planIds))
          .orderBy(plannedPaymentAmounts.fromDate);
  const byPlan = new Map<string, PlannedAmountChange[]>();
  for (const { id, ...change } of rows) {
    byPlan.set(id, [...(byPlan.get(id) ?? []), change]);
  }
  return byPlan;
}

/** `rows` with their amount changes. */
export async function withAmountChanges<R extends { id: string }>(
  db: Db,
  rows: R[],
): Promise<(R & { amountChanges: PlannedAmountChange[] })[]> {
  const changes = await amountChanges(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({ ...r, amountChanges: changes.get(r.id) ?? [] }));
}

/** The workspace's planned payments, oldest first, with their amount changes. */
export async function workspacePlans(
  db: Db,
  workspaceId: string,
): Promise<Plan[]> {
  return withAmountChanges(
    db,
    await db
      .select(planColumns)
      .from(plannedPayments)
      .where(eq(plannedPayments.workspaceId, workspaceId))
      .orderBy(plannedPayments.createdAt),
  );
}

/** The day of the workspace's first transaction; `null` without any. */
export async function firstTransactionDate(
  db: Db,
  workspaceId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ date: min(transactions.date) })
    .from(transactions)
    .where(eq(transactions.workspaceId, workspaceId));
  return row?.date ?? null;
}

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
 * Finds the planned payment each new transaction is an occurrence of, whose
 * period of the transaction's day no transaction fills yet. Loads the
 * workspace's planned payments and links once; each match fills its period,
 * so a batch (an import) links one transaction per period.
 */
export async function planMatcher(
  db: Db,
  workspaceId: string,
): Promise<
  (t: PlanSides & { amountCents: number; date: string }) => string | null
> {
  const [plans, links] = await Promise.all([
    workspacePlans(db, workspaceId),
    plannedLinks(db, workspaceId),
  ]);
  const filled = filledPeriods(plans, links);
  return (t) => {
    const plan = plans.find(
      (p) => isOccurrence(p, t) && !filled.has(periodKey(p, t.date)),
    );
    if (!plan) return null;
    filled.add(periodKey(plan, t.date));
    return plan.id;
  };
}

/**
 * Links the workspace's other transactions that are the plan's occurrences
 * and that no planned payment has yet: the earliest of each period it has
 * none in, past ones too (so the history shows them), e.g. every month's
 * salary once one is marked as planned.
 */
export async function linkMatching(
  db: Db,
  workspaceId: string,
  planId: string,
): Promise<void> {
  const plan = (await workspacePlans(db, workspaceId)).find(
    (p) => p.id === planId,
  )!;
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
    .where(eq(transactions.workspaceId, workspaceId))
    .orderBy(transactions.date, transactions.createdAt);
  const filled = new Set(
    rows
      .filter((r) => r.plannedPaymentId === plan.id)
      .map((r) => periodOf(plan, r.date)),
  );
  for (const r of rows) {
    const period = periodOf(plan, r.date);
    if (
      r.plannedPaymentId !== null ||
      !isOccurrence(plan, r) ||
      filled.has(period)
    ) {
      continue;
    }
    filled.add(period);
    await db
      .update(transactions)
      .set({ plannedPaymentId: plan.id })
      .where(
        and(eq(transactions.id, r.id), isNull(transactions.plannedPaymentId)),
      );
  }
}

/**
 * The occurrences of planned payments from `from` to `to` (both included)
 * that no transaction of their period fulfils yet, by date, each with its
 * amount on its day. `links` are the days of the transactions linked to
 * planned payments; a plan without a start starts at `firstDate` (the
 * workspace's first transaction).
 */
export function unfulfilled<P extends Plan>(
  plans: P[],
  links: { id: string | null; date: string }[],
  from: string,
  to: string,
  firstDate: string | null,
): { plan: P; date: string; amountCents: number }[] {
  const filled = filledPeriods(plans, links);
  return plans
    .flatMap((plan) =>
      occurrencesBetween(
        { ...plan, startDate: plan.startDate ?? firstDate },
        from,
        to,
      )
        .filter((date) => !filled.has(periodKey(plan, date)))
        .map((date) => ({ plan, date, amountCents: amountOn(plan, date) })),
    )
    .toSorted((a, b) => a.date.localeCompare(b.date));
}
