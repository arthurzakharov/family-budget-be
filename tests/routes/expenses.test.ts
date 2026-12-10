import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type { Category, ErrorResponse, Place } from "@/types/responses";
import { setupWorkspace, sides } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

describe("expense categories", () => {
  test("built-in categories come first, then the admin's own", async () => {
    const ws = await setupWorkspace(db);

    const before = await ws.viewer.json<Category[]>(
      "GET",
      "/expenses/categories",
    );
    const after = await ws.admin.json<Category[]>(
      "POST",
      "/expenses/categories",
      { names: { en: " Pocket money ", ru: "" }, kind: "income" },
      201,
    );

    expect(before[0]).toEqual({
      id: "groceries",
      kind: "expense",
      names: null,
      hidden: false,
      count: 0,
      plannedCount: 0,
    });
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)).toEqual({
      id: expect.any(String),
      kind: "income",
      names: { en: "Pocket money", ru: null },
      hidden: false,
      count: 0,
      plannedCount: 0,
    });
  });

  test("names are unique per kind; only the admin creates", async () => {
    const ws = await setupWorkspace(db);
    await ws.admin.json(
      "POST",
      "/expenses/categories",
      { names: { en: "Pets", ru: "Питомцы" }, kind: "expense" },
      201,
    );

    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/categories", {
          names: { ru: "питомцы" },
          kind: "expense",
        }),
      ),
    ).toBe("errors.categoryNameTaken");
    await ws.admin.json(
      "POST",
      "/expenses/categories",
      { names: { en: "pets" }, kind: "income" },
      201,
    );
    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/categories", {
          names: { en: "X" },
          kind: "other",
        }),
      ),
    ).toBe("errors.categoryKind");
    // Some language's name is needed.
    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/categories", {
          names: { en: " ", ru: null },
          kind: "expense",
        }),
      ),
    ).toBe("errors.name");
    expect(
      (
        await ws.contributor.request("POST", "/expenses/categories", {
          names: { en: "X" },
          kind: "expense",
        })
      ).status,
    ).toBe(403);
  });

  test("the admin hides and shows categories", async () => {
    const ws = await setupWorkspace(db);

    const hidden = await ws.admin.json<Category[]>(
      "PUT",
      "/expenses/categories/travel",
      { hidden: true },
    );
    await ws.admin.json("PUT", "/expenses/categories/kids", { hidden: true });
    const shown = await ws.admin.json<Category[]>(
      "PUT",
      "/expenses/categories/travel",
      { hidden: false },
    );

    expect(hidden.find((c) => c.id === "travel")!.hidden).toBe(true);
    expect(shown.filter((c) => c.hidden).map((c) => c.id)).toEqual(["kids"]);
    const missing = await ws.admin.request("PUT", "/expenses/categories/nope", {
      hidden: true,
    });
    expect(missing.status).toBe(404);
    expect(await codeOf(missing)).toBe("errors.categoryNotFound");
    expect(
      await codeOf(
        await ws.admin.request("PUT", "/expenses/categories/kids", {
          hidden: "yes",
        }),
      ),
    ).toBe("errors.hidden");
  });

  test("the admin translates a custom category; built-in ones are translated already", async () => {
    const ws = await setupWorkspace(db);
    const made = await ws.admin.json<Category[]>(
      "POST",
      "/expenses/categories",
      { names: { ru: "Связь" }, kind: "expense" },
      201,
    );
    const id = made.at(-1)!.id;
    await ws.admin.json(
      "POST",
      "/expenses/categories",
      { names: { en: "School" }, kind: "expense" },
      201,
    );

    const renamed = await ws.admin.json<Category[]>(
      "PUT",
      `/expenses/categories/${id}`,
      { names: { en: " Phone & internet ", ru: "Связь" }, hidden: true },
    );
    expect(renamed.find((c) => c.id === id)).toEqual({
      id,
      kind: "expense",
      names: { en: "Phone & internet", ru: "Связь" },
      hidden: true,
      count: 0,
      plannedCount: 0,
    });
    // Hiding alone keeps the names.
    const shown = await ws.admin.json<Category[]>(
      "PUT",
      `/expenses/categories/${id}`,
      { hidden: false },
    );
    expect(shown.find((c) => c.id === id)!.names!.en).toBe("Phone & internet");

    const rename = (target: string, names: object) =>
      ws.admin.request("PUT", `/expenses/categories/${target}`, { names });
    expect(await codeOf(await rename(id, { en: "school" }))).toBe(
      "errors.categoryNameTaken",
    );
    expect(await codeOf(await rename("kids", { en: "Children" }))).toBe(
      "errors.categoryBuiltIn",
    );
    expect(
      (
        await ws.contributor.request("PUT", `/expenses/categories/${id}`, {
          names: { en: "X" },
        })
      ).status,
    ).toBe(403);
  });

  test("each counts its records; the admin deletes those no record has", async () => {
    const ws = await setupWorkspace(db);
    const expense = (groupId: string, categoryId: string, over = {}) => ({
      groupId,
      categoryId,
      date: "2026-01-05",
      amountCents: 1000,
      allowDuplicate: true,
      ...sides("expense", ws.cash.id),
      ...over,
    });
    const made = await ws.admin.json<Category[]>(
      "POST",
      "/expenses/categories",
      { names: { en: "Pets" }, kind: "expense" },
      201,
    );
    const pets = made.at(-1)!.id;
    await ws.contributor.json(
      "POST",
      "/transactions",
      expense(ws.g1.id, "kids"),
      201,
    );
    await ws.other.json(
      "POST",
      "/transactions",
      expense(ws.g2.id, "kids"),
      201,
    );
    await ws.contributor.json(
      "POST",
      "/transactions",
      expense(ws.g1.id, "health", { place: "Pharmacy", plannedInterval: 1 }),
      201,
    );
    const count = (list: Category[], id: string) => {
      const c = list.find((cat) => cat.id === id)!;
      return [c.count, c.plannedCount];
    };
    // Each sees the records of their groups; the admin all of them.
    const byAdmin = await ws.admin.json<Category[]>(
      "GET",
      "/expenses/categories",
    );
    expect(count(byAdmin, "kids")).toEqual([2, 0]);
    expect(count(byAdmin, "health")).toEqual([1, 1]);
    expect(count(byAdmin, pets)).toEqual([0, 0]);
    const byViewer = await ws.viewer.json<Category[]>(
      "GET",
      "/expenses/categories",
    );
    expect(count(byViewer, "kids")).toEqual([1, 0]);

    const remove = (id: string) =>
      ws.admin.request("DELETE", `/expenses/categories/${id}`);
    // Used by a record (even one the deleting admin's groups lack) or a planned payment.
    expect(await codeOf(await remove("kids"))).toBe("errors.categoryInUse");
    expect(await codeOf(await remove("health"))).toBe("errors.categoryInUse");

    // A built-in one goes from the lists, hidden or not; places stop suggesting it.
    await ws.admin.json(
      "POST",
      "/expenses/places",
      { name: "Airline", expenseCategoryId: "travel" },
      201,
    );
    await ws.admin.json("PUT", "/expenses/categories/travel", { hidden: true });
    const afterTravel = await ws.admin.json<Category[]>(
      "DELETE",
      "/expenses/categories/travel",
    );
    expect(afterTravel.some((c) => c.id === "travel")).toBe(false);
    const [airline] = await ws.admin.json<Place[]>("GET", "/expenses/places");
    expect(airline!.expenseCategoryId).toBeNull();
    // It can no longer be picked.
    expect(
      await codeOf(
        await ws.contributor.request(
          "POST",
          "/transactions",
          expense(ws.g1.id, "travel"),
        ),
      ),
    ).toBe("errors.category");

    // A custom one is deleted outright.
    const afterPets = await ws.admin.json<Category[]>(
      "DELETE",
      `/expenses/categories/${pets}`,
    );
    expect(afterPets.some((c) => c.id === pets)).toBe(false);
    expect(afterPets).toHaveLength(byAdmin.length - 2);

    expect((await remove("travel")).status).toBe(404);
    expect(
      (await ws.contributor.request("DELETE", "/expenses/categories/bonus"))
        .status,
    ).toBe(403);
  });
});
