import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { expenseEntries, places, transfers } from "@/db/schema";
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
      .map(({ id, userId, note }) => ({ id, userId, note })),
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
      .map(({ id, userId, note }) => ({ id, userId, note })),
  );
}
