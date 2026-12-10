import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "@/db/client";
import { savingsGoals } from "@/db/schema";
import { assertUsableGroup } from "@/lib/access";
import { visibleTo } from "@/lib/records";
import * as Schemas from "@/lib/schemas";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { SavingsGoal } from "@/types/responses";

const goalSchema = z.object({
  groupId: Schemas.groupId,
  month: Schemas.month,
  /** Zero clears what a month would otherwise keep from an earlier goal. */
  amountCents: z
    .number({ error: "errors.amount" })
    .int({ error: "errors.amount" })
    .min(0, { error: "errors.amount" })
    .max(2_147_483_647, { error: "errors.amount" }),
  /** Left out: as it was (not saved for a new month's goal). */
  saved: z.boolean().optional(),
});

const columns = {
  groupId: savingsGoals.groupId,
  month: savingsGoals.month,
  amountCents: savingsGoals.amountCents,
  saved: savingsGoals.saved,
};

/**
 * Monthly savings goals per group. Reading is for everyone, setting needs a
 * non-viewer; both only within the user's groups.
 */
export function createBudgetRoutes(db: Db) {
  return (
    new Hono<AppEnv>()
      .get("/budget/goals", requireUser(db), async (c) =>
        c.json<SavingsGoal[]>(
          await db
            .select(columns)
            .from(savingsGoals)
            // `visibleTo` needs an `id` column; goals are keyed by group and month instead.
            .where(
              visibleTo(
                {
                  id: savingsGoals.groupId,
                  workspaceId: savingsGoals.workspaceId,
                  groupId: savingsGoals.groupId,
                },
                c.var.user,
              ),
            )
            .orderBy(savingsGoals.month),
        ),
      )
      // Sets a group's goal for a month, replacing any goal it had, and whether it is saved.
      .put(
        "/budget/goals",
        requireUser(db, { edit: true }),
        validate("json", goalSchema),
        async (c) => {
          const body = c.req.valid("json");
          const user = c.var.user;
          await assertUsableGroup(db, user, body.groupId);
          const [saved] = await db
            .insert(savingsGoals)
            .values({ ...body, workspaceId: user.workspaceId, userId: user.id })
            .onConflictDoUpdate({
              target: [savingsGoals.groupId, savingsGoals.month],
              set: {
                amountCents: body.amountCents,
                ...(body.saved !== undefined && { saved: body.saved }),
                userId: user.id,
              },
            })
            .returning(columns);
          return c.json<SavingsGoal>(saved!);
        },
      )
  );
}
