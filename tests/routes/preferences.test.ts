import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type { ErrorResponse, PageLayouts } from "@/types/responses";
import { setupWorkspace } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

const PATH = "/preferences/page-layouts";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

describe("page layouts", () => {
  test("none at first, so every page has the defaults", async () => {
    const ws = await setupWorkspace(db);
    expect(await ws.admin.json<PageLayouts>("GET", PATH)).toEqual({});
    expect(await ws.contributor.json<PageLayouts>("GET", PATH)).toEqual({});
  });

  test("each user keeps their own, without repeated sections", async () => {
    const ws = await setupWorkspace(db);
    const saved = await ws.contributor.json<PageLayouts>("PUT", PATH, {
      deposit: {
        order: ["rates", "stats", "rates"],
        multiple: true,
        firstOpen: false,
        hidden: ["payouts", "payouts"],
      },
    });
    const expected: PageLayouts = {
      deposit: {
        order: ["rates", "stats"],
        multiple: true,
        firstOpen: false,
        hidden: ["payouts"],
      },
    };
    expect(saved).toEqual(expected);
    expect(await ws.contributor.json<PageLayouts>("GET", PATH)).toEqual(
      expected,
    );
    // Someone else's stay untouched.
    expect(await ws.admin.json<PageLayouts>("GET", PATH)).toEqual({});
  });

  test("saving replaces them all: a page left out goes back to the defaults", async () => {
    const ws = await setupWorkspace(db);
    const crypto = { order: ["stats"], multiple: false, firstOpen: true };
    await ws.admin.json<PageLayouts>("PUT", PATH, {
      crypto,
      etf: { order: [], multiple: true, firstOpen: true },
      budget: { order: ["setAside"], multiple: true, firstOpen: false },
    });
    expect(await ws.admin.json<PageLayouts>("PUT", PATH, { crypto })).toEqual({
      crypto,
    });
    expect(await ws.admin.json<PageLayouts>("GET", PATH)).toEqual({ crypto });
  });

  test("the pages' own order and the hidden ones, without repeats", async () => {
    const ws = await setupWorkspace(db);
    const saved = await ws.admin.json<PageLayouts>("PUT", PATH, {
      pages: { order: ["budget", "crypto", "budget"], hidden: ["etf", "etf"] },
    });
    const expected: PageLayouts = {
      pages: { order: ["budget", "crypto"], hidden: ["etf"] },
    };
    expect(saved).toEqual(expected);
    expect(await ws.admin.json<PageLayouts>("GET", PATH)).toEqual(expected);
  });

  test("viewers keep their own too", async () => {
    const ws = await setupWorkspace(db);
    const layouts: PageLayouts = {
      pages: { order: ["budget"], hidden: ["etf"] },
    };
    expect(await ws.viewer.json<PageLayouts>("PUT", PATH, layouts)).toEqual(
      layouts,
    );
    expect(await ws.viewer.json<PageLayouts>("GET", PATH)).toEqual(layouts);
  });

  test("only known pages, in the expected shape", async () => {
    const ws = await setupWorkspace(db);
    for (const body of [
      { home: { order: [], multiple: false, firstOpen: true } },
      { etf: { order: ["stats"], multiple: "yes", firstOpen: true } },
      { etf: { order: ["x".repeat(51)], multiple: false, firstOpen: true } },
      { etf: { multiple: false, firstOpen: true } },
      { pages: { order: ["home"], hidden: [] } },
      { pages: { order: [] } },
      { etf: { order: [], multiple: false, firstOpen: true, hidden: "x" } },
    ]) {
      const wrong = await ws.admin.request("PUT", PATH, body);
      expect(wrong.status).toBe(400);
      expect(((await wrong.json()) as ErrorResponse).code).toBe(
        "errors.pageLayouts",
      );
    }
  });
});
