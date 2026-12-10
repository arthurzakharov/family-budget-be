import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { expenseCategories, workspaces } from "@/db/schema";
import { ApiError } from "@/errors";
import type { Category, CategoryKind, CategoryNames } from "@/types/responses";

/** Categories every workspace starts with. Their names are translations (`category.<id>`). */
export const BUILT_IN_CATEGORIES: { id: string; kind: CategoryKind }[] = [
  { id: "groceries", kind: "expense" },
  { id: "housing", kind: "expense" },
  { id: "utilities", kind: "expense" },
  { id: "transport", kind: "expense" },
  { id: "health", kind: "expense" },
  { id: "insurance", kind: "expense" },
  { id: "education", kind: "expense" },
  { id: "kids", kind: "expense" },
  { id: "clothing", kind: "expense" },
  { id: "restaurants", kind: "expense" },
  { id: "entertainment", kind: "expense" },
  { id: "travel", kind: "expense" },
  { id: "subscriptions", kind: "expense" },
  { id: "giftsGiven", kind: "expense" },
  { id: "otherExpense", kind: "expense" },
  { id: "salary", kind: "income" },
  { id: "bonus", kind: "income" },
  { id: "freelance", kind: "income" },
  { id: "investments", kind: "income" },
  { id: "rentalIncome", kind: "income" },
  { id: "benefits", kind: "income" },
  { id: "giftsReceived", kind: "income" },
  { id: "refunds", kind: "income" },
  { id: "otherIncome", kind: "income" },
];

type AllCategoriesParams = {
  /** Categories the admin created. */
  custom: { id: string; kind: CategoryKind; names: CategoryNames }[];
  /** Ids of hidden categories. */
  hidden: string[];
};

/** Built-in and custom categories, each with its hidden flag. */
export function allCategories({
  custom,
  hidden,
}: AllCategoriesParams): Category[] {
  return [
    ...BUILT_IN_CATEGORIES.map((c) => ({ ...c, names: null })),
    ...custom.map(({ id, kind, names }) => ({ id, kind, names })),
  ].map((c) => ({ ...c, hidden: hidden.includes(c.id) }));
}

/** All of a workspace's categories, hidden ones too, to name the categories of old entries. */
export async function workspaceCategories(
  db: Db,
  workspaceId: string,
): Promise<Category[]> {
  const [[workspace], custom] = await Promise.all([
    db
      .select({ hidden: workspaces.hiddenCategories })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId)),
    db
      .select({
        id: expenseCategories.id,
        kind: expenseCategories.kind,
        en: expenseCategories.nameEn,
        ru: expenseCategories.nameRu,
      })
      .from(expenseCategories)
      .where(eq(expenseCategories.workspaceId, workspaceId))
      .orderBy(expenseCategories.createdAt, expenseCategories.id),
  ]);
  return allCategories({
    custom: custom.map(({ id, kind, en, ru }) => ({
      id,
      kind,
      names: { en, ru },
    })),
    hidden: workspace!.hidden,
  });
}

/**
 * Throws 400 `errors.category` unless the category exists, is not hidden and,
 * when `kind` is given, is of that kind. When editing, the record's own
 * category stays allowed even if the admin has hidden it since. Answers with
 * the category.
 */
export async function assertUsableCategory(
  db: Db,
  workspaceId: string,
  categoryId: string,
  existingCategoryId?: string | null,
  kind?: CategoryKind,
): Promise<Category> {
  const categories = await workspaceCategories(db, workspaceId);
  const found = categories.find(
    (c) =>
      c.id === categoryId &&
      (!c.hidden || c.id === existingCategoryId) &&
      (kind === undefined || c.kind === kind),
  );
  if (!found) throw new ApiError(400, "errors.category");
  return found;
}
