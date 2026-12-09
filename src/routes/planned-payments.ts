import { Hono } from "hono";
import { and, asc, eq, gte, inArray, isNotNull, notExists } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import {
  dismissedNotifications,
  expenseEntries,
  plannedPayments,
  users,
} from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, chosenUserId, recordId } from "@/lib/access";
import { recordCurrency } from "@/lib/currencies";
import { assertUsableCategory } from "@/lib/categories";
import { firstOpenDate, makeDueEntries } from "@/lib/planned-payments";
import { visibleRecord, visibleTo } from "@/lib/records";
import { INTERVAL_MONTHS, occurrencesBetween } from "@/lib/schedule";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type {
  CurrencyCode,
  ExpenseEntry,
  PlannedPayment,
  UpcomingPayment,
} from "@/types/responses";

const paymentSchema = z
  .object({
    groupId: Schemas.groupId,
    categoryId: z.string({ error: "errors.category" }),
    amountCents: Schemas.amountCents,
    fixedAmount: z.boolean({ error: "errors.fixedAmount" }),
    source: Schemas.moneySource,
    accountId: Schemas.accountId,
    currency: Schemas.currency,
    note: Schemas.note,
    startDate: Schemas.date(),
    intervalMonths: z.union(
      INTERVAL_MONTHS.map((months) => z.literal(months)),
      { error: "errors.interval" },
    ),
    endDate: Schemas.date("errors.endDate")
      .nullish()
      .transform((value) => value ?? null),
    userId: Schemas.recordUserId,
  })
  .refine((p) => p.endDate === null || p.endDate >= p.startDate, {
    error: "errors.endDate",
    path: ["endDate"],
  });

const upcomingQuery = z.object({
  from: Schemas.date(),
  to: Schemas.date(),
});

const dismissSchema = z.object({
  entryIds: z
    .array(z.uuid({ error: "errors.entryIds" }), { error: "errors.entryIds" })
    .max(1000, { error: "errors.entryIds" }),
});

const columns = {
  id: plannedPayments.id,
  userId: plannedPayments.userId,
  groupId: plannedPayments.groupId,
  categoryId: plannedPayments.categoryId,
  amountCents: plannedPayments.amountCents,
  currency: plannedPayments.currency,
  fixedAmount: plannedPayments.fixedAmount,
  source: plannedPayments.source,
  accountId: plannedPayments.accountId,
  note: plannedPayments.note,
  startDate: plannedPayments.startDate,
  intervalMonths: plannedPayments.intervalMonths,
  endDate: plannedPayments.endDate,
};

const entryColumns = {
  id: expenseEntries.id,
  userId: expenseEntries.userId,
  groupId: expenseEntries.groupId,
  date: expenseEntries.date,
  kind: expenseEntries.kind,
  categoryId: expenseEntries.categoryId,
  amountCents: expenseEntries.amountCents,
  currency: expenseEntries.currency,
  source: expenseEntries.source,
  accountId: expenseEntries.accountId,
  note: expenseEntries.note,
  placeId: expenseEntries.placeId,
  plannedPaymentId: expenseEntries.plannedPaymentId,
  needsConfirmation: expenseEntries.needsConfirmation,
  startedAt: expenseEntries.startedAt,
  completedAt: expenseEntries.completedAt,
  hasTime: expenseEntries.hasTime,
  pending: expenseEntries.pending,
};

const NOT_FOUND = "errors.plannedPaymentNotFound";

/** Rows hold any integer in `intervalMonths`; the API only ever writes allowed ones. */
const toPayment = (
  row: { intervalMonths: number } & Omit<PlannedPayment, "intervalMonths">,
) => row as PlannedPayment;

type PlannedPaymentRoutesParams = {
  db: Db;
  /** Today as `YYYY-MM-DD`: planned payments due by then become entries. */
  today: () => string;
};

/**
 * Planned payments and the notifications their entries bring. Reading is for
 * everyone, changes need a non-viewer; both only within the user's groups.
 * Every user sees each entry a planned payment made (since they joined) as a
 * notification until they close it.
 */
