import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type { ErrorResponse, WealthSettings } from "@/types/responses";
import { setupWorkspace } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

describe("wealth settings", () => {
  test("every part counts at first, for everyone to read", async () => {
    const ws = await setupWorkspace(db);
    const all: WealthSettings = {
      parts: ["moneyFlow", "deposit", "etf", "crypto"],
    };
    expect(await ws.viewer.json<WealthSettings>("GET", "/wealth")).toEqual(all);
    expect(await ws.admin.json<WealthSettings>("GET", "/wealth")).toEqual(all);
  });

  test("the admin picks the parts, kept in order without repeats", async () => {
    const ws = await setupWorkspace(db);
    const saved = await ws.admin.json<WealthSettings>("PUT", "/wealth", {
      parts: ["crypto", "moneyFlow", "crypto"],
    });
    expect(saved).toEqual({ parts: ["moneyFlow", "crypto"] });
    expect(await ws.contributor.json<WealthSettings>("GET", "/wealth")).toEqual(
      saved,
    );
    // None at all is a choice too.
    expect(
      await ws.admin.json<WealthSettings>("PUT", "/wealth", { parts: [] }),
    ).toEqual({ parts: [] });
  });

  test("only the admin sets them, and only known parts", async () => {
    const ws = await setupWorkspace(db);
    const forbidden = await ws.contributor.request("PUT", "/wealth", {
      parts: ["etf"],
    });
    expect(forbidden.status).toBe(403);
    const wrong = await ws.admin.request("PUT", "/wealth", {
      parts: ["house"],
    });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as ErrorResponse).code).toBe(
      "errors.wealthParts",
    );
  });
});
