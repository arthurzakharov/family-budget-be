import { and, eq, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Db } from "@/db/client";
import { accounts, plannedPayments, transactions } from "@/db/schema";
import { today } from "@/lib/dates";
import type { AccountPurpose } from "@/types/responses";

/** Ids of the workspace's accounts that some record uses. */
export async function usedAccounts(
  db: Db,
  workspaceId: string,
): Promise<Set<string>> {
  const [payments, moves] = await Promise.all([
    db
      .selectDistinct({
        from: plannedPayments.fromAccountId,
        to: plannedPayments.toAccountId,
      })
      .from(plannedPayments)
      .where(eq(plannedPayments.workspaceId, workspaceId)),
    db
      .selectDistinct({
        from: transactions.fromAccountId,
        to: transactions.toAccountId,
      })
      .from(transactions)
      .where(eq(transactions.workspaceId, workspaceId)),
  ]);
  return new Set(
    [...payments, ...moves]
      .flatMap(({ from, to }) => [from, to])
      .filter((id) => id !== null),
  );
}

/**
 * The purposes of the account that records use: the sides of its
 * transactions and planned payments.
 */
export async function usedPurposes(
  db: Db,
  accountId: string,
): Promise<Set<AccountPurpose>> {
  const sidesOf = (table: typeof transactions | typeof plannedPayments) =>
    db
      .selectDistinct({
        fromAccountId: table.fromAccountId,
        fromPurpose: table.fromPurpose,
        toAccountId: table.toAccountId,
        toPurpose: table.toPurpose,
      })
      .from(table)
      .where(
        or(
          eq(table.fromAccountId, accountId),
          eq(table.toAccountId, accountId),
        ),
      );
  const sides = (
    await Promise.all([sidesOf(transactions), sidesOf(plannedPayments)])
  ).flat();
  const used = new Set<AccountPurpose>();
  for (const m of sides) {
    if (m.fromAccountId === accountId && m.fromPurpose) used.add(m.fromPurpose);
    if (m.toAccountId === accountId && m.toPurpose) used.add(m.toPurpose);
  }
  return used;
}

/**
 * What each of the workspace's accounts holds at the end of `day` (today by
 * default), in cents of its currency: its opening balance, plus the money
 * that reached its everyday (`current`) money, less the money that left it,
 * in transactions that moved its balance after its opening day and not after
 * `day`. A transaction moves a side's balance on the day its bank says
 * (`fromBalanceDate` / `toBalanceDate`, e.g. when a card payment started or a
 * transfer was booked), else on its date; a pending one without that day has
 * not moved it yet. The deposit, ETF savings or crypto money an account also
 * holds does not count. Every transaction counts, whichever group it is of.
 */
export async function accountBalances(
  db: Db,
  workspaceId: string,
  day: string = today(),
): Promise<Map<string, number>> {
  // Transactions that moved the balance: after the opening day, up to `day`.
  const counts = (balanceDate: PgColumn): SQL => {
    const moved = sql`coalesce(${balanceDate}, case when not ${transactions.pending} then ${transactions.date} end)`;
    return and(
      eq(accounts.workspaceId, workspaceId),
      sql`(${accounts.openingDate} is null or ${moved} > ${accounts.openingDate})`,
      sql`${moved} <= ${day}`,
    )!;
  };
  const total = (cents: SQL) => sql<string>`coalesce(sum(${cents}), 0)`;
  const [opening, outgoing, incoming] = await Promise.all([
    db
      .select({ id: accounts.id, cents: accounts.openingBalanceCents })
      .from(accounts)
      .where(eq(accounts.workspaceId, workspaceId)),
    db
      .select({
        id: transactions.fromAccountId,
        cents: total(sql`-${transactions.amountCents}`),
      })
      .from(transactions)
      .innerJoin(accounts, eq(accounts.id, transactions.fromAccountId))
      .where(
        and(
          counts(transactions.fromBalanceDate),
          eq(transactions.fromPurpose, "current"),
        ),
      )
      .groupBy(transactions.fromAccountId),
    db
      .select({
        id: transactions.toAccountId,
        cents: total(sql`${transactions.amountCents}`),
      })
      .from(transactions)
      .innerJoin(accounts, eq(accounts.id, transactions.toAccountId))
      .where(
        and(
          counts(transactions.toBalanceDate),
          eq(transactions.toPurpose, "current"),
        ),
      )
      .groupBy(transactions.toAccountId),
  ]);
  const balances = new Map(opening.map((a) => [a.id, a.cents]));
  for (const { id, cents } of [...outgoing, ...incoming]) {
    if (id !== null) balances.set(id, (balances.get(id) ?? 0) + Number(cents));
  }
  return balances;
}
