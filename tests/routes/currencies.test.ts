import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  Account,
  CryptoTransaction,
  CurrencySettings,
  DepositTransaction,
  ErrorResponse,
  ExchangeRates,
  ExpenseEntry,
  PlannedPayment,
  Transfer,
  UpcomingPayment,
} from "@/types/responses";
import {
  Browser,
  createTestApp,
  fakeClock,
  fakePrices,
  PASSWORD,
  setupWorkspace,
} from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

/** A new workspace's admin, logged in; the workspace has no currency yet. */
async function newAdmin() {
  const admin = new Browser(createTestApp({ db }));
  await admin.json("POST", "/auth/signup", {
    email: `${crypto.randomUUID()}@example.com`,
    password: PASSWORD,
    name: "Admin",
    userPassword: PASSWORD,
  });
  return admin;
}

/**
 * A workspace with the hryvnia turned on besides the euro, a bank account in
 * euros and one in hryvnias, and cash in euros (`cash`) and in hryvnias.
 */
async function withCurrencies() {
  const ws = await setupWorkspace(db);
  await ws.admin.json("PUT", "/currencies", { enabled: ["EUR", "UAH"] });
  const add = (name: string, kind: string, currency?: string) =>
    ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name, kind, currency },
      201,
    );
  return {
    ...ws,
    eur: await add("Sparkasse", "bank"),
    uah: await add("Mono", "bank", "UAH"),
    cashUah: await add("Hryvnias", "cash", "UAH"),
  };
}

const entry = (groupId: string, over: object = {}) => ({
  groupId,
  categoryId: "groceries",
  date: "2026-01-01",
  amountCents: 1234,
  ...over,
});

