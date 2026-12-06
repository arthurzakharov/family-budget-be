import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  Account,
  BankTransfer,
  CurrencyCode,
  ErrorResponse,
  ExpenseEntry,
  PlannedPayment,
  UpcomingPayment,
} from "@/types/responses";
import { setupWorkspace } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

/**
 * A workspace with the hryvnia turned on, a bank account in euros and one in
 * hryvnias, and cash in euros (`cash`) and in hryvnias.
 */
async function withCurrencies() {
  const ws = await setupWorkspace(db);
  await ws.admin.json("PUT", "/currencies", { enabled: ["UAH"] });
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
  test("the euro is always on; the admin turns on others", async () => {
    const ws = await setupWorkspace(db);
    expect(await ws.viewer.json("GET", "/currencies")).toEqual(["EUR"]);

    // In list order, once each, and never without the euro.
    const saved = await ws.admin.json<CurrencyCode[]>("PUT", "/currencies", {
      enabled: ["UAH", "USD", "UAH"],
    });
    expect(saved).toEqual(["EUR", "USD", "UAH"]);
    expect(await ws.viewer.json("GET", "/currencies")).toEqual(saved);

    expect(
      (await ws.contributor.request("PUT", "/currencies", { enabled: [] }))
        .status,
    ).toBe(403);
    expect(
      await codeOf(
        await ws.admin.request("PUT", "/currencies", { enabled: ["XYZ"] }),
      ),
    ).toBe("errors.currency");
  });

  test("an account gets its currency once; renaming keeps it", async () => {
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
      entry(ws.g1.id, { source: "cash", accountId: ws.cashUah.id }),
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

    // Accounts keep their currency after the admin turns it off.
    await ws.admin.json("PUT", "/currencies", { enabled: [] });
    const kept = await ws.contributor.json<ExpenseEntry>(
      "PUT",
      `/expenses/entries/${cash.id}`,
      entry(ws.g1.id, {
        source: "cash",
        accountId: ws.cashUah.id,
        amountCents: 1,
      }),
    );
    expect(kept).toMatchObject({ currency: "UAH", amountCents: 1 });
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

    const withdrawal = await ws.contributor.json<BankTransfer>(
      "POST",
      "/expenses/transfers",
      transfer({}),
      201,
    );
    expect(withdrawal.currency).toBe("UAH");
    // Without an account, the body picks one of the currencies that are on.
    const cryptoToDeposit = await ws.contributor.json<BankTransfer>(
      "PUT",
      `/expenses/transfers/${withdrawal.id}`,
      transfer({
        fromSide: "crypto",
        toSide: "deposit",
        currency: "UAH",
      }),
    );
    expect(cryptoToDeposit).toMatchObject({
      fromAccountId: null,
      toAccountId: null,
      currency: "UAH",
    });

    // Exchanging currencies waits for exchange rates.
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

    // A record keeps its currency after the admin turns it off; new ones cannot use it.
    await ws.admin.json("PUT", "/currencies", { enabled: [] });
    const noAccounts = {
      fromSide: "crypto",
      toSide: "deposit",
      currency: "UAH",
    };
    const kept = await ws.contributor.json<BankTransfer>(
      "PUT",
      `/expenses/transfers/${withdrawal.id}`,
      transfer({ ...noAccounts, amountCents: 1 }),
    );
    expect(kept).toMatchObject({ currency: "UAH", amountCents: 1 });
    for (const currency of ["UAH", "USD"]) {
      expect(
        await codeOf(
          await ws.contributor.request(
            "POST",
            "/expenses/transfers",
            transfer({ ...noAccounts, currency }),
          ),
        ),
      ).toBe("errors.currency");
    }
  });
});
