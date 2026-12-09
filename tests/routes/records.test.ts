import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  Account,
  CryptoTransaction,
  ErrorResponse,
  ExpenseEntry,
  RecordsDeleted,
  Transfer,
} from "@/types/responses";
import { setupWorkspace } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

type Ws = Awaited<ReturnType<typeof setupWorkspace>>;

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

/** A workspace with records of every kind, on several days. */
async function withRecords(ws: Ws) {
  const bank = await ws.admin.json<Account>(
    "POST",
    "/expenses/accounts",
    {
      name: "Bank",
      kind: "bank",
      purposes: ["current", "deposit", "etf", "crypto"],
    },
    201,
  );
  const move = (date: string, from: string | null, to: string) =>
    ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      {
        groupId: ws.g1.id,
        date,
        fromAccountId: from === null ? ws.cash.id : bank.id,
        fromPurpose: from ?? "current",
        toAccountId: bank.id,
        toPurpose: to,
        amountCents: 1000,
      },
      201,
    );
  const entry = (date: string) =>
    ws.contributor.json<ExpenseEntry>(
      "POST",
      "/expenses/entries",
      {
        groupId: ws.g1.id,
        categoryId: "groceries",
        date,
        amountCents: 1234,
        source: "cash",
        accountId: ws.cash.id,
      },
      201,
    );
  const trade = (date: string) =>
    ws.contributor.json<CryptoTransaction>(
      "POST",
      "/crypto/transactions",
      {
        groupId: ws.g1.id,
        coin: "BTC",
        type: "buy",
        date,
        amount: 0.001,
        price: 90_000,
      },
      201,
    );
  return {
    moneyFlow: await move("2026-01-10", null, "current"),
    deposit: await move("2026-01-10", "current", "deposit"),
    etf: await move("2026-02-10", "current", "etf"),
    crypto: await move("2026-01-10", "current", "crypto"),
    // Between two savings: it goes with either.
    depositToEtf: await move("2026-01-10", "deposit", "etf"),
    entries: [await entry("2026-01-05"), await entry("2026-03-05")],
    trades: [await trade("2026-01-01"), await trade("2026-04-01")],
  };
}

const remaining = async (ws: Ws) => ({
  transfers: (await ws.admin.json<Transfer[]>("GET", "/expenses/transfers"))
    .map((t) => t.id)
    .toSorted(),
  entries: (await ws.admin.json<ExpenseEntry[]>("GET", "/expenses/entries"))
    .length,
  trades: (
    await ws.admin.json<CryptoTransaction[]>("GET", "/crypto/transactions")
  ).length,
});

describe("deleting records in bulk", () => {
  test("only the admin, with at least one kind and an ordered period", async () => {
    const ws = await setupWorkspace(db);
    const send = (body: object) =>
      ws.admin.request("POST", "/records/delete", body);

    expect(
      (
        await ws.contributor.request("POST", "/records/delete", {
          kinds: ["moneyFlow"],
        })
      ).status,
    ).toBe(403);
    for (const [body, code] of [
      [{ kinds: [] }, "errors.recordKinds"],
      [{ kinds: ["budget"] }, "errors.recordKinds"],
      [{}, "errors.recordKinds"],
      [{ kinds: ["etf"], from: "01.01.2026" }, "errors.from"],
      [
        { kinds: ["etf"], from: "2026-02-01", till: "2026-01-01" },
        "errors.fromAfterTill",
      ],
    ] as const) {
      const res = await send(body);
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
  });

  test("deletes the picked kinds within the period, in the admin's workspace only", async () => {
    const ws = await setupWorkspace(db);
    const records = await withRecords(ws);
    const elsewhere = await setupWorkspace(db);
    await withRecords(elsewhere);
    const remove = (body: object) =>
      ws.admin.json<RecordsDeleted>("POST", "/records/delete", body);
    const ids = (...transfers: Transfer[]) =>
      transfers.map((t) => t.id).toSorted();

    // The deposit's in January: its transfer and the one on to ETFs.
    expect(
      await remove({
        kinds: ["deposit"],
        from: "2026-01-01",
        till: "2026-01-31",
      }),
    ).toEqual({ entries: 0, transfers: 2, cryptoTransactions: 0 });
    expect(await remaining(ws)).toEqual({
      transfers: ids(records.moneyFlow, records.etf, records.crypto),
      entries: 2,
      trades: 2,
    });

    // All money flow: its entries and the transfer from cash.
    expect(await remove({ kinds: ["moneyFlow"], from: null })).toEqual({
      entries: 2,
      transfers: 1,
      cryptoTransactions: 0,
    });
    // Crypto until February: one trade and the transfer to crypto.
    expect(await remove({ kinds: ["crypto"], till: "2026-02-01" })).toEqual({
      entries: 0,
      transfers: 1,
      cryptoTransactions: 1,
    });
    expect(await remaining(ws)).toEqual({
      transfers: ids(records.etf),
      entries: 0,
      trades: 1,
    });

    expect(
      await remove({ kinds: ["etf", "crypto", "deposit", "moneyFlow"] }),
    ).toEqual({ entries: 0, transfers: 1, cryptoTransactions: 1 });
    expect(await remaining(ws)).toEqual({
      transfers: [],
      entries: 0,
      trades: 0,
    });
    // The other workspace keeps everything.
    expect(await remaining(elsewhere)).toMatchObject({ entries: 2, trades: 2 });
    expect((await remaining(elsewhere)).transfers).toHaveLength(5);
  });
});
