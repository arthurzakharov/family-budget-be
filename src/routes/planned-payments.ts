import { Hono } from "hono";
import { count, eq, inArray, max } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import {
  plannedPaymentAmounts,
  plannedPayments,
  transactions,
} from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, recordId } from "@/lib/access";
import {
  firstTransactionDate,
  linkMatching,
  plannedLinks,
  unfulfilled,
  withAmountChanges,
} from "@/lib/planned-payments";
import {
  checkSides,
  resolveMoney,
  resolvePlace,
  sidePurpose,
} from "@/lib/sides";
import { visibleRecord, visibleTo } from "@/lib/records";
import { INTERVAL_MONTHS } from "@/lib/schedule";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { PlannedPayment, UpcomingPayment } from "@/types/responses";

/**
 * What the admin may change of a planned payment; where its money moves comes
 * from its transactions. `amountChanges` replace its changes (one a day).
 */
const paymentSchema = z
  .object({
    groupId: Schemas.groupId,
    amountCents: Schemas.amountCents,
    amountChanges: z
      .array(
        z.object({
          fromDate: Schemas.date("errors.amountChange"),
          amountCents: Schemas.amountCents,
        }),
        { error: "errors.amountChange" },
      )
      .max(100, { error: "errors.amountChange" })
      .refine(
        (changes) =>
          new Set(changes.map((c) => c.fromDate)).size === changes.length,
        { error: "errors.amountChange" },
      ),
    note: Schemas.note,
    startDate: Schemas.date("errors.startDate")
      .nullish()
      .transform((value) => value ?? null),
    intervalMonths: z.union(
      INTERVAL_MONTHS.map((months) => z.literal(months)),
      { error: "errors.interval" },
    ),
    /** Left out: as it is. */
    spreadMonthly: z.boolean().optional(),
    endDate: Schemas.date("errors.endDate")
      .nullish()
      .transform((value) => value ?? null),
  })
  .refine(
    (p) =>
      p.endDate === null || p.startDate === null || p.endDate >= p.startDate,
    {
      error: "errors.endDate",
      path: ["endDate"],
    },
  );

/**
 * A planned payment the admin adds by hand, before any transaction of it (a
 * new contract, one charged later): where its money moves (see `checkSides`),
 * its amount and when it is first due (`anchorDate`; it is expected from that
 * day's period on, every `intervalMonths` months, until `endDate`'s period).
 */
const newPaymentSchema = z
  .object({
    groupId: Schemas.groupId,
    fromAccountId: Schemas.sideAccountId,
    fromPurpose: sidePurpose,
    toAccountId: Schemas.sideAccountId,
    toPurpose: sidePurpose,
    currency: Schemas.currency,
    categoryId: z
      .string({ error: "errors.category" })
      .nullish()
      .transform((value) => value ?? null),
    /** The place's name; a new name makes a new place. */
    place: Schemas.placeName,
    amountCents: Schemas.amountCents,
    note: Schemas.note,
    anchorDate: Schemas.date(),
    intervalMonths: z.union(
      INTERVAL_MONTHS.map((months) => z.literal(months)),
      { error: "errors.interval" },
    ),
    /** See `PlannedPayment.spreadMonthly`; spread unless said otherwise. */
    spreadMonthly: z.boolean().default(true),
    endDate: Schemas.date("errors.endDate")
      .nullish()
      .transform((value) => value ?? null),
  })
  .refine((p) => p.endDate === null || p.endDate >= p.anchorDate, {
    error: "errors.endDate",
    path: ["endDate"],
  })
  .transform(checkSides);

const upcomingQuery = z.object({
  from: Schemas.date(),
  to: Schemas.date(),
});

const columns = {
  id: plannedPayments.id,
  userId: plannedPayments.userId,
  groupId: plannedPayments.groupId,
  kind: plannedPayments.kind,
  fromAccountId: plannedPayments.fromAccountId,
  fromPurpose: plannedPayments.fromPurpose,
  toAccountId: plannedPayments.toAccountId,
  toPurpose: plannedPayments.toPurpose,
  placeId: plannedPayments.placeId,
  categoryId: plannedPayments.categoryId,
  mandateReference: plannedPayments.mandateReference,
  amountCents: plannedPayments.amountCents,
  currency: plannedPayments.currency,
  note: plannedPayments.note,
  anchorDate: plannedPayments.anchorDate,
  startDate: plannedPayments.startDate,
  intervalMonths: plannedPayments.intervalMonths,
  spreadMonthly: plannedPayments.spreadMonthly,
  endDate: plannedPayments.endDate,
};

const NOT_FOUND = "errors.plannedPaymentNotFound";

/** A row as read: any integer in `intervalMonths` (the API only ever writes allowed ones). */
type Row = { intervalMonths: number } & Omit<
  PlannedPayment,
  "intervalMonths" | "amountChanges" | "lastDate" | "count"
>;

/**
 * Planned payments: phantoms the budget counts on (see `PlannedPayment`).
 * They are made by marking transactions (`POST`/`PUT /transactions`), or by
 * the admin here before any transaction of theirs. Reading is for everyone within their groups; changing and deleting
 * them is the admin's.
 */
