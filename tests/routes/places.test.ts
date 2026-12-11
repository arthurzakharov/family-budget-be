import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  Account,
  ErrorResponse,
  Transaction,
  Place,
} from "@/types/responses";
import { setupWorkspace, sides } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

const entry = (ws: { cash: Account }, groupId: string, over: object = {}) => ({
  groupId,
  categoryId: "groceries",
  date: "2026-01-01",
  amountCents: 1234,
  ...sides("expense", ws.cash.id),
  ...over,
});

describe("places on entries", () => {
  test("naming a place makes it once, in any case, and teaches it the category", async () => {
    const ws = await setupWorkspace(db);

    const first = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, { place: " Rewe " }),
      201,
    );
    const second = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, {
        place: "REWE",
        categoryId: "kids",
        allowDuplicate: true,
      }),
      201,
    );
    await ws.contributor.json(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, {
        place: "rewe",
        categoryId: "refunds",
        ...sides("income", ws.cash.id),
      }),
      201,
    );
    const none = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id),
      201,
    );

    const places = await ws.viewer.json<Place[]>("GET", "/expenses/places");
    expect(places).toEqual([
      {
        id: first.placeId!,
        name: "Rewe",
        // The first entry of each kind sets it; later ones do not change it.
        expenseCategoryId: "groceries",
        incomeCategoryId: "refunds",
        entryCount: 3,
        expenseCount: 2,
        incomeCount: 1,
        uncategorizedCount: 0,
      },
    ]);
    expect(second.placeId).toBe(first.placeId);
    expect(none.placeId).toBeNull();
  });

  test("editing an entry changes or removes its place", async () => {
    const ws = await setupWorkspace(db);
    const created = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, { place: "Lidl" }),
      201,
    );

    const moved = await ws.contributor.json<Transaction>(
      "PUT",
      `/transactions/${created.id}`,
      entry(ws, ws.g1.id, { place: "Aldi" }),
    );
    const cleared = await ws.contributor.json<Transaction>(
      "PUT",
      `/transactions/${created.id}`,
      entry(ws, ws.g1.id),
    );

    expect(moved.placeId).not.toBe(created.placeId);
    expect(cleared.placeId).toBeNull();
    expect(
      (await ws.admin.json<Place[]>("GET", "/expenses/places")).map((p) => [
        p.name,
        p.entryCount,
      ]),
    ).toEqual([
      ["Aldi", 0],
      ["Lidl", 0],
    ]);
  });

  test("an invalid entry makes no place", async () => {
    const ws = await setupWorkspace(db);
    const tooLong = await ws.contributor.request(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, { place: "x".repeat(101) }),
    );
    const badCategory = await ws.contributor.request(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, { place: "Rewe", categoryId: "nope" }),
    );

    expect(await codeOf(tooLong)).toBe("errors.place");
    expect(await codeOf(badCategory)).toBe("errors.category");
    expect(await ws.admin.json("GET", "/expenses/places")).toEqual([]);
  });
});

describe("managing places", () => {
  test("the admin creates places with categories; names are unique", async () => {
    const ws = await setupWorkspace(db);

    const created = await ws.admin.json<Place[]>(
      "POST",
      "/expenses/places",
      { name: " dm ", expenseCategoryId: "health" },
      201,
    );

    expect(created).toEqual([
      {
        id: expect.any(String),
        name: "dm",
        expenseCategoryId: "health",
        incomeCategoryId: null,
        entryCount: 0,
        expenseCount: 0,
        incomeCount: 0,
        uncategorizedCount: 0,
      },
    ]);
    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/places", { name: "DM" }),
      ),
    ).toBe("errors.placeNameTaken");
    expect(
      (
        await ws.contributor.request("POST", "/expenses/places", {
          name: "X",
        })
      ).status,
    ).toBe(403);
  });

  test("suggested categories must exist, fit their kind and be visible", async () => {
    const ws = await setupWorkspace(db);
    await ws.admin.json("PUT", "/expenses/categories/travel", { hidden: true });
    const [place] = await ws.admin.json<Place[]>(
      "POST",
      "/expenses/places",
      { name: "Lufthansa" },
      201,
    );

    const cases: object[] = [
      { expenseCategoryId: "salary" },
      { incomeCategoryId: "groceries" },
      { expenseCategoryId: "nope" },
      { expenseCategoryId: "travel" },
    ];
    for (const over of cases) {
      const res = await ws.admin.request(
        "PUT",
        `/expenses/places/${place!.id}`,
        { name: "Lufthansa", ...over },
      );
      expect(await codeOf(res)).toBe("errors.category");
    }
  });

  test("the admin renames, re-categorizes and deletes places", async () => {
    const ws = await setupWorkspace(db);
    const created = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, { place: "Rewe" }),
      201,
    );

    const renamed = await ws.admin.json<Place[]>(
      "PUT",
      `/expenses/places/${created.placeId}`,
      { name: "REWE City", expenseCategoryId: "restaurants" },
    );
    const deleted = await ws.admin.json<Place[]>(
      "DELETE",
      `/expenses/places/${created.placeId}`,
    );

    expect(renamed).toEqual([
      {
        id: created.placeId!,
        name: "REWE City",
        expenseCategoryId: "restaurants",
        incomeCategoryId: null,
        entryCount: 1,
        expenseCount: 1,
        incomeCount: 0,
        uncategorizedCount: 0,
      },
    ]);
    expect(deleted).toEqual([]);
    const [kept] = await ws.contributor.json<Transaction[]>(
      "GET",
      "/transactions",
    );
    expect(kept).toMatchObject({ id: created.id, placeId: null });
  });

  test("renaming to another place's name merges the two", async () => {
    const ws = await setupWorkspace(db);
    const typo = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, {
        place: "Reew",
        categoryId: "refunds",
        ...sides("income", ws.cash.id),
      }),
      201,
    );
    const right = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, { place: "Rewe" }),
      201,
    );

    const merged = await ws.admin.json<Place[]>(
      "PUT",
      `/expenses/places/${typo.placeId}`,
      { name: "rewe", expenseCategoryId: "kids", incomeCategoryId: "refunds" },
    );

    expect(merged).toEqual([
      {
        id: right.placeId!,
        name: "Rewe",
        expenseCategoryId: "groceries",
        incomeCategoryId: "refunds",
        entryCount: 2,
        expenseCount: 1,
        incomeCount: 1,
        uncategorizedCount: 0,
      },
    ]);
  });

  test("places of other workspaces and bad ids are not found", async () => {
    const ws = await setupWorkspace(db);
    const other = await setupWorkspace(db);
    const [theirs] = await other.admin.json<Place[]>(
      "POST",
      "/expenses/places",
      { name: "Theirs" },
      201,
    );

    for (const id of [theirs!.id, "not-a-uuid"]) {
      const res = await ws.admin.request("DELETE", `/expenses/places/${id}`);
      expect(res.status).toBe(404);
      expect(await codeOf(res)).toBe("errors.placeNotFound");
    }
  });
});
