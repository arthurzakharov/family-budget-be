import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type { Category, ErrorResponse } from "@/types/responses";
import { setupWorkspace } from "@tests/helpers/api";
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
    });
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)).toEqual({
      id: expect.any(String),
      kind: "income",
      names: { en: "Pocket money", ru: null },
      hidden: false,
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
});
