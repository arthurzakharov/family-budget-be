import { Hono } from "hono";
import { and, eq, ne, sum } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import {
  accountPurpose,
  etfAllocations,
  plannedPaymentAmounts,
  plannedPayments,
  transactions,
} from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, chosenUserId, recordId } from "@/lib/access";
import { assertUsableCategory, type WorkspaceCategory } from "@/lib/categories";
import { recordCurrency } from "@/lib/currencies";
import { momentOf } from "@/lib/dates";
import { findLikeEntries } from "@/lib/lookalikes";
import { placeIdFor, rememberCategory } from "@/lib/places";
import {
  adoptMandates,
  amountOn,
  findPlan,
  linkMatching,
  planMatcher,
  sameSides,
  workspacePlans,
} from "@/lib/planned-payments";
import { covers, INTERVAL_MONTHS, periodOf } from "@/lib/schedule";
import { visibleRecord, visibleTo } from "@/lib/records";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type {
  AccountPurpose,
  CurrencyCode,
  Transaction,
  TransactionKind,
} from "@/types/responses";

/** A side's purpose; `null` without its account (the outside world). */
const sidePurpose = z
  .enum(accountPurpose.enumValues, { error: "errors.accountPurpose" })
  .nullish()
  .transform((value) => value ?? null);

/** Checks one side: an account needs its purpose (400 `errors.accountPurpose` at `path`); the outside world has none. */
function withPurpose(
  accountId: string | null,
  purpose: AccountPurpose | null,
  ctx: z.RefinementCtx<unknown>,
  path: string,
): AccountPurpose | null {
  if (accountId === null) return null;
  if (purpose === null) {
    ctx.addIssue({
      code: "custom",
      message: "errors.accountPurpose",
      path: [path],
    });
  }
  return purpose;
}

/**
 * Each side is an account and one of its purposes, or (account left out)
 * the outside world: at least one side is an account, and the two differ.
 * Income and expenses (one side outside) need a category of their kind and
 * may name their place; a transfer (both sides accounts) has neither, and
 * whatever is sent for them is ignored.
 */
const transactionSchema = z
  .object({
    groupId: Schemas.groupId,
    date: Schemas.date(),
    /**
     * The exact time of `date`, `HH:MM`; `null` or left out when not known.
     * It becomes both when the payment started and when it was completed.
     */
    time: Schemas.time.nullish(),
    fromAccountId: Schemas.sideAccountId,
    fromPurpose: sidePurpose,
    toAccountId: Schemas.sideAccountId,
    toPurpose: sidePurpose,
    amountCents: Schemas.amountCents,
    currency: Schemas.currency,
    note: Schemas.note,
    categoryId: z
      .string({ error: "errors.category" })
      .nullish()
      .transform((value) => value ?? null),
    /** The place's name; a new name makes a new place. */
    place: Schemas.placeName,
    userId: Schemas.recordUserId,
    /**
     * Adds income or an expense even if one with its day, kind, place and
     * amount is there already (see POST). Ignored when editing.
     */
    allowDuplicate: z.boolean({ error: "errors.allowDuplicate" }).optional(),
    /**
     * Marks it as a planned payment repeating every so many months (see
     * `PlannedPayment`): the one it is an occurrence of is linked (and
     * repeats so), or else one is made from it (without a start or an end);
     * `null` unmarks it (when editing), and its planned payment goes when no
     * transaction is left linked to it. Left out when editing: stays as it
     * is. When adding without a number, it is linked to a planned payment it
     * matches, if any.
     */
    plannedInterval: z
      .union(
        INTERVAL_MONTHS.map((months) => z.literal(months)),
        { error: "errors.interval" },
      )
      .nullish(),
    /**
     * With it marked: its amount is the planned payment's from its day on
     * (the price went up). Links it to its planned payment, or to the one
     * moving its money (same sides, place and currency) in its period
     * whatever the amount; earlier days keep their amounts.
     */
    plannedFromHere: z.boolean({ error: "errors.plannedFromHere" }).optional(),
    /**
     * With it marked: `true` makes its period the planned payment's last
     * (nothing is expected after it); `false` takes that end away again.
     */
    plannedLast: z.boolean({ error: "errors.plannedLast" }).optional(),
  })
  .transform((t, ctx) => {
    const fromPurpose = withPurpose(
      t.fromAccountId,
      t.fromPurpose,
      ctx,
      "fromPurpose",
    );
    const toPurpose = withPurpose(t.toAccountId, t.toPurpose, ctx, "toPurpose");
    if (t.fromAccountId === null && t.toAccountId === null) {
      ctx.addIssue({
        code: "custom",
        message: "errors.account",
        path: ["toAccountId"],
      });
    } else if (t.fromAccountId === t.toAccountId && fromPurpose === toPurpose) {
      ctx.addIssue({
        code: "custom",
        message: "errors.sameTransferSide",
        path: ["toAccountId"],
      });
    }
    const kind: TransactionKind =
      t.fromAccountId === null
        ? "income"
        : t.toAccountId === null
          ? "expense"
          : "transfer";
    if (kind !== "transfer" && t.categoryId === null) {
      ctx.addIssue({
        code: "custom",
        message: "errors.category",
        path: ["categoryId"],
      });
    }
    return { ...t, fromPurpose, toPurpose, kind };
  });