describe("currencies", () => {
  test("none is on at first; the first one turned on becomes the default", async () => {
    const admin = await newAdmin();
    expect(await admin.json("GET", "/currencies")).toEqual({
      enabled: [],
      default: null,
      inUse: [],
    });
    // Accounts need a currency.
    const account = await admin.request("POST", "/expenses/accounts", {
      name: "Cash",
      kind: "cash",
    });
    expect(account.status).toBe(400);
    expect(await codeOf(account)).toBe("errors.noCurrency");

    expect(
      await admin.json("PUT", "/currencies", { enabled: ["UAH"] }),
    ).toEqual({ enabled: ["UAH"], default: "UAH", inUse: [] });
    // In list order, once each; the default stays.
    expect(
      await admin.json("PUT", "/currencies", {
        enabled: ["USD", "UAH", "EUR", "USD"],
      }),
    ).toEqual({ enabled: ["EUR", "USD", "UAH"], default: "UAH", inUse: [] });
    // Turning every currency off leaves none to default to.
    expect(await admin.json("PUT", "/currencies", { enabled: [] })).toEqual({
      enabled: [],
      default: null,
      inUse: [],
    });
  });

  test("the admin picks the default among the currencies that are on", async () => {
    const ws = await setupWorkspace(db);
    const saved = await ws.admin.json<CurrencySettings>("PUT", "/currencies", {
      enabled: ["EUR", "UAH"],
      default: "UAH",
    });
    expect(saved.default).toBe("UAH");
    expect(await ws.viewer.json("GET", "/currencies")).toEqual(saved);

    const cases: [object, string][] = [
      [{ enabled: ["EUR"], default: "UAH" }, "errors.currencyDefault"],
      [{ enabled: ["EUR", "USD"] }, "errors.currencyIsDefault"],
      [{ enabled: ["XYZ"] }, "errors.currency"],
      [{ enabled: ["EUR"], default: "XYZ" }, "errors.currency"],
      [{}, "errors.currency"],
    ];
    for (const [body, code] of cases) {
      const res = await ws.admin.request("PUT", "/currencies", body);
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
    expect(
      (await ws.contributor.request("PUT", "/currencies", { enabled: [] }))
        .status,
    ).toBe(403);
  });

  test("a currency in use stays on", async () => {
    const ws = await withCurrencies();
    expect(
      (await ws.viewer.json<CurrencySettings>("GET", "/currencies")).inUse,
    ).toEqual(["EUR", "UAH"]);

    const off = await ws.admin.request("PUT", "/currencies", {
      enabled: ["EUR"],
    });
    expect(off.status).toBe(400);
    expect(await codeOf(off)).toBe("errors.currencyInUse");
  });

  test("an account gets its currency once, the default unless picked; renaming keeps it", async () => {
    const ws = await withCurrencies();
    expect(ws.eur.currency).toBe("EUR");
    expect(ws.uah.currency).toBe("UAH");
    expect(ws.cashUah).toMatchObject({ kind: "cash", currency: "UAH" });

    const renamed = await ws.admin.json<Account>(
      "PUT",
      `/expenses/accounts/${ws.uah.id}`,
      { name: "Monobank", currency: "EUR" },
    );
    expect(renamed).toMatchObject({ name: "Monobank", currency: "UAH" });

    // Only currencies that are on.
    const off = await ws.admin.request("POST", "/expenses/accounts", {
      name: "Dollars",
      kind: "cash",
      currency: "USD",
    });
    expect(off.status).toBe(400);
    expect(await codeOf(off)).toBe("errors.currency");
  });

  test("bank and cash money is in its account's currency", async () => {
    const ws = await withCurrencies();

    const byBank = await ws.contributor.json<ExpenseEntry>(
      "POST",
      "/expenses/entries",
      entry(ws.g1.id, { accountId: ws.uah.id }),
      201,
    );
    expect(byBank.currency).toBe("UAH");
    const cash = await ws.contributor.json<ExpenseEntry>(
      "POST",
      "/expenses/entries",
      entry(ws.g1.id, {
        source: "cash",
        accountId: ws.cashUah.id,
        allowDuplicate: true,
      }),
      201,
    );
    expect(cash.currency).toBe("UAH");

    const cases: [object, string][] = [
      [{ accountId: ws.eur.id, currency: "UAH" }, "errors.currencyMismatch"],
      [
        { source: "cash", accountId: ws.cash.id, currency: "UAH" },
        "errors.currencyMismatch",
      ],
      [{ accountId: ws.eur.id, currency: "XYZ" }, "errors.currency"],
    ];
    for (const [over, code] of cases) {
      const res = await ws.contributor.request(
        "POST",
        "/expenses/entries",
        entry(ws.g1.id, over),
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
  });

  test("planned payments and their entries keep the currency", async () => {
    const ws = await withCurrencies();
    const planned = await ws.contributor.json<PlannedPayment>(
      "POST",
      "/expenses/planned",
      {
        groupId: ws.g1.id,
        categoryId: "housing",
        amountCents: 1_500_000,
        fixedAmount: true,
        accountId: ws.uah.id,
        startDate: "2026-03-01",
        intervalMonths: 1,
      },
      201,
    );
    expect(planned.currency).toBe("UAH");
    const edited = await ws.contributor.json<PlannedPayment>(
      "PUT",
      `/expenses/planned/${planned.id}`,
      {
        groupId: ws.g1.id,
        categoryId: "housing",
        amountCents: 1_500_000,
        fixedAmount: true,
        source: "cash",
        accountId: ws.cashUah.id,
        startDate: "2026-03-01",
        intervalMonths: 1,
      },
    );
    expect(edited.currency).toBe("UAH");

    const [made] = await ws.viewer.json<ExpenseEntry[]>(
      "GET",
      "/expenses/entries",
    );
    expect(made!.currency).toBe("UAH");
    const [next] = await ws.viewer.json<UpcomingPayment[]>(
      "GET",
      "/expenses/planned/upcoming?from=2026-04-01&to=2026-04-30",
    );
    expect(next!.currency).toBe("UAH");
  });

  test("a transfer stays in one currency", async () => {
    const ws = await withCurrencies();
    const transfer = (over: object) => ({
      groupId: ws.g1.id,
      date: "2026-02-01",
      fromSide: "bank",
      fromAccountId: ws.uah.id,
      toSide: "cash",
      toAccountId: ws.cashUah.id,
      amountCents: 100_000,
      ...over,
    });
    const noAccounts = { fromSide: "crypto", toSide: "deposit" };

    const withdrawal = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      transfer({}),
      201,
    );
    expect(withdrawal.currency).toBe("UAH");
    // Without an account, the body picks one of the currencies that are on, or gets the default.
    const picked = await ws.contributor.json<Transfer>(
      "PUT",
      `/expenses/transfers/${withdrawal.id}`,
      transfer({ ...noAccounts, currency: "UAH" }),
    );
    expect(picked).toMatchObject({
      fromAccountId: null,
      toAccountId: null,
      currency: "UAH",
    });
    const byDefault = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      transfer(noAccounts),
      201,
    );
    expect(byDefault.currency).toBe("EUR");
    expect(
      await codeOf(
        await ws.contributor.request(
          "POST",
          "/expenses/transfers",
          transfer({ ...noAccounts, currency: "USD" }),
        ),
      ),
    ).toBe("errors.currency");

    // Exchanging currencies is not a transfer.
    const exchange = await ws.contributor.request(
      "POST",
      "/expenses/transfers",
      transfer({ toSide: "bank", toAccountId: ws.eur.id }),
    );
    expect(exchange.status).toBe(400);
    expect(await codeOf(exchange)).toBe("errors.currencyMismatch");
    expect(
      await codeOf(
        await ws.contributor.request(
          "POST",
          "/expenses/transfers",
          transfer({ toAccountId: ws.cash.id }),
        ),
      ),
    ).toBe("errors.currencyMismatch");
  });

  test("crypto is in the default currency of the day; the deposit keeps its first one", async () => {
    const ws = await withCurrencies();
    const crypto = {
      groupId: ws.g1.id,
      coin: "BTC",
      type: "buy",
      date: "2026-01-01",
      amount: 1,
      price: 100,
    };
    const deposit = {
      groupId: ws.g1.id,
      type: "deposit",
      date: "2026-01-01",
      amountCents: 1000,
    };

    const bought = await ws.contributor.json<CryptoTransaction>(
      "POST",
      "/crypto/transactions",
      crypto,
      201,
    );
    const putIn = await ws.contributor.json<DepositTransaction>(
      "POST",
      "/deposit/transactions",
      deposit,
      201,
    );
    expect(bought.currency).toBe("EUR");
    expect(putIn.currency).toBe("EUR");

    await ws.admin.json("PUT", "/currencies", {
      enabled: ["EUR", "UAH"],
      default: "UAH",
    });
    const later = await ws.contributor.json<CryptoTransaction>(
      "POST",
      "/crypto/transactions",
      crypto,
      201,
    );
    const edited = await ws.contributor.json<CryptoTransaction>(
      "PUT",
      `/crypto/transactions/${bought.id}`,
      { ...crypto, price: 200 },
    );
    const more = await ws.contributor.json<DepositTransaction>(
      "POST",
      "/deposit/transactions",
      deposit,
      201,
    );
    expect(later.currency).toBe("UAH");
    expect(edited).toMatchObject({ price: 200, currency: "EUR" });
    expect(more.currency).toBe("EUR");
  });
});

describe("exchange rates", () => {
  test("nothing until fetched; anyone fetches, and an hour later again", async () => {
    const source = fakePrices({}, { EUR: 100_000, UAH: 4_400_000 });
    const clock = fakeClock();
    const ws = await setupWorkspace(db, {
      prices: source.source,
      now: clock.now,
    });
    expect(
      await ws.viewer.json<ExchangeRates>("GET", "/currencies/rates"),
    ).toEqual({ rates: {}, fetchedAt: null });

    const fetched = await ws.viewer.json<ExchangeRates>(
      "POST",
      "/currencies/rates",
    );
    expect(fetched).toEqual({
      rates: { EUR: 100_000, UAH: 4_400_000 },
      fetchedAt: "2026-03-15T12:00:00.000Z",
    });
    expect(await ws.other.json("GET", "/currencies/rates")).toEqual(fetched);

    clock.advance(59 * 60_000);
    await ws.contributor.json("POST", "/currencies/rates");
    expect(source.rateCalls).toBe(1);
    clock.advance(60_000);
    const later = await ws.contributor.json<ExchangeRates>(
      "POST",
      "/currencies/rates",
    );
    expect(source.rateCalls).toBe(2);
    expect(later.fetchedAt).toBe("2026-03-15T13:00:00.000Z");
  });
});
