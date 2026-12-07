import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { expenseEntries, places } from "@/db/schema";
import { ApiError } from "@/errors";
import { recordId } from "@/lib/access";
import { assertUsableCategory } from "@/lib/categories";
import { fillUncategorized, findPlaceByName, listPlaces } from "@/lib/places";
import * as Schemas from "@/lib/schemas";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { CategoryKind, Place } from "@/types/responses";

/** A suggested category; `null` (or left out) for none. */
const suggested = z
  .string({ error: "errors.category" })
  .nullish()
  .transform((value) => value ?? null);

const placeSchema = z.object({
  name: Schemas.name,
  expenseCategoryId: suggested,
  incomeCategoryId: suggested,
});

type PlaceBody = z.infer<typeof placeSchema>;

const NOT_FOUND = "errors.placeNotFound";

/**
 * Places where money was spent or came from. Everyone reads them (the entry
 * form suggests them); entries make new ones by naming them. Only the admin
 * creates, renames, deletes them and sets the categories they suggest.
 * Renaming a place to another place's name merges the two: its entries move
 * to the other place. Deleting a place leaves its entries without one. Giving
 * a place a category fills in its entries that have none. Every change
 * answers with all places.
 */
export function createPlaceRoutes(db: Db) {
  /**
   * Throws 400 `errors.category` unless each suggested category is one of the
   * workspace's, of its kind and not hidden (one the place already suggests
   * stays allowed).
   */
  async function assertCategories(
    workspaceId: string,
    body: PlaceBody,
    existing?: Pick<Place, "expenseCategoryId" | "incomeCategoryId">,
  ): Promise<void> {
    const pairs: [string | null, string | null | undefined, CategoryKind][] = [
      [body.expenseCategoryId, existing?.expenseCategoryId, "expense"],
      [body.incomeCategoryId, existing?.incomeCategoryId, "income"],
    ];
    for (const [id, current, kind] of pairs) {
      if (id !== null) {
        await assertUsableCategory(db, workspaceId, id, current, kind);
      }
    }
  }

  async function findPlace(workspaceId: string, id: string) {
    const [found] = await db
      .select({
        id: places.id,
        workspaceId: places.workspaceId,
        expenseCategoryId: places.expenseCategoryId,
        incomeCategoryId: places.incomeCategoryId,
      })
      .from(places)
      .where(eq(places.id, recordId(id, NOT_FOUND)));
    if (found?.workspaceId !== workspaceId) throw new ApiError(404, NOT_FOUND);
    return found;
  }

  const admin = requireUser(db, { admin: true });
  const reader = requireUser(db);

  return new Hono<AppEnv>()
    .get("/expenses/places", reader, async (c) =>
      c.json<Place[]>(await listPlaces(db, c.var.user.workspaceId)),
    )
    .post(
      "/expenses/places",
      admin,
      validate("json", placeSchema),
      async (c) => {
        const body = c.req.valid("json");
        const { workspaceId } = c.var.user;
        if (await findPlaceByName(db, workspaceId, body.name)) {
          throw new ApiError(400, "errors.placeNameTaken");
        }
        await assertCategories(workspaceId, body);
        await db.insert(places).values({ ...body, workspaceId });
        return c.json<Place[]>(await listPlaces(db, workspaceId), 201);
      },
    )
    .put(
      "/expenses/places/:id",
      admin,
      validate("json", placeSchema),
      async (c) => {
        const body = c.req.valid("json");
        const { workspaceId } = c.var.user;
        const found = await findPlace(workspaceId, c.req.param("id"));
        await assertCategories(workspaceId, body, found);
        const other = await findPlaceByName(db, workspaceId, body.name);
        if (other && other.id !== found.id) {
          // Merging: the other place keeps its name and the categories it
          // suggests, taking this one's where it has none.
          const [target] = await db
            .select({
              expenseCategoryId: places.expenseCategoryId,
              incomeCategoryId: places.incomeCategoryId,
            })
            .from(places)
            .where(eq(places.id, other.id));
          await db.transaction(async (tx) => {
            await tx
              .update(expenseEntries)
              .set({ placeId: other.id })
              .where(eq(expenseEntries.placeId, found.id));
            await tx
              .update(places)
              .set({
                expenseCategoryId:
                  target!.expenseCategoryId ?? body.expenseCategoryId,
                incomeCategoryId:
                  target!.incomeCategoryId ?? body.incomeCategoryId,
              })
              .where(eq(places.id, other.id));
            await tx.delete(places).where(eq(places.id, found.id));
          });
          await fillUncategorized(db, [other.id]);
        } else {
          await db.update(places).set(body).where(eq(places.id, found.id));
          await fillUncategorized(db, [found.id]);
        }
        return c.json<Place[]>(await listPlaces(db, workspaceId));
      },
    )
    .delete("/expenses/places/:id", admin, async (c) => {
      const { workspaceId } = c.var.user;
      const found = await findPlace(workspaceId, c.req.param("id"));
      // Its entries keep everything else and lose the place (on delete set null).
      await db.delete(places).where(eq(places.id, found.id));
      return c.json<Place[]>(await listPlaces(db, workspaceId));
    });
}
