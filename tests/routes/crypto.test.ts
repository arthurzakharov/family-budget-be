import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  CoinPrices,
  CryptoTransaction,
  ErrorResponse,
} from "@/types/responses";
import {
  Browser,
  createTestApp,
  fakeClock,
  fakePrices,
  setupWorkspace,
} from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

const tx = (groupId: string, over: object = {}) => ({
  groupId,
  coin: "BTC",
  type: "buy",
  date: "2026-01-01",
  amount: 0.00012345,
  price: 91234.56,
  ...over,
});

describe("crypto coins", () => {
  test("default coins until the admin picks; only the admin changes them", async () => {
    const ws = await setupWorkspace(db);

    expect(await ws.viewer.json("GET", "/crypto/coins")).toEqual([
      "BTC",
      "ETH",
      "XRP",
      "BNB",
      "SOL",
    ]);
    expect(
      await ws.admin.json("PUT", "/crypto/coins", {
        enabled: ["DOGE", "BTC", "DOGE"],
      }),
    ).toEqual(["DOGE", "BTC"]);
    expect(await ws.viewer.json("GET", "/crypto/coins")).toEqual([
      "BTC",
      "DOGE",
    ]);
    expect(
      (await ws.contributor.request("PUT", "/crypto/coins", { enabled: [] }))
        .status,
    ).toBe(403);
    expect(
      await codeOf(
        await ws.admin.request("PUT", "/crypto/coins", { enabled: ["NOPE"] }),
      ),
    ).toBe("errors.coin");
  });
});

