import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { expenseCategories, workspaces } from "@/db/schema";
import { ApiError } from "@/errors";
import { workspaceCategories } from "@/lib/categories";
import * as Schemas from "@/lib/schemas";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { Category } from "@/types/responses";

const createCategorySchema = z.object({
  name: Schemas.name,
  kind: z.enum(["expense", "income"], { error: "errors.categoryKind" }),
});

const updateCategorySchema = z.object({
  hidden: z.boolean({ error: "errors.hidden" }),
});

/**
 * The categories of income and expenses. Everyone reads them, only the admin
 * creates, hides and shows them.
 */
export function createExpenseRoutes(db: Db) {
  const categoriesOf = (workspaceId: string) =>
    workspaceCategories(db, workspaceId);

  const admin = requireUser(db, { admin: true });
  const reader = requireUser(db);

  return (
    new Hono<AppEnv>()
      .get("/expenses/categories", reader, async (c) =>
        c.json<Category[]>(await categoriesOf(c.var.user.workspaceId)),
      )
      // Creates a category in one of the two lists; answers with all categories.
      .post(
        "/expenses/categories",
        admin,
        validate("json", createCategorySchema),
        async (c) => {
          const { name, kind } = c.req.valid("json");
          const { workspaceId } = c.var.user;
          const existing = await categoriesOf(workspaceId);
          const taken = existing.some(
            (cat) =>
              cat.kind === kind &&
              cat.name?.toLowerCase() === name.toLowerCase(),
          );
          if (taken) throw new ApiError(400, "errors.categoryNameTaken");
          await db
            .insert(expenseCategories)
            .values({ workspaceId, kind, name });
          return c.json<Category[]>(await categoriesOf(workspaceId), 201);
        },
      )
      // Shows or hides a category; answers with all categories.
      .put(
        "/expenses/categories/:id",
        admin,
        validate("json", updateCategorySchema),
        async (c) => {
          const { hidden } = c.req.valid("json");
          const { workspaceId } = c.var.user;
          const id = c.req.param("id");
          const categories = await categoriesOf(workspaceId);
          if (!categories.some((cat) => cat.id === id)) {
            throw new ApiError(404, "errors.categoryNotFound");
          }
          const others = categories
            .filter((cat) => cat.hidden && cat.id !== id)
            .map((cat) => cat.id);
          await db
            .update(workspaces)
            .set({ hiddenCategories: hidden ? [...others, id] : others })
            .where(eq(workspaces.id, workspaceId));
          return c.json<Category[]>(await categoriesOf(workspaceId));
        },
      )
  );
}
