import { Hono } from "hono";
import { count, eq, inArray, max } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { plannedPayments, transactions } from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, recordId } from "@/lib/access";
import { plannedLinks, unfulfilled } from "@/lib/planned-payments";
import { visibleRecord, visibleTo } from "@/lib/records";
import { INTERVAL_MONTHS } from "@/lib/schedule";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { PlannedPayment, UpcomingPayment } from "@/types/responses";

/** What the admin may change of a planned payment; its template comes from its transactions. */
const paymentSchema = z
  .object({
    groupId: Schemas.groupId,
    amountCents: Schemas.amountCents,
    note: Schemas.note,
    startDate: Schemas.date(),
    intervalMonths: z.union(
      INTERVAL_MONTHS.map((months) => z.literal(months)),
      { error: "errors.interval" },
    ),
    endDate: Schemas.date("errors.endDate")
      .nullish()
      .transform((value) => value ?? null),
  })
  .refine((p) => p.endDate === null || p.endDate >= p.startDate, {
    error: "errors.endDate",
    path: ["endDate"],
  });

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
  amountCents: plannedPayments.amountCents,
  currency: plannedPayments.currency,
  note: plannedPayments.note,
  startDate: plannedPayments.startDate,
  intervalMonths: plannedPayments.intervalMonths,
  endDate: plannedPayments.endDate,
};

const NOT_FOUND = "errors.plannedPaymentNotFound";

/** A row as read: any integer in `intervalMonths` (the API only ever writes allowed ones). */
type Row = { intervalMonths: number } & Omit<
  PlannedPayment,
  "intervalMonths" | "lastDate" | "count"
>;

/**
 * Planned payments: phantoms the budget counts on (see `PlannedPayment`).
 * They are made by marking transactions (`POST`/`PUT /transactions`), not
 * here. Reading is for everyone within their groups; changing and deleting
 * them is the admin's.
 */
export function createPlannedPaymentRoutes(db: Db) {
  /** The payments with when they last happened and how many times. */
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
    return rows.map((row) => {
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
              .orderBy(plannedPayments.startDate, plannedPayments.createdAt),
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
          const [plans, links] = await Promise.all([
            db
              .select(columns)
              .from(plannedPayments)
              .where(visibleTo(plannedPayments, user)),
            plannedLinks(db, user.workspaceId),
          ]);
          return c.json<UpcomingPayment[]>(
            unfulfilled(plans, links, from, to).map(({ plan, date }) => ({
              plannedPaymentId: plan.id,
              groupId: plan.groupId,
              kind: plan.kind,
              fromAccountId: plan.fromAccountId,
              fromPurpose: plan.fromPurpose,
              toAccountId: plan.toAccountId,
              toPurpose: plan.toPurpose,
              placeId: plan.placeId,
              categoryId: plan.categoryId,
              amountCents: plan.amountCents,
              currency: plan.currency,
              note: plan.note,
              date,
            })),
          );
        },
      )
      // Changes what is still expected; linked transactions stay as they are.
      .put(
        "/expenses/planned/:id",
        admin,
        validate("json", paymentSchema),
        async (c) => {
          const body = c.req.valid("json");
          const user = c.var.user;
          const existing = await findPayment(user, c.req.param("id"));
          await assertUsableGroup(db, user, body.groupId);
          const [updated] = await db
            .update(plannedPayments)
            .set(body)
            .where(eq(plannedPayments.id, existing.id))
            .returning(columns);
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
