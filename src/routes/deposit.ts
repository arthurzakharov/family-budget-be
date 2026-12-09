import { Hono } from "hono";
import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { depositRates, groups, transactions } from "@/db/schema";
import { ApiError } from "@/errors";
import { chosenUserId, recordId } from "@/lib/access";
import { calculateInterest, forGroups } from "@/lib/interest";
import { visibleTo } from "@/lib/records";
import { savingsTransactions } from "@/lib/savings";
import * as Schemas from "@/lib/schemas";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type {
  DepositRate,
  DepositTransaction,
  InterestSummary,
} from "@/types/responses";

const rateSchema = z
  .object({
    ratePercent: z
      .number({ error: "errors.rate" })
      .min(0, { error: "errors.rate" })
      .max(100, { error: "errors.rate" }),
    from: Schemas.date("errors.from").nullable(),
    till: Schemas.date("errors.till").nullable(),
    userId: Schemas.recordUserId,
  })
  .refine((r) => r.from === null || r.till === null || r.from <= r.till, {
    error: "errors.fromAfterTill",
    path: ["till"],
  });

type Period = { from: string | null; till: string | null };

const overlaps = (a: Period, b: Period): boolean =>
  (a.from === null || b.till === null || a.from <= b.till) &&
  (b.from === null || a.till === null || b.from <= a.till);

const rateColumns = {
  id: depositRates.id,
  userId: depositRates.userId,
  ratePercent: depositRates.ratePercent,
  from: depositRates.from,
  till: depositRates.till,
};

const RATE_NOT_FOUND = "errors.rateNotFound";

type CreateDepositRoutesParams = {
  db: Db;
  /** Today as `YYYY-MM-DD`; interest is earned up to this day. */
  today: () => string;
};

/**
 * The interest-bearing deposit: money put in and taken out (transactions to and
 * from accounts' `deposit` purpose, changed as transactions), the interest rate
 * over time and the interest it earned. Reading is for everyone, changing
 * rates needs a non-viewer.
 */
export function createDepositRoutes({ db, today }: CreateDepositRoutesParams) {
  /** Throws `errors.overlap` if `period` overlaps another period of the workspace. */
  async function assertNoOverlap(
    workspaceId: string,
    period: Period,
    exceptId?: string,
  ) {
    const others = await db
      .select(rateColumns)
      .from(depositRates)
      .where(
        and(
          eq(depositRates.workspaceId, workspaceId),
          exceptId === undefined ? undefined : ne(depositRates.id, exceptId),
        ),
      );
    if (others.some((r) => overlaps(period, r))) {
      throw new ApiError(400, "errors.overlap");
    }
  }

  const reader = requireUser(db);
  const editor = requireUser(db, { edit: true });

  return (
    new Hono<AppEnv>()
      .get("/deposit/transactions", reader, async (c) =>
        c.json<DepositTransaction[]>(
          await savingsTransactions(
            db,
            "deposit",
            visibleTo(transactions, c.var.user),
          ),
        ),
      )
      // Rates apply to the whole deposit, so everyone in the workspace sees them all.
      .get("/deposit/rates", reader, async (c) =>
        c.json<DepositRate[]>(
          await db
            .select(rateColumns)
            .from(depositRates)
            .where(eq(depositRates.workspaceId, c.var.user.workspaceId))
            // Oldest first; "from the beginning" (null) before everything.
            .orderBy(sql`${depositRates.from} asc nulls first`),
        ),
      )
      .post(
        "/deposit/rates",
        editor,
        validate("json", rateSchema),
        async (c) => {
          const { userId, ...body } = c.req.valid("json");
          const user = c.var.user;
          await assertNoOverlap(user.workspaceId, body);
          const owner = (await chosenUserId(db, user, userId, null)) ?? user.id;
          const [created] = await db
            .insert(depositRates)
            .values({ ...body, workspaceId: user.workspaceId, userId: owner })
            .returning(rateColumns);
          return c.json<DepositRate>(created!, 201);
        },
      )
      .put(
        "/deposit/rates/:id",
        editor,
        validate("json", rateSchema),
        async (c) => {
          const { userId, ...body } = c.req.valid("json");
          const user = c.var.user;
          const id = recordId(c.req.param("id"), RATE_NOT_FOUND);
          const [existing] = await db
            .select({ id: depositRates.id })
            .from(depositRates)
            .where(
              and(
                eq(depositRates.id, id),
                eq(depositRates.workspaceId, user.workspaceId),
              ),
            );
          if (!existing) throw new ApiError(404, RATE_NOT_FOUND);
          // The period being edited may overlap its own old dates.
          await assertNoOverlap(user.workspaceId, body, id);
          const owner = await chosenUserId(db, user, userId, null);
          const [updated] = await db
            .update(depositRates)
            .set({ ...body, ...(owner && { userId: owner }) })
            .where(eq(depositRates.id, id))
            .returning(rateColumns);
          return c.json<DepositRate>(updated!);
        },
      )
      // Interest is worked out on the whole deposit, since tax is withheld on
      // the whole payout and then split between groups. Users other than the
      // admin only get their own groups' share of it.
      .get("/deposit/interest", reader, async (c) => {
        const user = c.var.user;
        const { workspaceId } = user;
        const [moves, rates, groupRows] = await Promise.all([
          savingsTransactions(
            db,
            "deposit",
            eq(transactions.workspaceId, workspaceId),
          ),
          db
            .select(rateColumns)
            .from(depositRates)
            .where(eq(depositRates.workspaceId, workspaceId)),
          db
            .select({ id: groups.id })
            .from(groups)
            .where(eq(groups.workspaceId, workspaceId)),
        ]);
        const all = calculateInterest({
          transactions: moves,
          rates,
          today: today(),
          groupIds: groupRows.map((g) => g.id),
        });
        return c.json<InterestSummary>(
          user.role === "admin" ? all : forGroups(all, user.groupIds),
        );
      })
  );
}
