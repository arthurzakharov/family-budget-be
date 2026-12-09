import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  Account,
  DepositRate,
  Transaction,
  DepositTransaction,
  ErrorResponse,
  InterestSummary,
} from "@/types/responses";
import { setupWorkspace } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

/** Trade Republic: the deposit and ETFs, no everyday money; and a bank account to move money from. */
async function withSavings(ws: Awaited<ReturnType<typeof setupWorkspace>>) {
  const add = (body: object) =>
    ws.admin.json<Account>("POST", "/expenses/accounts", body, 201);
  return {
    tr: await add({
      name: "Trade Republic",
      kind: "bank",
      purposes: ["deposit", "etf"],
    }),
    bank: await add({ name: "Sparkasse", kind: "bank" }),
  };
}

/**
 * Money into `purpose` at `account`: income from the outside world (`from`
 * null, e.g. a gift) or a transfer from an account's everyday money.
 */
const into = (
  groupId: string,
  account: Account,
  purpose: string,
  over: object = {},
  from: Account | null = null,
) => ({
  groupId,
  date: "2026-01-01",
  fromAccountId: from?.id ?? null,
  fromPurpose: from ? "current" : null,
  toAccountId: account.id,
  toPurpose: purpose,
  amountCents: 36_500_000,
  ...(from ? {} : { categoryId: "giftsReceived" }),
  ...over,
});

describe("savings transactions", () => {
  test("transfers to and from the deposit and ETFs are their transactions", async () => {
    const ws = await setupWorkspace(db);
    const { tr, bank } = await withSavings(ws);

    const before = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      into(ws.g1.id, tr, "deposit", { note: "Summer" }),
      201,
    );
    const fromBank = await ws.other.json<Transaction>(
      "POST",
      "/transactions",
      into(ws.g2.id, tr, "deposit", { date: "2026-01-05" }, bank),
      201,
    );
    // Moved from the deposit to ETFs: out of one, into the other.
    const moved = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      {
        ...into(ws.g1.id, tr, "etf", { date: "2026-01-10", amountCents: 1000 }),
        fromAccountId: tr.id,
        fromPurpose: "deposit",
      },
      201,
    );

    const common = {
      currency: "EUR",
      pending: false,
      accountId: tr.id,
    };
    expect(await ws.viewer.json("GET", "/deposit/transactions")).toEqual([
      {
        ...common,
        id: `${before.id}:deposit`,
        transferId: before.id,
        userId: ws.users.contributor.id,
        groupId: ws.g1.id,
        date: "2026-01-01",
        type: "deposit",
        amountCents: 36_500_000,
        otherAccountId: null,
        otherPurpose: null,
        placeId: null,
        categoryId: "giftsReceived",
        note: "Summer",
      },
      {
        ...common,
        id: `${moved.id}:withdrawal`,
        transferId: moved.id,
        userId: ws.users.contributor.id,
        groupId: ws.g1.id,
        date: "2026-01-10",
        type: "withdrawal",
        amountCents: 1000,
        otherAccountId: tr.id,
        otherPurpose: "etf",
        placeId: null,
        categoryId: null,
        note: "",
      },
    ]);
    expect(
      await ws.admin.json<DepositTransaction[]>("GET", "/deposit/transactions"),
    ).toContainEqual(
      expect.objectContaining({
        transferId: fromBank.id,
        otherAccountId: bank.id,
        otherPurpose: "current",
      }),
    );
    expect(await ws.viewer.json("GET", "/etf/transactions")).toEqual([
      expect.objectContaining({
        id: `${moved.id}:deposit`,
        type: "deposit",
        accountId: tr.id,
        otherPurpose: "deposit",
      }),
    ]);
  });
});

