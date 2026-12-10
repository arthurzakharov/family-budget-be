import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { expenseCategories, workspaces } from "@/db/schema";
import { ApiError } from "@/errors";
import { workspaceCategories } from "@/lib/categories";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { Category, CategoryKind, CategoryNames } from "@/types/responses";

/** A name in one language: blank or left out is none. */
const languageName = z
  .string({ error: "errors.name" })
  .trim()
  .max(100, { error: "errors.name" })
  .nullish()
  .transform((name) => (name ? name : null));

/** A custom category's names (see `CategoryNames`): at least one language's. */
const categoryNamesSchema = z
  .object({ en: languageName, ru: languageName }, { error: "errors.name" })
  .refine((names) => names.en !== null || names.ru !== null, {
    error: "errors.name",
  });

const createCategorySchema = z.object({
  names: categoryNamesSchema,
  kind: z.enum(["expense", "income"], { error: "errors.categoryKind" }),
});

/** Either or both: built-in categories have no names to change. */
const updateCategorySchema = z.object({
  hidden: z.boolean({ error: "errors.hidden" }).optional(),
  names: categoryNamesSchema.optional(),
});

/** Whether another custom category of `kind` has one of these names already (in its language, any case). */
const nameTaken = (
  categories: Category[],
  kind: CategoryKind,
  names: CategoryNames,
  except?: string,
) =>
  categories.some(
    (cat) =>
      cat.kind === kind &&
      cat.id !== except &&
      cat.names !== null &&
      (["en", "ru"] as const).some(
        (lang) =>
          names[lang] !== null &&
          cat.names![lang]?.toLowerCase() === names[lang].toLowerCase(),
      ),
  );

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
          const { names, kind } = c.req.valid("json");
          const { workspaceId } = c.var.user;
          if (nameTaken(await categoriesOf(workspaceId), kind, names)) {
            throw new ApiError(400, "errors.categoryNameTaken");
          }
          await db
            .insert(expenseCategories)
            .values({ workspaceId, kind, nameEn: names.en, nameRu: names.ru });
          return c.json<Category[]>(await categoriesOf(workspaceId), 201);
        },
      )
      // Shows or hides a category, or renames a custom one (in each language); answers with all categories.
      .put(
        "/expenses/categories/:id",
        admin,
        validate("json", updateCategorySchema),
        async (c) => {
          const { hidden, names } = c.req.valid("json");
          const { workspaceId } = c.var.user;
          const id = c.req.param("id");
          const categories = await categoriesOf(workspaceId);
          const category = categories.find((cat) => cat.id === id);
          if (!category) throw new ApiError(404, "errors.categoryNotFound");
          if (names !== undefined) {
            if (category.names === null) {
              throw new ApiError(400, "errors.categoryBuiltIn");
            }
            if (nameTaken(categories, category.kind, names, id)) {
              throw new ApiError(400, "errors.categoryNameTaken");
            }
            await db
              .update(expenseCategories)
              .set({ nameEn: names.en, nameRu: names.ru })
              .where(eq(expenseCategories.id, id));
          }
          if (hidden !== undefined) {
            const others = categories
              .filter((cat) => cat.hidden && cat.id !== id)
              .map((cat) => cat.id);
            await db
              .update(workspaces)
              .set({ hiddenCategories: hidden ? [...others, id] : others })
              .where(eq(workspaces.id, workspaceId));
          }
          return c.json<Category[]>(await categoriesOf(workspaceId));
        },
      )
  );
}
