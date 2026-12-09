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
      { name: " Pocket money ", kind: "income" },
      201,
    );

    expect(before[0]).toEqual({
      id: "groceries",
      kind: "expense",
      name: null,
      hidden: false,
    });
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)).toEqual({
      id: expect.any(String),
      kind: "income",
      name: "Pocket money",
      hidden: false,
    });
  });

  test("names are unique per kind; only the admin creates", async () => {
    const ws = await setupWorkspace(db);
    await ws.admin.json(
      "POST",
      "/expenses/categories",
      { name: "Pets", kind: "expense" },
      201,
    );

    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/categories", {
          name: "pets",
          kind: "expense",
        }),
      ),
    ).toBe("errors.categoryNameTaken");
    await ws.admin.json(
      "POST",
      "/expenses/categories",
      { name: "pets", kind: "income" },
      201,
    );
    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/categories", {
          name: "X",
          kind: "other",
        }),
      ),
    ).toBe("errors.categoryKind");
    expect(
      (
        await ws.contributor.request("POST", "/expenses/categories", {
          name: "X",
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
});