describe("deposit rates", () => {
  test("periods are added, listed and edited without overlapping", async () => {
    const ws = await setupWorkspace(db);
    const first = await ws.contributor.json<DepositRate>(
      "POST",
      "/deposit/rates",
      { ratePercent: 4, from: null, till: "2025-12-31" },
      201,
    );
    const second = await ws.contributor.json<DepositRate>(
      "POST",
      "/deposit/rates",
      { ratePercent: 2.25, from: "2026-01-01", till: null },
      201,
    );

    expect(first).toEqual({
      id: expect.any(String),
      userId: ws.users.contributor.id,
      ratePercent: 4,
      from: null,
      till: "2025-12-31",
    });
    expect(await ws.viewer.json("GET", "/deposit/rates")).toEqual([
      first,
      second,
    ]);

    const overlap = await ws.contributor.request("POST", "/deposit/rates", {
      ratePercent: 1,
      from: "2025-06-01",
      till: "2025-06-30",
    });
    expect(await codeOf(overlap)).toBe("errors.overlap");
    // A period may overlap its own old dates.
    const edited = await ws.contributor.json<DepositRate>(
      "PUT",
      `/deposit/rates/${second.id}`,
      {
        ratePercent: 2,
        from: "2026-01-02",
        till: null,
      },
    );
    expect(edited).toMatchObject({ ratePercent: 2, from: "2026-01-02" });
    const moved = await ws.admin.json<DepositRate>(
      "PUT",
      `/deposit/rates/${second.id}`,
      {
        ratePercent: 2,
        from: "2026-01-02",
        till: null,
        userId: ws.users.other.id,
      },
    );
    expect(moved.userId).toBe(ws.users.other.id);
  });

  test("validates rates and periods", async () => {
    const ws = await setupWorkspace(db);

    const cases: [object, string][] = [
      [{ ratePercent: 101, from: null, till: null }, "errors.rate"],
      [{ ratePercent: 1, from: "x", till: null }, "errors.from"],
      [{ ratePercent: 1, from: null, till: "x" }, "errors.till"],
      [
        { ratePercent: 1, from: "2026-02-01", till: "2026-01-01" },
        "errors.fromAfterTill",
      ],
    ];
    for (const [body, code] of cases) {
      expect(
        await codeOf(
          await ws.contributor.request("POST", "/deposit/rates", body),
        ),
      ).toBe(code);
    }
    const viewer = await ws.viewer.request("POST", "/deposit/rates", {
      ratePercent: 1,
      from: null,
      till: null,
    });
    expect(viewer.status).toBe(403);
  });

  test("rates of other workspaces are not found", async () => {
    const ws = await setupWorkspace(db);
    const other = await setupWorkspace(db);
    const rate = await other.contributor.json<DepositRate>(
      "POST",
      "/deposit/rates",
      { ratePercent: 1, from: null, till: null },
      201,
    );

    for (const id of [rate.id, "nope"]) {
      const res = await ws.contributor.request("PUT", `/deposit/rates/${id}`, {
        ratePercent: 1,
        from: null,
        till: null,
      });
      expect(res.status).toBe(404);
      expect(await codeOf(res)).toBe("errors.rateNotFound");
    }
  });
});

describe("deposit interest", () => {
  test("is calculated on the whole deposit; users get their groups' share", async () => {
    const ws = await setupWorkspace(db);
    await ws.contributor.json(
      "POST",
      "/deposit/rates",
      { ratePercent: 1, from: null, till: null },
      201,
    );
    const { tr } = await withSavings(ws);
    await ws.contributor.json(
      "POST",
      "/transactions",
      into(ws.g1.id, tr, "deposit", { amountCents: 27_375_000 }),
      201,
    );
    await ws.other.json(
      "POST",
      "/transactions",
      into(ws.g2.id, tr, "deposit", { amountCents: 9_125_000 }),
      201,
    );
    // ETF savings earn no deposit interest.
    await ws.other.json(
      "POST",
      "/transactions",
      into(ws.g2.id, tr, "etf", {
        amountCents: 9_125_000,
        allowDuplicate: true,
      }),
      201,
    );

    const all = await ws.admin.json<InterestSummary>(
      "GET",
      "/deposit/interest",
    );
    const mine = await ws.viewer.json<InterestSummary>(
      "GET",
      "/deposit/interest",
    );

    // Today is 2026-03-15 in tests: two payouts so far.
    expect(all.payouts.map((p) => p.date)).toEqual([
      "2026-02-01",
      "2026-03-01",
    ]);
    expect(all.payouts[0]).toMatchObject({
      gross: 31_000,
      tax: 8_176,
      net: 22_824,
    });
    expect(Object.keys(mine.byGroup)).toEqual([ws.g1.id]);
    expect(mine.payouts[0]).toMatchObject({
      gross: 23_250,
      tax: 6_132,
      net: 17_118,
    });
    expect(mine.balance).toBe(all.byGroup[ws.g1.id]!.balance);
  });
});
