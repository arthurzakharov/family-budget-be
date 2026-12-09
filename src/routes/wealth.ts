import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { workspaces } from "@/db/schema";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { WealthPart, WealthSettings } from "@/types/responses";

const WEALTH_PARTS = [
  "moneyFlow",
  "deposit",
  "etf",
  "crypto",
] as const satisfies readonly WealthPart[];

const settingsSchema = z.object({
  /** Any of the parts, none or several; kept in their usual order without repeats. */
  parts: z.array(z.enum(WEALTH_PARTS, { error: "errors.wealthParts" }), {
    error: "errors.wealthParts",
  }),
});

/**
 * What the home screen's total wealth adds up by default. Everyone reads it;
 * the admin sets it. Each user can still add or leave out parts on their own
 * screen; that choice is not stored here.
 */
export function createWealthRoutes(db: Db) {
  const user = requireUser(db);
  const admin = requireUser(db, { admin: true });

  const settingsOf = async (workspaceId: string): Promise<WealthSettings> => {
    const [row] = await db
      .select({ parts: workspaces.wealthParts })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    return { parts: row!.parts };
  };

  return new Hono<AppEnv>()
    .get("/wealth", user, async (c) =>
      c.json<WealthSettings>(await settingsOf(c.var.user.workspaceId)),
    )
    .put("/wealth", admin, validate("json", settingsSchema), async (c) => {
      const picked = new Set(c.req.valid("json").parts);
      const parts = WEALTH_PARTS.filter((p) => picked.has(p));
      await db
        .update(workspaces)
        .set({ wealthParts: parts })
        .where(eq(workspaces.id, c.var.user.workspaceId));
      return c.json<WealthSettings>({ parts });
    });
}
