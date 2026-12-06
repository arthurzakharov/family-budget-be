import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  BankAccount,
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

/** A workspace with the hryvnia turned on and a bank account in euros and one in hryvnias. */
async function withCurrencies() {
  const ws = await setupWorkspace(db);
  await ws.admin.json("PUT", "/currencies", { enabled: ["UAH"] });
  const add = (name: string, currency?: string) =>
    ws.admin.json<BankAccount>(
      "POST",
      "/expenses/banks",
      { name, currency },
      201,
    );
  return { ...ws, eur: await add("Sparkasse"), uah: await add("Mono", "UAH") };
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

  test("a bank account gets its currency once; renaming keeps it", async () => {
    const ws = await withCurrencies();
    expect(ws.eur.currency).toBe("EUR");
    expect(ws.uah.currency).toBe("UAH");

    const renamed = await ws.admin.json<BankAccount>(
      "PUT",
      `/expenses/banks/${ws.uah.id}`,
      { name: "Monobank", currency: "EUR" },
    );
    expect(renamed).toMatchObject({ name: "Monobank", currency: "UAH" });

    // Only currencies that are on.
    const off = await ws.admin.request("POST", "/expenses/banks", {
      name: "Chase",
      currency: "USD",
    });
    expect(off.status).toBe(400);
    expect(await codeOf(off)).toBe("errors.currency");
  });

  test("bank money is in its account's currency; cash in any that is on", async () => {
    const ws = await withCurrencies();

    const byBank = await ws.contributor.json<ExpenseEntry>(
      "POST",
      "/expenses/entries",
      entry(ws.g1.id, { bankAccountId: ws.uah.id }),
      201,
    );
    expect(byBank.currency).toBe("UAH");
    const cash = await ws.contributor.json<ExpenseEntry>(
      "POST",
      "/expenses/entries",
      entry(ws.g1.id, { source: "cash", currency: "UAH" }),
      201,
    );
    expect(cash.currency).toBe("UAH");

    const cases: [object, string][] = [
      [
        { bankAccountId: ws.eur.id, currency: "UAH" },
        "errors.currencyMismatch",
      ],
      [{ source: "cash", currency: "USD" }, "errors.currency"],
      [{ source: "cash", currency: "XYZ" }, "errors.currency"],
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

    // A record keeps its currency after the admin turns it off.
    await ws.admin.json("PUT", "/currencies", { enabled: [] });
    const kept = await ws.contributor.json<ExpenseEntry>(
      "PUT",
      `/expenses/entries/${cash.id}`,
      entry(ws.g1.id, { source: "cash", currency: "UAH", amountCents: 1 }),
    );
    expect(kept).toMatchObject({ currency: "UAH", amountCents: 1 });
    expect(
      await codeOf(
        await ws.contributor.request(
          "POST",
          "/expenses/entries",
          entry(ws.g1.id, { source: "cash", currency: "UAH" }),
        ),
      ),
    ).toBe("errors.currency");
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
        bankAccountId: ws.uah.id,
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
        currency: "UAH",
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
    const cashToCrypto = await ws.contributor.json<BankTransfer>(
      "PUT",
      `/expenses/transfers/${withdrawal.id}`,
      transfer({ fromSide: "cash", toSide: "crypto", currency: "UAH" }),
    );
    expect(cashToCrypto.currency).toBe("UAH");

    // Exchanging currencies waits for exchange rates.
    const exchange = await ws.contributor.request(
      "POST",
      "/expenses/transfers",
      transfer({ toSide: "bank", toAccountId: ws.eur.id }),
    );
    expect(exchange.status).toBe(400);
    expect(await codeOf(exchange)).toBe("errors.currencyMismatch");
  });
});
