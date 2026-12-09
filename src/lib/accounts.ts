import { and, eq, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Db } from "@/db/client";
import {
  accounts,
  transfers,
  expenseEntries,
  plannedPayments,
} from "@/db/schema";
import { today } from "@/lib/dates";
import type { AccountPurpose } from "@/types/responses";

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

/**
 * The purposes of the account that records use: the transfers' sides, and
 * `current` for its entries and planned payments.
 */
export async function usedPurposes(
  db: Db,
  accountId: string,
): Promise<Set<AccountPurpose>> {
  const [entry, payment, moves] = await Promise.all([
    db
      .select({ id: expenseEntries.id })
      .from(expenseEntries)
      .where(eq(expenseEntries.accountId, accountId))
      .limit(1),
    db
      .select({ id: plannedPayments.id })
      .from(plannedPayments)
      .where(eq(plannedPayments.accountId, accountId))
      .limit(1),
    db
      .selectDistinct({
        fromAccountId: transfers.fromAccountId,
        fromPurpose: transfers.fromPurpose,
        toAccountId: transfers.toAccountId,
        toPurpose: transfers.toPurpose,
      })
      .from(transfers)
      .where(
        or(
          eq(transfers.fromAccountId, accountId),
          eq(transfers.toAccountId, accountId),
        ),
      ),
  ]);
  const used = new Set<AccountPurpose>();
  if (entry.length + payment.length > 0) used.add("current");
  for (const m of moves) {
    if (m.fromAccountId === accountId && m.fromPurpose) used.add(m.fromPurpose);
    if (m.toAccountId === accountId && m.toPurpose) used.add(m.toPurpose);
  }
  return used;
}

/**
 * What each of the workspace's accounts holds at the end of `day` (today by
 * default), in cents of its currency: its opening balance, plus the income,
 * less the expenses, plus the transfers in, less the transfers out that moved
 * its balance after its opening day and not after `day`. A record moves it on
 * the day its bank says (`balanceDate`, e.g. when a card payment started or a
 * transfer was booked), else on its date; a pending one without that day has
 * not moved it yet. Only everyday (`current`) money counts: the deposit or ETF
 * savings an account also holds do not. Every record counts, whichever group
 * it is of.
 */
export async function accountBalances(
  db: Db,
  workspaceId: string,
  day: string = today(),
): Promise<Map<string, number>> {
  // Records that moved the balance: after the opening day, up to `day`.
  const counts = (
    date: PgColumn,
    balanceDate: PgColumn,
    pending: PgColumn,
  ): SQL => {
    const moved = sql`coalesce(${balanceDate}, case when not ${pending} then ${date} end)`;
    return and(
      eq(accounts.workspaceId, workspaceId),
      sql`(${accounts.openingDate} is null or ${moved} > ${accounts.openingDate})`,
      sql`${moved} <= ${day}`,
    )!;
  };
  const total = (cents: SQL) => sql<string>`coalesce(sum(${cents}), 0)`;
  const [opening, entries, outgoing, incoming] = await Promise.all([
    db
      .select({ id: accounts.id, cents: accounts.openingBalanceCents })
      .from(accounts)
      .where(eq(accounts.workspaceId, workspaceId)),
    db
      .select({
        id: expenseEntries.accountId,
        cents: total(
          sql`case when ${expenseEntries.kind} = 'income' then ${expenseEntries.amountCents} else -${expenseEntries.amountCents} end`,
        ),
      })
      .from(expenseEntries)
      .innerJoin(accounts, eq(accounts.id, expenseEntries.accountId))
      .where(
        counts(
          expenseEntries.date,
          expenseEntries.balanceDate,
          expenseEntries.pending,
        ),
      )
      .groupBy(expenseEntries.accountId),
    db
      .select({
        id: transfers.fromAccountId,
        cents: total(sql`-${transfers.amountCents}`),
      })
      .from(transfers)
      .innerJoin(accounts, eq(accounts.id, transfers.fromAccountId))
      .where(
        and(
          counts(transfers.date, transfers.fromBalanceDate, transfers.pending),
          eq(transfers.fromPurpose, "current"),
        ),
      )
      .groupBy(transfers.fromAccountId),
    db
      .select({
        id: transfers.toAccountId,
        cents: total(sql`${transfers.amountCents}`),
      })
      .from(transfers)
      .innerJoin(accounts, eq(accounts.id, transfers.toAccountId))
      .where(
        and(
          counts(transfers.date, transfers.toBalanceDate, transfers.pending),
          eq(transfers.toPurpose, "current"),
        ),
      )
      .groupBy(transfers.toAccountId),
  ]);
  const balances = new Map(opening.map((a) => [a.id, a.cents]));
  for (const { id, cents } of [...entries, ...outgoing, ...incoming]) {
    if (id !== null) balances.set(id, (balances.get(id) ?? 0) + Number(cents));
  }
  return balances;
}
