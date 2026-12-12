import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { users } from "@/db/schema";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { LayoutPage, PageLayouts } from "@/types/responses";

const LAYOUT_PAGES = [
  "moneyFlow",
  "budget",
  "deposit",
  "etf",
  "crypto",
] as const satisfies readonly LayoutPage[];

const ERROR = "errors.pageLayouts";

// Which ids a page has is the frontend's business; this only keeps them small.
const sectionIds = z
  .array(
    z
      .string({ error: ERROR })
      .min(1, { error: ERROR })
      .max(50, { error: ERROR }),
    { error: ERROR },
  )
  .max(30, { error: ERROR })
  .transform((ids) => [...new Set(ids)]);

const layoutSchema = z.object(
  {
    order: sectionIds,
    multiple: z.boolean({ error: ERROR }),
    firstOpen: z.boolean({ error: ERROR }),
    hidden: sectionIds.optional(),
  },
  { error: ERROR },
);

const pageIds = z
  .array(z.enum(LAYOUT_PAGES, { error: ERROR }), { error: ERROR })
  .max(LAYOUT_PAGES.length * 2, { error: ERROR })
  .transform((pages) => [...new Set(pages)]);

const pagesSchema = z.object(
  { order: pageIds, hidden: pageIds },
  { error: ERROR },
);

// Only the known pages, each one optional, and the pages' own order; anything
// else is refused.
const layoutsSchema = z.strictObject(
  {
    ...(Object.fromEntries(
      LAYOUT_PAGES.map((page) => [page, layoutSchema.optional()]),
    ) as Record<LayoutPage, z.ZodOptional<typeof layoutSchema>>),
    pages: pagesSchema.optional(),
  },
  { error: ERROR },
);

/**
 * The logged-in user's own page layouts (see `PageLayouts`), so they follow
 * them to every device. They are only about how the app looks to that user,
 * so anyone can change theirs, viewers too.
 */
export function createPreferenceRoutes(db: Db) {
  const user = requireUser(db);

  return (
    new Hono<AppEnv>()
      .get("/preferences/page-layouts", user, async (c) => {
        const [row] = await db
          .select({ pageLayouts: users.pageLayouts })
          .from(users)
          .where(eq(users.id, c.var.user.id));
        return c.json<PageLayouts>(row!.pageLayouts);
      })
      // Replaces them all; a page left out goes back to the defaults.
      .put(
        "/preferences/page-layouts",
        user,
        validate("json", layoutsSchema),
        async (c) => {
          const body = c.req.valid("json");
          // Pages sent as `undefined` don't belong in the stored JSON.
          const pageLayouts: PageLayouts = Object.fromEntries(
            Object.entries(body).filter(([, layout]) => layout !== undefined),
          );
          await db
            .update(users)
            .set({ pageLayouts })
            .where(eq(users.id, c.var.user.id));
          return c.json<PageLayouts>(pageLayouts);
        },
      )
  );
}