type TransactionBody = z.output<typeof transactionSchema>;

export const transactionColumns = {
  id: transactions.id,
  userId: transactions.userId,
  groupId: transactions.groupId,
  date: transactions.date,
  kind: transactions.kind,
  fromAccountId: transactions.fromAccountId,
  fromPurpose: transactions.fromPurpose,
  toAccountId: transactions.toAccountId,
  toPurpose: transactions.toPurpose,
  amountCents: transactions.amountCents,
  currency: transactions.currency,
  note: transactions.note,
  categoryId: transactions.categoryId,
  placeId: transactions.placeId,
  plannedPaymentId: transactions.plannedPaymentId,
  mandateReference: transactions.mandateReference,
  startedAt: transactions.startedAt,
  completedAt: transactions.completedAt,
  hasTime: transactions.hasTime,
  pending: transactions.pending,
};

/**
 * The moments a transaction given by hand gets: one moment, `date` at `time`
 * (noon without one), for both when it started and when it was completed.
 */
function handMoments(date: string, time: string | null) {
  const moment = momentOf(date, time);
  return { startedAt: moment, completedAt: moment, hasTime: time !== null };
}

const NOT_FOUND = "errors.recordNotFound";

type TransactionRoutesParams = {
  db: Db;
};

/**
 * Transactions: income, expenses and transfers between the household's
 * accounts (see `transactionSchema`). Reading is for everyone, changes need
 * a non-viewer; both only within the user's groups. Adding income or an
 * expense that looks like one already there (same day, kind, place, amount)
 * answers 409 `errors.duplicateEntry` unless `allowDuplicate` says it is a
 * separate payment. Each may be marked as a planned payment's occurrence
 * (`plannedInterval`), its amount made the planned one from its day on
 * (`plannedFromHere`), or its period made the last (`plannedLast`).
 */
