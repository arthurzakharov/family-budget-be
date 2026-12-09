import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  Account,
  ErrorResponse,
  Transaction,
  PlannedPayment,
  SavingsGoal,
  UpcomingPayment,
} from "@/types/responses";
import { setupWorkspace } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

// Today in tests is 2026-03-15 (see TODAY in the helpers).

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

const payment = (
  ws: { cash: Account },
  groupId: string,
  over: object = {},
) => ({
  groupId,
  categoryId: "housing",
  amountCents: 90000,
  fixedAmount: true,
  source: "cash",
  accountId: ws.cash.id,
  note: "Rent",
  startDate: "2026-01-31",
  intervalMonths: 1,
  ...over,
});

describe("planned payments", () => {
  test("payments due by today become entries, once", async () => {
    const ws = await setupWorkspace(db);

    const created = await ws.contributor.json<PlannedPayment>(
      "POST",
      "/expenses/planned",
      payment(ws, ws.g1.id),
      201,
    );
    expect(created).toEqual({
      id: expect.any(String),
      userId: ws.users.contributor.id,
      groupId: ws.g1.id,
      categoryId: "housing",
      amountCents: 90000,
      currency: "EUR",
      fixedAmount: true,
      source: "cash",
      accountId: ws.cash.id,
      note: "Rent",
      startDate: "2026-01-31",
      intervalMonths: 1,
      endDate: null,
    });

    // Reading twice must not make the entries twice.
    await ws.contributor.json("GET", "/transactions");
    const entries = await ws.viewer.json<Transaction[]>("GET", "/transactions");
    expect(entries.map((e) => e.date)).toEqual(["2026-01-31", "2026-02-28"]);
    expect(entries[0]).toMatchObject({
      userId: ws.users.contributor.id,
      groupId: ws.g1.id,
      categoryId: "housing",
      amountCents: 90000,
      note: "Rent",
      plannedPaymentId: created.id,
      needsConfirmation: false,
    });
    // Other groups see nothing.
    expect(await ws.other.json("GET", "/transactions")).toEqual([]);
  });

  test("upcoming payments start after the last entry made", async () => {
    const ws = await setupWorkspace(db);
    await ws.contributor.json(
      "POST",
      "/expenses/planned",
      payment(ws, ws.g1.id, { endDate: "2026-05-30" }),
      201,
    );
    await ws.contributor.json(
      "POST",
      "/expenses/planned",
      payment(ws, ws.g1.id, {
        categoryId: "salary",
        startDate: "2026-03-20",
        intervalMonths: 3,
        fixedAmount: false,
      }),
      201,
    );

    const upcoming = await ws.viewer.json<UpcomingPayment[]>(
      "GET",
      "/expenses/planned/upcoming?from=2026-03-01&to=2026-12-31",
    );
    expect(upcoming.map((u) => [u.categoryId, u.date])).toEqual([
      ["salary", "2026-03-20"],
      ["housing", "2026-03-31"],
      ["housing", "2026-04-30"],
      ["salary", "2026-06-20"],
      ["salary", "2026-09-20"],
      ["salary", "2026-12-20"],
    ]);
  });

  test("planned income comes into its account", async () => {
    const ws = await setupWorkspace(db);
    await ws.contributor.json(
      "POST",
      "/expenses/planned",
      payment(ws, ws.g1.id, { categoryId: "salary", startDate: "2026-03-01" }),
      201,
    );

    expect(await ws.contributor.json("GET", "/transactions")).toEqual([
      expect.objectContaining({
        kind: "income",
        categoryId: "salary",
        fromAccountId: null,
        toAccountId: ws.cash.id,
        toPurpose: "current",
      }),
    ]);
  });

  test("changes reach only the payments still to come", async () => {
    const ws = await setupWorkspace(db);
    const created = await ws.contributor.json<PlannedPayment>(
      "POST",
      "/expenses/planned",
      payment(ws, ws.g1.id),
      201,
    );
    await ws.contributor.json(
      "PUT",
      `/expenses/planned/${created.id}`,
      payment(ws, ws.g1.id, { amountCents: 95000 }),
    );

    const entries = await ws.contributor.json<Transaction[]>(
      "GET",
      "/transactions",
    );
    expect(entries.map((e) => e.amountCents)).toEqual([90000, 90000]);
    const [next] = await ws.contributor.json<UpcomingPayment[]>(
      "GET",
      "/expenses/planned/upcoming?from=2026-03-01&to=2026-03-31",
    );
    expect(next).toMatchObject({ date: "2026-03-31", amountCents: 95000 });

    const listed = await ws.viewer.json<PlannedPayment[]>(
      "GET",
      "/expenses/planned",
    );
    expect(listed).toEqual([{ ...created, amountCents: 95000 }]);
    expect(await ws.other.json("GET", "/expenses/planned")).toEqual([]);

    // Deleting stops it; its entries stay.
    await ws.contributor.request("DELETE", `/expenses/planned/${created.id}`);
    expect(
      await ws.contributor.json(
        "GET",
        "/expenses/planned/upcoming?from=2026-03-01&to=2026-12-31",
      ),
    ).toEqual([]);
    expect(
      await ws.contributor.json<Transaction[]>("GET", "/transactions"),
    ).toHaveLength(2);
  });

  test("viewers cannot plan; the body is validated", async () => {
    const ws = await setupWorkspace(db);
    expect(
      (
        await ws.viewer.request(
          "POST",
          "/expenses/planned",
          payment(ws, ws.g1.id),
        )
      ).status,
    ).toBe(403);

    const cases: [object, string][] = [
      [{ intervalMonths: 2 }, "errors.interval"],
      [{ endDate: "2026-01-01" }, "errors.endDate"],
      [{ source: "card" }, "errors.moneySource"],
      // Bank money needs a bank account, not cash.
      [{ source: "bank" }, "errors.accountKind"],
      [{ categoryId: "nope" }, "errors.category"],
      [{ groupId: ws.g2.id }, "errors.group"],
    ];
    for (const [over, code] of cases) {
      const res = await ws.contributor.request(
        "POST",
        "/expenses/planned",
        payment(ws, ws.g1.id, over),
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
  });
});

describe("notifications", () => {
  test("each user closes their own; estimated amounts wait for confirmation", async () => {
    const ws = await setupWorkspace(db);
    await ws.contributor.json(
      "POST",
      "/expenses/planned",
      payment(ws, ws.g1.id, {
        categoryId: "kids",
        note: "School lunch",
        startDate: "2026-03-01",
        fixedAmount: false,
        amountCents: 6000,
      }),
      201,
    );

    const [notice] = await ws.contributor.json<Transaction[]>(
      "GET",
      "/notifications",
    );
    expect(notice).toMatchObject({
      date: "2026-03-01",
      amountCents: 6000,
      needsConfirmation: true,
    });

    const confirmed = await ws.contributor.json<Transaction>(
      "PUT",
      `/transactions/${notice!.id}/confirm`,
      { amountCents: 7250 },
    );
    expect(confirmed).toMatchObject({
      amountCents: 7250,
      needsConfirmation: false,
    });
    await ws.contributor.request("POST", "/notifications/dismiss", {
      transactionIds: [notice!.id],
    });

    expect(await ws.contributor.json("GET", "/notifications")).toEqual([]);
    // The viewer still has it, already confirmed, and only closes it.
    const [theirs] = await ws.viewer.json<Transaction[]>(
      "GET",
      "/notifications",
    );
    expect(theirs).toMatchObject({ id: notice!.id, needsConfirmation: false });
    expect(
      (
        await ws.viewer.request("PUT", `/transactions/${notice!.id}/confirm`, {
          amountCents: 1,
        })
      ).status,
    ).toBe(403);
    await ws.viewer.request("POST", "/notifications/dismiss", {
      transactionIds: [notice!.id],
    });
    expect(await ws.viewer.json("GET", "/notifications")).toEqual([]);
    // Users of other groups never see it.
    expect(await ws.other.json("GET", "/notifications")).toEqual([]);
  });
});

describe("savings goals", () => {
  test("set per group and month, within the user's groups", async () => {
    const ws = await setupWorkspace(db);
    await ws.contributor.json("PUT", "/budget/goals", {
      groupId: ws.g1.id,
      month: "2026-03",
      amountCents: 50000,
    });
    await ws.contributor.json("PUT", "/budget/goals", {
      groupId: ws.g1.id,
      month: "2026-03",
      amountCents: 60000,
    });
    await ws.other.json("PUT", "/budget/goals", {
      groupId: ws.g2.id,
      month: "2026-04",
      amountCents: 100,
    });

    expect(await ws.viewer.json<SavingsGoal[]>("GET", "/budget/goals")).toEqual(
      [{ groupId: ws.g1.id, month: "2026-03", amountCents: 60000 }],
    );
    expect(
      await ws.admin.json<SavingsGoal[]>("GET", "/budget/goals"),
    ).toHaveLength(2);

    const bad = await ws.contributor.request("PUT", "/budget/goals", {
      groupId: ws.g2.id,
      month: "2026-03",
      amountCents: 1,
    });
    expect(await codeOf(bad)).toBe("errors.group");
    const badMonth = await ws.contributor.request("PUT", "/budget/goals", {
      groupId: ws.g1.id,
      month: "2026-13",
      amountCents: 1,
    });
    expect(await codeOf(badMonth)).toBe("errors.month");
    expect(
      (
        await ws.viewer.request("PUT", "/budget/goals", {
          groupId: ws.g1.id,
          month: "2026-03",
          amountCents: 1,
        })
      ).status,
    ).toBe(403);
  });
});
