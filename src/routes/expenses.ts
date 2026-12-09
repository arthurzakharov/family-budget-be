import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { expenseCategories, expenseEntries, workspaces } from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, chosenUserId, recordId } from "@/lib/access";
import { recordCurrency } from "@/lib/currencies";
import { assertUsableCategory, workspaceCategories } from "@/lib/categories";
import { momentOf } from "@/lib/dates";
import { findLikeEntries } from "@/lib/lookalikes";
import { placeIdFor, rememberCategory } from "@/lib/places";
import { makeDueEntries } from "@/lib/planned-payments";
import { visibleRecord, visibleTo } from "@/lib/records";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { Category, CurrencyCode, ExpenseEntry } from "@/types/responses";

const createCategorySchema = z.object({
  name: Schemas.name,
  kind: z.enum(["expense", "income"], { error: "errors.categoryKind" }),
});

const updateCategorySchema = z.object({
  hidden: z.boolean({ error: "errors.hidden" }),
});

const entrySchema = z.object({
  groupId: Schemas.groupId,
  categoryId: z.string({ error: "errors.category" }),
  date: Schemas.date(),
  /**
   * The exact time of `date`, `HH:MM`; `null` or left out when not known.
   * It becomes both when the payment started and when it was completed.
   */
  time: Schemas.time.nullish(),
  amountCents: Schemas.amountCents,
  source: Schemas.moneySource,
  accountId: Schemas.accountId,
  currency: Schemas.currency,
  note: Schemas.note,
  /** The place's name; a new name makes a new place. */
  place: Schemas.placeName,
  userId: Schemas.recordUserId,
  /**
   * Adds the entry even if one with its day, kind, place and amount is there
   * already (see POST). Ignored when editing.
   */
  allowDuplicate: z.boolean({ error: "errors.allowDuplicate" }).optional(),
});

const confirmSchema = z.object({ amountCents: Schemas.amountCents });

const columns = {
  id: expenseEntries.id,
  userId: expenseEntries.userId,
  groupId: expenseEntries.groupId,
  date: expenseEntries.date,
  kind: expenseEntries.kind,
  categoryId: expenseEntries.categoryId,
  amountCents: expenseEntries.amountCents,
  currency: expenseEntries.currency,
  source: expenseEntries.source,
  accountId: expenseEntries.accountId,
  note: expenseEntries.note,
  placeId: expenseEntries.placeId,
  plannedPaymentId: expenseEntries.plannedPaymentId,
  needsConfirmation: expenseEntries.needsConfirmation,
  startedAt: expenseEntries.startedAt,
  completedAt: expenseEntries.completedAt,
  hasTime: expenseEntries.hasTime,
  pending: expenseEntries.pending,
};

/**
 * The moments an entry given by hand gets: one moment, `date` at `time`
 * (noon without one), for both when it started and when it was completed.
 */
function handMoments(date: string, time: string | null) {
  const moment = momentOf(date, time);
  return { startedAt: moment, completedAt: moment, hasTime: time !== null };
}

const NOT_FOUND = "errors.recordNotFound";

type ExpenseRoutesParams = {
  db: Db;
  /** Today as `YYYY-MM-DD`: planned payments due by then become entries. */
  today: () => string;
};

/**
 * Expenses and income (the cash flow). Everyone reads the categories, only
 * the admin creates, hides and shows them. Reading entries is for everyone,
 * changes need a non-viewer; both only within the user's groups. Adding an
 * entry that looks like one already there (same day, kind, place, amount)
 * answers 409 `errors.duplicateEntry` unless `allowDuplicate` says it is a
 * separate payment. Planned
 * payments that have come due become entries before entries are read.
 */