export function createTransactionRoutes({ db }: TransactionRoutesParams) {
  /**
   * Throws unless the group, the sides' accounts and purposes and (for
   * income and expenses) the category are usable. When editing, the
   * transaction's own category stays allowed even if the admin has hidden it
   * since. Answers with the currency and category (`null` for a transfer).
   */
  async function resolve(
    user: CurrentUser,
    body: TransactionBody,
    existing?: { categoryId: string | null },
  ): Promise<{ currency: CurrencyCode; category: WorkspaceCategory | null }> {
    await assertUsableGroup(db, user, body.groupId);
    // Without rates yet, money cannot change currency on the way.
    const currency = await recordCurrency(db, {
      workspaceId: user.workspaceId,
      sides: [
        { accountId: body.fromAccountId, purpose: body.fromPurpose ?? "" },
        { accountId: body.toAccountId, purpose: body.toPurpose ?? "" },
      ],
      requested: body.currency,
    });
    if (body.kind === "transfer") return { currency, category: null };
    const category = await assertUsableCategory(
      db,
      user.workspaceId,
      body.categoryId!,
      existing?.categoryId,
      body.kind,
    );
    return { currency, category };
  }

  /**
   * The id of the place named in the body, made when new; `null` for none
   * and for a transfer. A place without a category of the kind takes this one.
   */
  async function resolvePlace(
    user: CurrentUser,
    body: TransactionBody,
    category: WorkspaceCategory | null,
  ): Promise<string | null> {
    if (category === null) return null;
    const placeId = await placeIdFor(db, user.workspaceId, body.place);
    if (placeId) await rememberCategory(db, placeId, category);
    return placeId;
  }

  /** What the table stores of the body: no derived kind, nor fields that are not columns. */
  const stored = ({
    kind: _kind,
    time: _time,
    place: _place,
    userId: _userId,
    allowDuplicate: _allowDuplicate,
    plannedInterval: _plannedInterval,
    plannedFromHere: _plannedFromHere,
    plannedLast: _plannedLast,
    currency: _currency,
    categoryId: _categoryId,
    ...rest
  }: TransactionBody) => rest;

  async function findTransaction(user: CurrentUser, id: string) {
    const [found] = await db
      .select(transactionColumns)
      .from(transactions)
      .where(visibleRecord(transactions, user, recordId(id, NOT_FOUND)));
    if (!found) throw new ApiError(404, NOT_FOUND);
    return found;
  }

  /**
   * A transaction's ETF split (see `etfAllocations`) as it is edited: gone
   * once it no longer moves money into or out of ETFs; 400
   * `errors.etfSplitExceeds` when its new amount is less than the split.
   */
  async function keepEtfSplit(id: string, body: TransactionBody) {
    if (body.fromPurpose !== "etf" && body.toPurpose !== "etf") {
      await db.delete(etfAllocations).where(eq(etfAllocations.transferId, id));
      return;
    }
    const [split] = await db
      .select({ total: sum(etfAllocations.amountCents).mapWith(Number) })
      .from(etfAllocations)
      .where(eq(etfAllocations.transferId, id));
    if ((split?.total ?? 0) > body.amountCents) {
      throw new ApiError(400, "errors.etfSplitExceeds");
    }
  }

  /** Unlinks `saved` from its planned payment, which goes when no transaction is left linked to it. */
  async function unmark(saved: Transaction): Promise<Transaction> {
    const planId = saved.plannedPaymentId;
    if (planId === null) return saved;
    await db
      .update(transactions)
      .set({ plannedPaymentId: null })
      .where(eq(transactions.id, saved.id));
    const [left] = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(eq(transactions.plannedPaymentId, planId))
      .limit(1);
    if (!left) {
      await db.delete(plannedPayments).where(eq(plannedPayments.id, planId));
    }
    return { ...saved, plannedPaymentId: null };
  }

  /**
   * Marks `saved` as a planned payment's occurrence (see the body's
   * `plannedInterval`, `plannedFromHere` and `plannedLast`), or unmarks it.
   * Without an interval only a transaction that is marked already changes.
   * Answers with it as it is now.
   */
  async function setPlanned(
    user: CurrentUser,
    saved: Transaction,
    body: Pick<
      TransactionBody,
      "plannedInterval" | "plannedFromHere" | "plannedLast"
    >,
  ): Promise<Transaction> {
    const interval = body.plannedInterval;
    if (interval === null) return unmark(saved);
    if (interval === undefined && saved.plannedPaymentId === null) {
      return saved;
    }
    const plans = await workspacePlans(db, user.workspaceId);
    // A new price falls back to a plan moving the same money, never to one of
    // another mandate (another contract with the same payee); its own first.
    const sameContract = (p: (typeof plans)[number]) =>
      sameSides(p, saved) &&
      covers(p, saved.date) &&
      (p.mandateReference === null ||
        saved.mandateReference === null ||
        p.mandateReference === saved.mandateReference);
    const plan =
      plans.find((p) => p.id === saved.plannedPaymentId) ??
      findPlan(plans, saved) ??
      (body.plannedFromHere
        ? (plans.find(
            (p) =>
              sameContract(p) && p.mandateReference === saved.mandateReference,
          ) ?? plans.find(sameContract))
        : undefined);
    let id: string;
    if (plan) {
      id = plan.id;
      if (
        body.plannedFromHere &&
        amountOn(plan, saved.date) !== saved.amountCents
      ) {
        await db
          .insert(plannedPaymentAmounts)
          .values({
            plannedPaymentId: id,
            fromDate: saved.date,
            amountCents: saved.amountCents,
          })
          .onConflictDoUpdate({
            target: [
              plannedPaymentAmounts.plannedPaymentId,
              plannedPaymentAmounts.fromDate,
            ],
            set: { amountCents: saved.amountCents },
          });
      }
      const ends =
        body.plannedLast === true
          ? saved.date
          : body.plannedLast === false &&
              plan.endDate !== null &&
              periodOf(plan, plan.endDate) === periodOf(plan, saved.date)
            ? null
            : plan.endDate;
      if (ends !== null && plan.startDate !== null && ends < plan.startDate) {
        throw new ApiError(400, "errors.endDate");
      }
      await db
        .update(plannedPayments)
        .set({ intervalMonths: interval ?? plan.intervalMonths, endDate: ends })
        .where(eq(plannedPayments.id, id));
    } else {
      const [made] = await db
        .insert(plannedPayments)
        .values({
          workspaceId: user.workspaceId,
          userId: saved.userId,
          groupId: saved.groupId,
          fromAccountId: saved.fromAccountId,
          fromPurpose: saved.fromPurpose,
          toAccountId: saved.toAccountId,
          toPurpose: saved.toPurpose,
          placeId: saved.placeId,
          categoryId: saved.categoryId,
          mandateReference: saved.mandateReference,
          amountCents: saved.amountCents,
          currency: saved.currency,
          note: saved.note,
          anchorDate: saved.date,
          // A new one is marked: `interval` is a number.
          intervalMonths: interval!,
          endDate: body.plannedLast ? saved.date : null,
        })
        .returning({ id: plannedPayments.id });
      id = made!.id;
    }
    // One occurrence a day: a day another transaction of it has already keeps that one.
    const [sameDay] = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        and(
          eq(transactions.plannedPaymentId, id),
          eq(transactions.date, saved.date),
          ne(transactions.id, saved.id),
        ),
      );
    if (!sameDay) {
      await db
        .update(transactions)
        .set({ plannedPaymentId: id })
        .where(eq(transactions.id, saved.id));
    }
    await adoptMandates(db, user.workspaceId);
    await linkMatching(db, user.workspaceId, id);
    return findTransaction(user, saved.id);
  }

  const reader = requireUser(db);
  const editor = requireUser(db, { edit: true });

  return new Hono<AppEnv>()
    .get("/transactions", reader, async (c) => {
      return c.json<Transaction[]>(
        await db
          .select(transactionColumns)
          .from(transactions)
          .where(visibleTo(transactions, c.var.user))
          .orderBy(transactions.date, transactions.createdAt),
      );
    })
    .post(
      "/transactions",
      editor,
      validate("json", transactionSchema),
      async (c) => {
        const body = c.req.valid("json");
        const user = c.var.user;
        const { currency, category } = await resolve(user, body);
        if (category && !body.allowDuplicate) {
          const [matches] = await findLikeEntries(db, user, [
            {
              date: body.date,
              kind: category.kind,
              amountCents: body.amountCents,
              currency,
              place: body.place,
            },
          ]);
          if (matches!.length > 0) {
            throw new ApiError(409, "errors.duplicateEntry");
          }
        }
        const owner =
          (await chosenUserId(db, user, body.userId, body.groupId)) ?? user.id;
        const placeId = await resolvePlace(user, body, category);
        // Unless marked, an occurrence of a planned payment it matches.
        const plannedPaymentId =
          typeof body.plannedInterval === "number"
            ? null
            : (await planMatcher(db, user.workspaceId))({
                ...stored(body),
                date: body.date,
                placeId,
                currency,
              });
        const [created] = await db
          .insert(transactions)
          .values({
            ...stored(body),
            ...handMoments(body.date, body.time ?? null),
            currency,
            categoryId: category?.id ?? null,
            placeId,
            plannedPaymentId,
            workspaceId: user.workspaceId,
            userId: owner,
          })
          .returning(transactionColumns);
        const saved = await setPlanned(user, created!, {
          ...body,
          plannedInterval: body.plannedInterval ?? undefined,
        });
        return c.json<Transaction>(saved, 201);
      },
    )
    .put(
      "/transactions/:id",
      editor,
      validate("json", transactionSchema),
      async (c) => {
        const body = c.req.valid("json");
        const user = c.var.user;
        const existing = await findTransaction(user, c.req.param("id"));
        const { currency, category } = await resolve(user, body, existing);
        // Keeps the user unless the admin picked another one.
        const owner = await chosenUserId(db, user, body.userId, body.groupId);
        await keepEtfSplit(existing.id, body);
        const placeId = await resolvePlace(user, body, category);
        // The form shows a transaction's day and (when exact) the time it was
        // completed. Unless those changed, it keeps its moments, so an
        // imported one keeps both of its own.
        const time = body.time ?? null;
        const shownTime = existing.hasTime
          ? existing.completedAt.slice(11, 16)
          : null;
        const moved = body.date !== existing.date || time !== shownTime;
        const [updated] = await db
          .update(transactions)
          .set({
            ...stored(body),
            ...(moved && handMoments(body.date, time)),
            currency,
            categoryId: category?.id ?? null,
            placeId,
            ...(owner && { userId: owner }),
          })
          .where(eq(transactions.id, existing.id))
          .returning(transactionColumns);
        return c.json<Transaction>(await setPlanned(user, updated!, body));
      },
    )
    .delete("/transactions/:id", editor, async (c) => {
      const existing = await findTransaction(c.var.user, c.req.param("id"));
      await db.delete(transactions).where(eq(transactions.id, existing.id));
      return c.body(null, 204);
    });
}