export function createPlannedPaymentRoutes(db: Db) {
  /** The payments with their amount changes, and when they last happened and how many times. */
  async function withLinks(rows: Row[]): Promise<PlannedPayment[]> {
    const stats =
      rows.length === 0
        ? []
        : await db
            .select({
              id: transactions.plannedPaymentId,
              lastDate: max(transactions.date),
              count: count(),
            })
            .from(transactions)
            .where(
              inArray(
                transactions.plannedPaymentId,
                rows.map((r) => r.id),
              ),
            )
            .groupBy(transactions.plannedPaymentId);
    return (await withAmountChanges(db, rows)).map((row) => {
      const found = stats.find((s) => s.id === row.id);
      return {
        ...(row as Omit<PlannedPayment, "lastDate" | "count">),
        lastDate: found?.lastDate ?? null,
        count: found?.count ?? 0,
      };
    });
  }

  async function findPayment(user: CurrentUser, id: string) {
    const [found] = await db
      .select(columns)
      .from(plannedPayments)
      .where(visibleRecord(plannedPayments, user, recordId(id, NOT_FOUND)));
    if (!found) throw new ApiError(404, NOT_FOUND);
    return found;
  }

  const reader = requireUser(db);
  const admin = requireUser(db, { admin: true });

  return (
    new Hono<AppEnv>()
      .get("/expenses/planned", reader, async (c) =>
        c.json<PlannedPayment[]>(
          await withLinks(
            await db
              .select(columns)
              .from(plannedPayments)
              .where(visibleTo(plannedPayments, c.var.user))
              .orderBy(plannedPayments.anchorDate, plannedPayments.createdAt),
          ),
        ),
      )
      // Occurrences between two days (both included) no transaction has fulfilled yet.
      .get(
        "/expenses/planned/upcoming",
        reader,
        validate("query", upcomingQuery),
        async (c) => {
          const { from, to } = c.req.valid("query");
          const user = c.var.user;
          const [plans, links, firstDate] = await Promise.all([
            db
              .select(columns)
              .from(plannedPayments)
              .where(visibleTo(plannedPayments, user))
              .then((rows) => withAmountChanges(db, rows)),
            plannedLinks(db, user.workspaceId),
            firstTransactionDate(db, user.workspaceId),
          ]);
          return c.json<UpcomingPayment[]>(
            unfulfilled(plans, links, from, to, firstDate).map(
              ({ plan, date, amountCents }) => ({
                plannedPaymentId: plan.id,
                groupId: plan.groupId,
                kind: plan.kind,
                fromAccountId: plan.fromAccountId,
                fromPurpose: plan.fromPurpose,
                toAccountId: plan.toAccountId,
                toPurpose: plan.toPurpose,
                placeId: plan.placeId,
                categoryId: plan.categoryId,
                amountCents,
                currency: plan.currency,
                note: plan.note,
                date,
              }),
            ),
          );
        },
      )
      // Adds one by hand; transactions of its periods already there link to it.
      .post(
        "/expenses/planned",
        admin,
        validate("json", newPaymentSchema),
        async (c) => {
          const body = c.req.valid("json");
          const user = c.var.user;
          const { currency, category } = await resolveMoney(db, user, body);
          const placeId = await resolvePlace(
            db,
            user.workspaceId,
            body.place,
            category,
          );
          const [made] = await db
            .insert(plannedPayments)
            .values({
              workspaceId: user.workspaceId,
              userId: user.id,
              groupId: body.groupId,
              fromAccountId: body.fromAccountId,
              fromPurpose: body.fromPurpose,
              toAccountId: body.toAccountId,
              toPurpose: body.toPurpose,
              placeId,
              categoryId: category?.id ?? null,
              amountCents: body.amountCents,
              currency,
              note: body.note,
              anchorDate: body.anchorDate,
              // Expected from its first due day's period, not before.
              startDate: body.anchorDate,
              intervalMonths: body.intervalMonths,
              spreadMonthly: body.spreadMonthly,
              endDate: body.endDate,
            })
            .returning({ id: plannedPayments.id });
          await linkMatching(db, user.workspaceId, made!.id);
          const [payment] = await withLinks([
            await findPayment(user, made!.id),
          ]);
          return c.json<PlannedPayment>(payment!, 201);
        },
      )
      // Changes what is still expected; linked transactions stay as they are.
      .put(
        "/expenses/planned/:id",
        admin,
        validate("json", paymentSchema),
        async (c) => {
          const { amountChanges, ...body } = c.req.valid("json");
          const user = c.var.user;
          const existing = await findPayment(user, c.req.param("id"));
          await assertUsableGroup(db, user, body.groupId);
          const updated = await db.transaction(async (tx) => {
            await tx
              .delete(plannedPaymentAmounts)
              .where(eq(plannedPaymentAmounts.plannedPaymentId, existing.id));
            if (amountChanges.length > 0) {
              await tx.insert(plannedPaymentAmounts).values(
                amountChanges.map((change) => ({
                  ...change,
                  plannedPaymentId: existing.id,
                })),
              );
            }
            const [row] = await tx
              .update(plannedPayments)
              .set(body)
              .where(eq(plannedPayments.id, existing.id))
              .returning(columns);
            return row;
          });
          const [payment] = await withLinks([updated!]);
          return c.json<PlannedPayment>(payment!);
        },
      )
      // Stops expecting it; its transactions stay, no longer marked.
      .delete("/expenses/planned/:id", admin, async (c) => {
        const existing = await findPayment(c.var.user, c.req.param("id"));
        await db
          .delete(plannedPayments)
          .where(eq(plannedPayments.id, existing.id));
        return c.body(null, 204);
      })
  );
}