describe("crypto transactions", () => {
  test("users add buys and sells in their groups and see only those", async () => {
    const ws = await setupWorkspace(db);

    const mine = await ws.contributor.json<CryptoTransaction>(
      "POST",
      "/crypto/transactions",
      tx(ws.g1.id),
      201,
    );
    await ws.other.json(
      "POST",
      "/crypto/transactions",
      tx(ws.g2.id, { type: "sell" }),
      201,
    );

    expect(mine).toEqual({
      id: expect.any(String),
      userId: ws.users.contributor.id,
      groupId: ws.g1.id,
      date: "2026-01-01",
      coin: "BTC",
      type: "buy",
      amount: 0.00012345,
      price: 91234.56,
      fee: 0,
      currency: "EUR",
    });
    expect(await ws.viewer.json("GET", "/crypto/transactions")).toEqual([mine]);
    expect(
      await ws.admin.json<unknown[]>("GET", "/crypto/transactions"),
    ).toHaveLength(2);
    expect(
      (await ws.viewer.request("POST", "/crypto/transactions", tx(ws.g1.id)))
        .status,
    ).toBe(403);
    expect(
      await codeOf(
        await ws.contributor.request(
          "POST",
          "/crypto/transactions",
          tx(ws.g2.id),
        ),
      ),
    ).toBe("errors.group");
  });

  test("saves transfers and rewards as well as trades", async () => {
    const ws = await setupWorkspace(db);

    const types = ["buy", "sell", "receive", "send", "reward"] as const;
    for (const type of types) {
      const res = await ws.contributor.request(
        "POST",
        "/crypto/transactions",
        tx(ws.g1.id, { type }),
      );
      expect(res.status).toBe(201);
      expect(((await res.json()) as CryptoTransaction).type).toBe(type);
    }
  });

  test("validates the body with translation keys", async () => {
    const ws = await setupWorkspace(db);

    const cases: [object, string][] = [
      [{ coin: "NOPE" }, "errors.coin"],
      [{ coin: "DOGE" }, "errors.coin"],
      [{ type: "swap" }, "errors.cryptoType"],
      [{ date: "" }, "errors.date"],
      [{ amount: -1 }, "errors.amount"],
      [{ price: 0 }, "errors.cryptoRate"],
      [{ fee: -0.01 }, "errors.cryptoFee"],
      [{ fee: "1" }, "errors.cryptoFee"],
    ];
    for (const [over, code] of cases) {
      const res = await ws.contributor.request(
        "POST",
        "/crypto/transactions",
        tx(ws.g1.id, over),
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
  });

  test("a fee is optional, defaults to 0 and can be changed", async () => {
    const ws = await setupWorkspace(db);
    const withoutFee = await ws.contributor.json<CryptoTransaction>(
      "POST",
      "/crypto/transactions",
      tx(ws.g1.id),
      201,
    );
    const withFee = await ws.contributor.json<CryptoTransaction>(
      "POST",
      "/crypto/transactions",
      tx(ws.g1.id, { fee: 1.25 }),
      201,
    );
    const edited = await ws.contributor.json<CryptoTransaction>(
      "PUT",
      `/crypto/transactions/${withoutFee.id}`,
      tx(ws.g1.id, { fee: 0.5 }),
    );

    expect(withoutFee.fee).toBe(0);
    expect(withFee.fee).toBe(1.25);
    expect(edited.fee).toBe(0.5);
  });

  test("an edited record keeps its coin even after the admin turns it off", async () => {
    const ws = await setupWorkspace(db);
    const created = await ws.contributor.json<CryptoTransaction>(
      "POST",
      "/crypto/transactions",
      tx(ws.g1.id),
      201,
    );
    await ws.admin.json("PUT", "/crypto/coins", { enabled: ["ETH"] });

    const edited = await ws.contributor.json<CryptoTransaction>(
      "PUT",
      `/crypto/transactions/${created.id}`,
      tx(ws.g1.id, { amount: 2 }),
    );
    const moved = await ws.admin.json<CryptoTransaction>(
      "PUT",
      `/crypto/transactions/${created.id}`,
      tx(ws.g1.id, { userId: ws.users.contributor.id }),
    );
    const otherCoin = await ws.contributor.request(
      "PUT",
      `/crypto/transactions/${created.id}`,
      tx(ws.g1.id, { coin: "SOL" }),
    );

    expect(edited).toMatchObject({
      coin: "BTC",
      amount: 2,
      userId: ws.users.contributor.id,
    });
    expect(moved.userId).toBe(ws.users.contributor.id);
    expect(await codeOf(otherCoin)).toBe("errors.coin");
  });

  test("deletes visible records; others are not found", async () => {
    const ws = await setupWorkspace(db);
    const created = await ws.contributor.json<CryptoTransaction>(
      "POST",
      "/crypto/transactions",
      tx(ws.g1.id),
      201,
    );

    const hidden = await ws.other.request(
      "DELETE",
      `/crypto/transactions/${created.id}`,
    );
    expect(hidden.status).toBe(404);
    expect(await codeOf(hidden)).toBe("errors.transactionNotFound");
    expect(
      (
        await ws.contributor.request(
          "DELETE",
          `/crypto/transactions/${created.id}`,
        )
      ).status,
    ).toBe(204);
    expect(await ws.contributor.json("GET", "/crypto/transactions")).toEqual(
      [],
    );
  });
});

describe("crypto prices", () => {
  test("nothing until fetched; fetching asks for the traded coins and keeps them", async () => {
    const source = fakePrices({ BTC: 91000.5, ETH: 3100, DOGE: 0.15 });
    const ws = await setupWorkspace(db, {
      prices: source.source,
      now: fakeClock().now,
    });

    expect(await ws.viewer.json<CoinPrices>("GET", "/crypto/prices")).toEqual({
      prices: {},
      currency: null,
      fetchedAt: null,
    });
    expect(source.calls).toEqual([]);

    await ws.admin.json("PUT", "/crypto/coins", { enabled: ["BTC", "ETH"] });
    // Anyone may fetch, viewers too.
    const fetched = await ws.viewer.json<CoinPrices>("POST", "/crypto/prices");
    expect(fetched).toEqual({
      prices: { BTC: 91000.5, ETH: 3100 },
      currency: "EUR",
      fetchedAt: "2026-03-15T12:00:00.000Z",
    });
    expect(source.calls).toEqual([["BTC", "ETH"]]);

    // Everyone in the workspace sees the stored prices without a new call.
    expect(await ws.other.json<CoinPrices>("GET", "/crypto/prices")).toEqual(
      fetched,
    );
    expect(source.calls).toHaveLength(1);
  });

  test("a minute after the last fetch, prices are fetched again; until then not", async () => {
    const source = fakePrices({ BTC: 1, ETH: 2, DOGE: 3 });
    const clock = fakeClock();
    const ws = await setupWorkspace(db, {
      prices: source.source,
      now: clock.now,
    });
    await ws.admin.json("PUT", "/crypto/coins", { enabled: ["BTC"] });

    await ws.contributor.json("POST", "/crypto/prices");
    clock.advance(30_000);
    const again = await ws.contributor.json<CoinPrices>(
      "POST",
      "/crypto/prices",
    );
    expect(source.calls).toHaveLength(1);
    expect(again.fetchedAt).toBe("2026-03-15T12:00:00.000Z");

    clock.advance(30_000);
    const later = await ws.contributor.json<CoinPrices>(
      "POST",
      "/crypto/prices",
    );
    expect(source.calls).toHaveLength(2);
    expect(later.fetchedAt).toBe("2026-03-15T12:01:00.000Z");
  });

  test("a newly traded coin without a price is fetched at once; turned-off coins keep their price", async () => {
    const source = fakePrices({ BTC: 1, ETH: 2 });
    const ws = await setupWorkspace(db, { prices: source.source });
    await ws.admin.json("PUT", "/crypto/coins", { enabled: ["BTC"] });
    await ws.admin.json("POST", "/crypto/prices");

    await ws.admin.json("PUT", "/crypto/coins", { enabled: ["ETH"] });
    const prices = await ws.admin.json<CoinPrices>("POST", "/crypto/prices");
    expect(source.calls).toEqual([["BTC"], ["ETH"]]);
    expect(prices.prices).toEqual({ BTC: 1, ETH: 2 });
  });

  test("prices are in the default currency; a new default fetches them afresh", async () => {
    // One bitcoin is 100 000 € or 4 400 000 ₴, so a euro is 44 ₴.
    const source = fakePrices(
      { BTC: 100_000, ETH: 2_000 },
      { EUR: 100_000, UAH: 4_400_000, RON: 500_000 },
    );
    const ws = await setupWorkspace(db, { prices: source.source });
    await ws.admin.json("PUT", "/crypto/coins", { enabled: ["BTC"] });
    await ws.admin.json("POST", "/crypto/prices");

    await ws.admin.json("PUT", "/currencies", {
      enabled: ["EUR", "UAH", "RON"],
      default: "UAH",
    });
    // Prices in euros are of no use now, even fresh ones.
    const inHryvnias = await ws.admin.json<CoinPrices>(
      "POST",
      "/crypto/prices",
    );
    expect(inHryvnias).toMatchObject({
      prices: { BTC: 4_400_000 },
      currency: "UAH",
    });
    expect(source.currencies).toEqual(["EUR", "UAH"]);

    // The price API does not quote coins in lei: euro prices at the exchange rate.
    await ws.admin.json("PUT", "/currencies", {
      enabled: ["EUR", "UAH", "RON"],
      default: "RON",
    });
    const inLei = await ws.admin.json<CoinPrices>("POST", "/crypto/prices");
    expect(inLei).toMatchObject({ prices: { BTC: 500_000 }, currency: "RON" });
    expect(source.currencies).toEqual(["EUR", "UAH", "EUR"]);
    expect(source.rateCalls).toBe(1);
  });

  test("without exchange rates, coins in a currency the API does not quote have no price", async () => {
    const source = fakePrices({ BTC: 100_000 });
    const ws = await setupWorkspace(db, { prices: source.source });
    await ws.admin.json("PUT", "/currencies", {
      enabled: ["EUR", "BGN"],
      default: "BGN",
    });
    await ws.admin.json("PUT", "/crypto/coins", { enabled: ["BTC"] });
    expect(
      (await ws.admin.json<CoinPrices>("POST", "/crypto/prices")).prices,
    ).toEqual({});
  });

  test("without a currency there are no prices and no transactions", async () => {
    const source = fakePrices({ BTC: 1 });
    const ws = await setupWorkspace(db, { prices: source.source });
    await ws.admin.request("DELETE", `/expenses/accounts/${ws.cash.id}`);
    await ws.admin.json("PUT", "/currencies", { enabled: [] });

    const prices = await ws.admin.request("POST", "/crypto/prices");
    expect(prices.status).toBe(400);
    expect(await codeOf(prices)).toBe("errors.noCurrency");
    const bought = await ws.contributor.request(
      "POST",
      "/crypto/transactions",
      {
        groupId: ws.g1.id,
        coin: "BTC",
        type: "buy",
        date: "2026-01-01",
        amount: 1,
        price: 1,
      },
    );
    expect(await codeOf(bought)).toBe("errors.noCurrency");
    expect(source.calls).toEqual([]);
  });

  test("logged-out visitors get nothing", async () => {
    const app = createTestApp({ db });
    expect(
      (await new Browser(app).request("GET", "/crypto/prices")).status,
    ).toBe(401);
    expect(
      (await new Browser(app).request("POST", "/crypto/prices")).status,
    ).toBe(401);
  });
});