export function createPlannedPaymentRoutes({
  db,
  today,
}: PlannedPaymentRoutesParams) {
  async function findPayment(user: CurrentUser, id: string) {
    const [found] = await db
      .select({ ...columns, lastDoneDate: plannedPayments.lastDoneDate })
      .from(plannedPayments)
      .where(visibleRecord(plannedPayments, user, recordId(id, NOT_FOUND)));
    if (!found) throw new ApiError(404, NOT_FOUND);
    return found;
  }

  async function assertValid(
    user: CurrentUser,
    body: {
      categoryId: string;
      groupId: string;
      source: string;
      accountId: string;
      currency?: CurrencyCode | undefined;
    },
    existing?: { categoryId: string },
  ): Promise<CurrencyCode> {
    await assertUsableCategory(
      db,
      user.workspaceId,
      body.categoryId,
      existing?.categoryId,
    );
    await assertUsableGroup(db, user, body.groupId);
    return recordCurrency(db, {
      workspaceId: user.workspaceId,
      sides: [
        { source: body.source, accountId: body.accountId, purpose: "current" },
      ],
      requested: body.currency,
    });
  }

  const reader = requireUser(db);
  const editor = requireUser(db, { edit: true });

  return (
    new Hono<AppEnv>()
      .get("/expenses/planned", reader, async (c) =>
        c.json<PlannedPayment[]>(
          (
            await db
              .select(columns)
              .from(plannedPayments)
              .where(visibleTo(plannedPayments, c.var.user))
              .orderBy(plannedPayments.startDate, plannedPayments.createdAt)
          ).map(toPayment),
        ),
      )
      // Payments still to come between two days, both included.
      .get(
        "/expenses/planned/upcoming",
        reader,
        validate("query", upcomingQuery),
        async (c) => {
          const { from, to } = c.req.valid("query");
          const user = c.var.user;
          await makeDueEntries(db, user.workspaceId, today());
          const payments = await db
            .select({ ...columns, lastDoneDate: plannedPayments.lastDoneDate })
            .from(plannedPayments)
            .where(visibleTo(plannedPayments, user));
          const upcoming: UpcomingPayment[] = payments.flatMap((p) => {
            const open = firstOpenDate(p);
            return occurrencesBetween(p, open > from ? open : from, to).map(
              (date) => ({
                plannedPaymentId: p.id,
                groupId: p.groupId,
                categoryId: p.categoryId,
                amountCents: p.amountCents,
                currency: p.currency,
                fixedAmount: p.fixedAmount,
                source: p.source,
                accountId: p.accountId,
                note: p.note,
                date,
              }),
            );
          });
          upcoming.sort((a, b) => a.date.localeCompare(b.date));
          return c.json<UpcomingPayment[]>(upcoming);
        },
      )
      .post(
        "/expenses/planned",
        editor,
        validate("json", paymentSchema),
        async (c) => {
          const { userId, ...body } = c.req.valid("json");
          const user = c.var.user;
          const currency = await assertValid(user, body);
          const owner =
            (await chosenUserId(db, user, userId, body.groupId)) ?? user.id;
          const [created] = await db
            .insert(plannedPayments)
            .values({
              ...body,
              currency,
              workspaceId: user.workspaceId,
              userId: owner,
            })
            .returning(columns);
          // A payment starting today or earlier makes its entries right away.
          await makeDueEntries(db, user.workspaceId, today());
          return c.json<PlannedPayment>(toPayment(created!), 201);
        },
      )
      // Changes only the payments still to come; entries already made stay as they are.
      .put(
        "/expenses/planned/:id",
        editor,
        validate("json", paymentSchema),
        async (c) => {
          const { userId, ...body } = c.req.valid("json");
          const user = c.var.user;
          const existing = await findPayment(user, c.req.param("id"));
          const currency = await assertValid(user, body, existing);
          // Keeps the user unless the admin picked another one.
          const owner = await chosenUserId(db, user, userId, body.groupId);
          const [updated] = await db
            .update(plannedPayments)
            .set({ ...body, currency, ...(owner && { userId: owner }) })
            .where(eq(plannedPayments.id, existing.id))
            .returning(columns);
          await makeDueEntries(db, user.workspaceId, today());
          return c.json<PlannedPayment>(toPayment(updated!));
        },
      )
      // Stops the payment; entries it already made stay.
      .delete("/expenses/planned/:id", editor, async (c) => {
        const existing = await findPayment(c.var.user, c.req.param("id"));
        await db
          .delete(plannedPayments)
          .where(eq(plannedPayments.id, existing.id));
        return c.body(null, 204);
      })
      // Entries planned payments made that the user has not closed yet, oldest first.
      .get("/notifications", reader, async (c) => {
        const user = c.var.user;
        await makeDueEntries(db, user.workspaceId, today());
        const [me] = await db
          .select({ createdAt: users.createdAt })
          .from(users)
          .where(eq(users.id, user.id));
        return c.json<ExpenseEntry[]>(
          await db
            .select(entryColumns)
            .from(expenseEntries)
            .where(
              and(
                visibleTo(expenseEntries, user),
                isNotNull(expenseEntries.plannedPaymentId),
                // Not what came due before the user joined.
                gte(expenseEntries.createdAt, me!.createdAt),
                notExists(
                  db
                    .select()
                    .from(dismissedNotifications)
                    .where(
                      and(
                        eq(dismissedNotifications.userId, user.id),
                        eq(dismissedNotifications.entryId, expenseEntries.id),
                      ),
                    ),
                ),
              ),
            )
            .orderBy(asc(expenseEntries.date), asc(expenseEntries.createdAt)),
        );
      })
      // Closes notifications for the current user only; unknown ids are ignored.
      .post(
        "/notifications/dismiss",
        reader,
        validate("json", dismissSchema),
        async (c) => {
          const user = c.var.user;
          const ids = [...new Set(c.req.valid("json").entryIds)];
          if (ids.length > 0) {
            const visible = await db
              .select({ id: expenseEntries.id })
              .from(expenseEntries)
              .where(
                and(
                  visibleTo(expenseEntries, user),
                  inArray(expenseEntries.id, ids),
                ),
              );
            if (visible.length > 0) {
              await db
                .insert(dismissedNotifications)
                .values(
                  visible.map(({ id }) => ({ userId: user.id, entryId: id })),
                )
                .onConflictDoNothing();
            }
          }
          return c.body(null, 204);
        },
      )
  );
}