export function createExpenseRoutes({ db, today }: ExpenseRoutesParams) {
  const categoriesOf = (workspaceId: string) =>
    workspaceCategories(db, workspaceId);

  /**
   * Throws unless the category is visible and the group usable. When editing,
   * the entry's own category stays allowed even if the admin has hidden it
   * since. Answers with the entry's currency and category.
   */
  async function assertValid(
    user: CurrentUser,
    body: {
      categoryId: string;
      groupId: string;
      source: string;
      accountId: string;
      currency?: CurrencyCode | undefined;
    },
    existing?: { categoryId: string | null },
  ): Promise<{ currency: CurrencyCode; category: Category }> {
    const category = await assertUsableCategory(
      db,
      user.workspaceId,
      body.categoryId,
      existing?.categoryId,
    );
    await assertUsableGroup(db, user, body.groupId);
    const currency = await recordCurrency(db, {
      workspaceId: user.workspaceId,
      sides: [
        { source: body.source, accountId: body.accountId, purpose: "current" },
      ],
      requested: body.currency,
    });
    return { currency, category };
  }

  /**
   * The id of the place named `name`, made when new; `null` for none. A place
   * without a category of the entry's kind takes the entry's.
   */
  async function resolvePlace(
    user: CurrentUser,
    name: string,
    category: Category,
  ): Promise<string | null> {
    const placeId = await placeIdFor(db, user.workspaceId, name);
    if (placeId) await rememberCategory(db, placeId, category);
    return placeId;
  }

  async function findEntry(user: CurrentUser, id: string) {
    const [found] = await db
      .select(columns)
      .from(expenseEntries)
      .where(visibleRecord(expenseEntries, user, recordId(id, NOT_FOUND)));
    if (!found) throw new ApiError(404, NOT_FOUND);
    return found;
  }

  const admin = requireUser(db, { admin: true });
  const reader = requireUser(db);
  const editor = requireUser(db, { edit: true });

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
      .get("/expenses/entries", reader, async (c) => {
        await makeDueEntries(db, c.var.user.workspaceId, today());
        return c.json<ExpenseEntry[]>(
          await db
            .select(columns)
            .from(expenseEntries)
            .where(visibleTo(expenseEntries, c.var.user))
            .orderBy(expenseEntries.date, expenseEntries.createdAt),
        );
      })
      .post(
        "/expenses/entries",
        editor,
        validate("json", entrySchema),
        async (c) => {
          const { userId, place, allowDuplicate, time, ...body } =
            c.req.valid("json");
          const user = c.var.user;
          const { currency, category } = await assertValid(user, body);
          if (!allowDuplicate) {
            const [matches] = await findLikeEntries(db, user, [
              {
                date: body.date,
                kind: category.kind,
                amountCents: body.amountCents,
                currency,
                place,
              },
            ]);
            if (matches!.length > 0) {
              throw new ApiError(409, "errors.duplicateEntry");
            }
          }
          const owner =
            (await chosenUserId(db, user, userId, body.groupId)) ?? user.id;
          const placeId = await resolvePlace(user, place, category);
          const [created] = await db
            .insert(expenseEntries)
            .values({
              ...body,
              ...handMoments(body.date, time ?? null),
              currency,
              kind: category.kind,
              placeId,
              workspaceId: user.workspaceId,
              userId: owner,
            })
            .returning(columns);
          return c.json<ExpenseEntry>(created!, 201);
        },
      )
      .put(
        "/expenses/entries/:id",
        editor,
        validate("json", entrySchema),
        async (c) => {
          const {
            userId,
            place,
            allowDuplicate: _,
            time,
            ...body
          } = c.req.valid("json");
          const user = c.var.user;
          const existing = await findEntry(user, c.req.param("id"));
          const { currency, category } = await assertValid(
            user,
            body,
            existing,
          );
          // Keeps the user unless the admin picked another one.
          const owner = await chosenUserId(db, user, userId, body.groupId);
          const placeId = await resolvePlace(user, place, category);
          // The form shows an entry's day and (when exact) the time it was
          // completed. Unless those changed, the entry keeps its moments, so
          // an imported entry keeps both of its own.
          const shownTime = existing.hasTime
            ? existing.completedAt.slice(11, 16)
            : null;
          const moved =
            body.date !== existing.date || (time ?? null) !== shownTime;
          // Saving an entry confirms its amount.
          const [updated] = await db
            .update(expenseEntries)
            .set({
              ...body,
              ...(moved && handMoments(body.date, time ?? null)),
              currency,
              kind: category.kind,
              placeId,
              needsConfirmation: false,
              ...(owner && { userId: owner }),
            })
            .where(eq(expenseEntries.id, existing.id))
            .returning(columns);
          return c.json<ExpenseEntry>(updated!);
        },
      )
      // Confirms (or corrects) the amount of an entry a planned payment made.
      .put(
        "/expenses/entries/:id/confirm",
        editor,
        validate("json", confirmSchema),
        async (c) => {
          const existing = await findEntry(c.var.user, c.req.param("id"));
          const [updated] = await db
            .update(expenseEntries)
            .set({
              amountCents: c.req.valid("json").amountCents,
              needsConfirmation: false,
            })
            .where(eq(expenseEntries.id, existing.id))
            .returning(columns);
          return c.json<ExpenseEntry>(updated!);
        },
      )
      .delete("/expenses/entries/:id", editor, async (c) => {
        const existing = await findEntry(c.var.user, c.req.param("id"));
        await db
          .delete(expenseEntries)
          .where(eq(expenseEntries.id, existing.id));
        return c.body(null, 204);
      })
  );
}
