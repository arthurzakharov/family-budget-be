import { and, count, eq, isNotNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import {
  expenseCategories,
  plannedPayments,
  transactions,
  workspaces,
} from "@/db/schema";
import { visibleTo } from "@/lib/records";
import type { CurrentUser } from "@/lib/sessions";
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
  /** Ids of built-in categories the admin deleted; left out. */
  deleted?: string[];
};

/** A category as the workspace has it, before counting its records. */
export type WorkspaceCategory = Omit<Category, "count" | "plannedCount">;

/** Built-in and custom categories, each with its hidden flag. */
export function allCategories({
  custom,
  hidden,
  deleted = [],
}: AllCategoriesParams): WorkspaceCategory[] {
  return [
    ...BUILT_IN_CATEGORIES.filter((c) => !deleted.includes(c.id)).map((c) => ({
      ...c,
      names: null,
    })),
    ...custom.map(({ id, kind, names }) => ({ id, kind, names })),
  ].map((c) => ({ ...c, hidden: hidden.includes(c.id) }));
}

/** All of a workspace's categories, hidden ones too, to name the categories of old entries. */
export async function workspaceCategories(
  db: Db,
  workspaceId: string,
): Promise<WorkspaceCategory[]> {
  const [[workspace], custom] = await Promise.all([
    db
      .select({
        hidden: workspaces.hiddenCategories,
        deleted: workspaces.deletedCategories,
      })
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
    deleted: workspace!.deleted,
  });
}

/** The workspace's categories with how many of the records the user may see have each. */
export async function categoriesFor(
  db: Db,
  user: CurrentUser,
): Promise<Category[]> {
  const [categories, used, planned] = await Promise.all([
    workspaceCategories(db, user.workspaceId),
    db
      .select({ id: transactions.categoryId, n: count() })
      .from(transactions)
      .where(
        and(visibleTo(transactions, user), isNotNull(transactions.categoryId)),
      )
      .groupBy(transactions.categoryId),
    db
      .select({ id: plannedPayments.categoryId, n: count() })
      .from(plannedPayments)
      .where(
        and(
          visibleTo(plannedPayments, user),
          isNotNull(plannedPayments.categoryId),
        ),
      )
      .groupBy(plannedPayments.categoryId),
  ]);
  return categories.map((c) => ({
    ...c,
    count: used.find((u) => u.id === c.id)?.n ?? 0,
    plannedCount: planned.find((u) => u.id === c.id)?.n ?? 0,
  }));
}

/** Whether any of the workspace's transactions or planned payments has the category, whoever may see them. */
export async function categoryInUse(
  db: Db,
  workspaceId: string,
  id: string,
): Promise<boolean> {
  const [used] = await db
    .select({ id: transactions.id })
    .from(transactions)
    .where(
      and(
        eq(transactions.workspaceId, workspaceId),
        eq(transactions.categoryId, id),
      ),
    )
    .limit(1);
  if (used) return true;
  const [planned] = await db
    .select({ id: plannedPayments.id })
    .from(plannedPayments)
    .where(
      and(
        eq(plannedPayments.workspaceId, workspaceId),
        eq(plannedPayments.categoryId, id),
      ),
    )
    .limit(1);
  return planned !== undefined;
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
): Promise<WorkspaceCategory> {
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
