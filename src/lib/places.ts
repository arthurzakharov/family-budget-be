import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { transactions, places } from "@/db/schema";
import type { Category, Place } from "@/types/responses";

/** Matches the workspace's place named `name`, in any case. */
const named = (workspaceId: string, name: string) =>
  and(
    eq(places.workspaceId, workspaceId),
    sql`lower(${places.name}) = lower(${name})`,
  );

/** The workspace's places by name, each with how many transactions name it, in all and by kind. */
export async function listPlaces(
  db: Db,
  workspaceId: string,
): Promise<Place[]> {
  return db
    .select({
      id: places.id,
      name: places.name,
      expenseCategoryId: places.expenseCategoryId,
      incomeCategoryId: places.incomeCategoryId,
      entryCount: count(transactions.id),
      expenseCount:
        sql<number>`count(${transactions.id}) filter (where ${transactions.kind} = 'expense')`.mapWith(
          Number,
        ),
      incomeCount:
        sql<number>`count(${transactions.id}) filter (where ${transactions.kind} = 'income')`.mapWith(
          Number,
        ),
      uncategorizedCount:
        sql<number>`count(${transactions.id}) filter (where ${transactions.categoryId} is null)`.mapWith(
          Number,
        ),
    })
    .from(places)
    .leftJoin(transactions, eq(transactions.placeId, places.id))
    .where(eq(places.workspaceId, workspaceId))
    .groupBy(places.id)
    .orderBy(sql`lower(${places.name})`, places.id);
}

/** The workspace's place named `name` (in any case), or `undefined`. */
export async function findPlaceByName(
  db: Db,
  workspaceId: string,
  name: string,
): Promise<{ id: string } | undefined> {
  const [found] = await db
    .select({ id: places.id })
    .from(places)
    .where(named(workspaceId, name));
  return found;
}

/**
 * The id of the workspace's place named `name` (in any case), made when there
 * is none yet; `null` for an empty name.
 */
export async function placeIdFor(
  db: Db,
  workspaceId: string,
  name: string,
): Promise<string | null> {
  if (name === "") return null;
  // Two entries naming a new place at once: the second insert does nothing.
  await db.insert(places).values({ workspaceId, name }).onConflictDoNothing();
  return (await findPlaceByName(db, workspaceId, name))!.id;
}

/**
 * Gives the entries at these places that have no category yet the category
 * their place suggests for their kind (if it suggests one).
 */
export async function fillUncategorized(
  db: Db,
  placeIds: string[],
): Promise<void> {
  if (placeIds.length === 0) return;
  for (const [kind, column] of [
    ["expense", places.expenseCategoryId],
    ["income", places.incomeCategoryId],
  ] as const) {
    await db
      .update(transactions)
      .set({
        categoryId: sql`(select ${column} from ${places} where ${places.id} = ${transactions.placeId})`,
      })
      .where(
        and(
          inArray(transactions.placeId, placeIds),
          eq(transactions.kind, kind),
          isNull(transactions.categoryId),
        ),
      );
  }
}

/**
 * Lets the place suggest `category` for entries of its kind, unless it
 * already suggests one: the first entry at a new place teaches it its
 * category, and its other entries without one take it too.
 */
export async function rememberCategory(
  db: Db,
  placeId: string,
  category: Pick<Category, "id" | "kind">,
): Promise<void> {
  const [key, column] =
    category.kind === "expense"
      ? (["expenseCategoryId", places.expenseCategoryId] as const)
      : (["incomeCategoryId", places.incomeCategoryId] as const);
  await db
    .update(places)
    .set({ [key]: category.id })
    .where(and(eq(places.id, placeId), isNull(column)));
  await fillUncategorized(db, [placeId]);
}
