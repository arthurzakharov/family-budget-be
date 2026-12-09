import { and, eq, gte, inArray, lte, or } from "drizzle-orm";
import type { Db } from "@/db/client";
import { expenseEntries, places, transfers } from "@/db/schema";
import { daysBefore } from "@/lib/dates";
import { visibleTo } from "@/lib/records";
import type { CurrentUser } from "@/lib/sessions";
import type {
  CategoryKind,
  CurrencyCode,
  ImportMatch,
} from "@/types/responses";

/** What makes two entries look like the same payment. */
export type EntryLook = {
  date: string;
  kind: CategoryKind;
  amountCents: number;
  currency: CurrencyCode;
  /** The place's name; "" for none. Case does not matter. */
  place: string;
};

/** What makes two transfers look like the same move. */
export type TransferLook = {
  date: string;
  amountCents: number;
  currency: CurrencyCode;
  fromAccountId: string;
  toAccountId: string;
};

const unique = <T>(values: T[]) => [...new Set(values)];

const toMatch = ({
  id,
  userId,
  note,
  pending,
}: ImportMatch & Record<string, unknown>): ImportMatch => ({
  id,
  userId,
  note,
  pending,
});

/**
 * How many days before a row a pending record of it may be dated: a bank
 * books a payment a few days after it started, and the row takes that day.
 */
export const PENDING_DAYS = 7;

/** The days a pending record of the looks may be dated on: from `PENDING_DAYS` before the first to the last. */
const pendingWindow = (dates: string[]) => {
  const sorted = dates.toSorted();
  return { from: daysBefore(sorted[0]!, PENDING_DAYS), till: sorted.at(-1)! };
};

/** Whether a pending record's day is one a look's row may complete: its own, or up to `PENDING_DAYS` before. */
const mayComplete = (recordDate: string, lookDate: string) =>
  recordDate <= lookDate && recordDate >= daysBefore(lookDate, PENDING_DAYS);

/**
 * For each of `looks`, the entries the user may see that have its day, kind,
 * place and amount: maybe the same payment, added by hand or by another
 * statement.
 */
export async function findLikeEntries(
  db: Db,
  user: CurrentUser,
  looks: EntryLook[],
): Promise<ImportMatch[][]> {
  if (looks.length === 0) return [];
  const found = await db
    .select({
      id: expenseEntries.id,
      userId: expenseEntries.userId,
      date: expenseEntries.date,
      kind: expenseEntries.kind,
      amountCents: expenseEntries.amountCents,
      currency: expenseEntries.currency,
      note: expenseEntries.note,
      pending: expenseEntries.pending,
      place: places.name,
    })
    .from(expenseEntries)
    .leftJoin(places, eq(places.id, expenseEntries.placeId))
    .where(
      and(
        visibleTo(expenseEntries, user),
        inArray(expenseEntries.date, unique(looks.map((l) => l.date))),
        inArray(
          expenseEntries.amountCents,
          unique(looks.map((l) => l.amountCents)),
        ),
      ),
    );
  return looks.map((look) =>
    found
      .filter(
        (e) =>
          e.date === look.date &&
          e.kind === look.kind &&
          e.amountCents === look.amountCents &&
          e.currency === look.currency &&
          (e.place ?? "").toLowerCase() === look.place.toLowerCase(),
      )
      .map(toMatch),
  );
}

/**
 * For each of `looks`, the transfers the user may see that move its amount
 * between the same two accounts, the same way, on its day. A side outside
 * the books matches any account: whoever added it by hand did not say where
 * the money came from or went.
 */
export async function findLikeTransfers(
  db: Db,
  user: CurrentUser,
  looks: TransferLook[],
): Promise<ImportMatch[][]> {
  if (looks.length === 0) return [];
  const found = await db
    .select({
      id: transfers.id,
      userId: transfers.userId,
      date: transfers.date,
      amountCents: transfers.amountCents,
      currency: transfers.currency,
      fromAccountId: transfers.fromAccountId,
      toAccountId: transfers.toAccountId,
      note: transfers.note,
      pending: transfers.pending,
    })
    .from(transfers)
    .where(
      and(
        visibleTo(transfers, user),
        inArray(transfers.date, unique(looks.map((l) => l.date))),
      ),
    );
  return looks.map((look) =>
    found
      .filter(
        (t) =>
          t.date === look.date &&
          t.amountCents === look.amountCents &&
          t.currency === look.currency &&
          (t.fromAccountId ?? look.fromAccountId) === look.fromAccountId &&
          (t.toAccountId ?? look.toAccountId) === look.toAccountId,
      )
      .map(toMatch),
  );
}

/**
 * For each of `looks` (rows going into `accountId`), the pending entries of
 * that account (imported before the bank completed them) it may complete:
 * same kind, place and amount, dated on its day or a few days before.
 */
export async function findPendingEntries(
  db: Db,
  user: CurrentUser,
  accountId: string,
  looks: EntryLook[],
): Promise<ImportMatch[][]> {
  if (looks.length === 0) return [];
  const { from, till } = pendingWindow(looks.map((l) => l.date));
  const found = await db
    .select({
      id: expenseEntries.id,
      userId: expenseEntries.userId,
      date: expenseEntries.date,
      kind: expenseEntries.kind,
      amountCents: expenseEntries.amountCents,
      currency: expenseEntries.currency,
      note: expenseEntries.note,
      pending: expenseEntries.pending,
      place: places.name,
    })
    .from(expenseEntries)
    .leftJoin(places, eq(places.id, expenseEntries.placeId))
    .where(
      and(
        visibleTo(expenseEntries, user),
        eq(expenseEntries.accountId, accountId),
        eq(expenseEntries.pending, true),
        gte(expenseEntries.date, from),
        lte(expenseEntries.date, till),
      ),
    );
  return looks.map((look) =>
    found
      .filter(
        (e) =>
          mayComplete(e.date, look.date) &&
          e.kind === look.kind &&
          e.amountCents === look.amountCents &&
          e.currency === look.currency &&
          (e.place ?? "").toLowerCase() === look.place.toLowerCase(),
      )
      .map(toMatch),
  );
}

/**
 * For each of `looks` (transfer rows of `accountId`'s statement), the pending
 * transfers (imported before the bank completed them) it may complete: the
 * same amount between the same accounts, the same way, dated on its day or a
 * few days before.
 */
export async function findPendingTransfers(
  db: Db,
  user: CurrentUser,
  accountId: string,
  looks: TransferLook[],
): Promise<ImportMatch[][]> {
  if (looks.length === 0) return [];
  const { from, till } = pendingWindow(looks.map((l) => l.date));
  const found = await db
    .select({
      id: transfers.id,
      userId: transfers.userId,
      date: transfers.date,
      amountCents: transfers.amountCents,
      currency: transfers.currency,
      fromAccountId: transfers.fromAccountId,
      toAccountId: transfers.toAccountId,
      note: transfers.note,
      pending: transfers.pending,
    })
    .from(transfers)
    .where(
      and(
        visibleTo(transfers, user),
        eq(transfers.pending, true),
        or(
          eq(transfers.fromAccountId, accountId),
          eq(transfers.toAccountId, accountId),
        ),
        gte(transfers.date, from),
        lte(transfers.date, till),
      ),
    );
  return looks.map((look) =>
    found
      .filter(
        (t) =>
          mayComplete(t.date, look.date) &&
          t.amountCents === look.amountCents &&
          t.currency === look.currency &&
          t.fromAccountId === look.fromAccountId &&
          t.toAccountId === look.toAccountId,
      )
      .map(toMatch),
  );
}
