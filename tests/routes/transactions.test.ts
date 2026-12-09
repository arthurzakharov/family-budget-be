import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type { Account, ErrorResponse, Transaction } from "@/types/responses";
import { setupWorkspace, sides } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

/** An expense of cash, unless `over` says otherwise. */
const entry = (ws: { cash: Account }, groupId: string, over: object = {}) => ({
  groupId,
  categoryId: "groceries",
  date: "2026-01-01",
  amountCents: 1234,
  ...sides("expense", ws.cash.id),
  ...over,
});

describe("income and expenses", () => {
  test("adding an entry like one already there needs a confirmation", async () => {
    const ws = await setupWorkspace(db);
    const add = (over: object) =>
      ws.contributor.request(
        "POST",
        "/transactions",
        entry(ws, ws.g1.id, { place: "Rewe", ...over }),
      );
    const first = await add({});
    expect(first.status).toBe(201);
    const { id } = (await first.json()) as Transaction;

    const again = await add({ place: "rewe" });
    expect(again.status).toBe(409);
    expect(await codeOf(again)).toBe("errors.duplicateEntry");

    // Another place, day, amount or kind is another payment.
    for (const over of [
      { place: "Lidl" },
      { date: "2026-01-02" },
      { amountCents: 1235 },
      { categoryId: "salary", ...sides("income", ws.cash.id) },
    ]) {
      expect((await add(over)).status).toBe(201);
    }
    // Someone who does not see the first one is not asked.
    expect(
      (
        await ws.other.request(
          "POST",
          "/transactions",
          entry(ws, ws.g2.id, { place: "Rewe" }),
        )
      ).status,
    ).toBe(201);
    expect((await add({ allowDuplicate: true })).status).toBe(201);
    // Editing is not asked.
    await ws.contributor.json(
      "PUT",
      `/transactions/${id}`,
      entry(ws, ws.g1.id, { place: "Rewe", allowDuplicate: false }),
    );
  });

  test("users add entries in their groups and see only those", async () => {
    const ws = await setupWorkspace(db);

    const mine = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, { note: " Dentist " }),
      201,
    );
    await ws.other.json("POST", "/transactions", entry(ws, ws.g2.id), 201);

    expect(mine).toEqual({
      id: expect.any(String),
      userId: ws.users.contributor.id,
      groupId: ws.g1.id,
      date: "2026-01-01",
      kind: "expense",
      fromAccountId: ws.cash.id,
      fromPurpose: "current",
      toAccountId: null,
      toPurpose: null,
      categoryId: "groceries",
      amountCents: 1234,
      currency: "EUR",
      note: "Dentist",
      placeId: null,
      plannedPaymentId: null,
      needsConfirmation: false,
      // No time given: noon of the day, for both moments.
      startedAt: "2026-01-01 12:00:00",
      completedAt: "2026-01-01 12:00:00",
      hasTime: false,
      pending: false,
    });
    expect(await ws.viewer.json("GET", "/transactions")).toEqual([mine]);
    expect(await ws.admin.json<unknown[]>("GET", "/transactions")).toHaveLength(
      2,
    );
    expect(
      (await ws.viewer.request("POST", "/transactions", entry(ws, ws.g1.id)))
        .status,
    ).toBe(403);
  });

  test("validates the body with translation keys", async () => {
    const ws = await setupWorkspace(db);
    await ws.admin.json("PUT", "/expenses/categories/travel", { hidden: true });

    const cases: [object, string][] = [
      [{ categoryId: "nope" }, "errors.category"],
      [{ categoryId: "travel" }, "errors.category"],
      // A category of the other kind, or none.
      [{ categoryId: "salary" }, "errors.category"],
      [{ categoryId: null }, "errors.category"],
      [{ amountCents: 0 }, "errors.amount"],
      [{ note: "x".repeat(201) }, "errors.note"],
      [{ groupId: ws.g2.id }, "errors.group"],
      [{ time: "24:00" }, "errors.time"],
      [{ time: "9:30" }, "errors.time"],
      [{ time: "09:30:15" }, "errors.time"],
    ];
    for (const [over, code] of cases) {
      const res = await ws.contributor.request(
        "POST",
        "/transactions",
        entry(ws, ws.g1.id, over),
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
  });

  test("an edited entry keeps its category even after the admin hides it", async () => {
    const ws = await setupWorkspace(db);
    const created = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, { categoryId: "travel" }),
      201,
    );
    await ws.admin.json("PUT", "/expenses/categories/travel", { hidden: true });

    const edited = await ws.contributor.json<Transaction>(
      "PUT",
      `/transactions/${created.id}`,
      entry(ws, ws.g1.id, { categoryId: "travel", amountCents: 1 }),
    );
    const moved = await ws.admin.json<Transaction>(
      "PUT",
      `/transactions/${created.id}`,
      entry(ws, ws.g1.id, { userId: ws.users.contributor.id }),
    );

    expect(edited).toMatchObject({
      categoryId: "travel",
      amountCents: 1,
      note: "",
    });
    expect(moved).toMatchObject({
      categoryId: "groceries",
      userId: ws.users.contributor.id,
    });
    // Vera is not in g2: her records there would be hidden from her.
    const elsewhere = await ws.admin.request(
      "PUT",
      `/transactions/${created.id}`,
      entry(ws, ws.g2.id, { userId: ws.users.contributor.id }),
    );
    expect(await codeOf(elsewhere)).toBe("errors.userGroup");
  });

  test("an entry's time is exact when given, and kept unless its day or time change", async () => {
    const ws = await setupWorkspace(db);
    const created = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id, { time: "09:30" }),
      201,
    );
    expect(created).toMatchObject({
      startedAt: "2026-01-01 09:30:00",
      completedAt: "2026-01-01 09:30:00",
      hasTime: true,
    });

    const put = (over: object) =>
      ws.contributor.json<Transaction>(
        "PUT",
        `/transactions/${created.id}`,
        entry(ws, ws.g1.id, over),
      );
    // Same day and time: the moments stay.
    expect(await put({ time: "09:30", amountCents: 5 })).toMatchObject({
      startedAt: "2026-01-01 09:30:00",
      hasTime: true,
    });
    expect(await put({ time: "18:05" })).toMatchObject({
      startedAt: "2026-01-01 18:05:00",
      completedAt: "2026-01-01 18:05:00",
      hasTime: true,
    });
    // Without a time: noon, not exact.
    expect(await put({ date: "2026-01-02", time: null })).toMatchObject({
      startedAt: "2026-01-02 12:00:00",
      completedAt: "2026-01-02 12:00:00",
      hasTime: false,
    });
  });

  test("deletes visible entries; others are not found", async () => {
    const ws = await setupWorkspace(db);
    const created = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws, ws.g1.id),
      201,
    );

    const hidden = await ws.other.request(
      "DELETE",
      `/transactions/${created.id}`,
    );
    expect(hidden.status).toBe(404);
    expect(await codeOf(hidden)).toBe("errors.recordNotFound");
    expect(
      (await ws.contributor.request("DELETE", `/transactions/${created.id}`))
        .status,
    ).toBe(204);
    expect(await ws.contributor.json("GET", "/transactions")).toEqual([]);
  });
});
