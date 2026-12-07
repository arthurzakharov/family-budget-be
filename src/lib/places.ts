import { and, count, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { expenseEntries, places } from "@/db/schema";
import type { Category, Place } from "@/types/responses";

/** Matches the workspace's place named `name`, in any case. */
const named = (workspaceId: string, name: string) =>
  and(
    eq(places.workspaceId, workspaceId),
    sql`lower(${places.name}) = lower(${name})`,
  );

/** The workspace's places by name, each with how many entries name it. */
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
      entryCount: count(expenseEntries.id),
    })
    .from(places)
    .leftJoin(expenseEntries, eq(expenseEntries.placeId, places.id))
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
 * Lets the place suggest `category` for entries of its kind, unless it
 * already suggests one: the first entry at a new place teaches it its category.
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
}
