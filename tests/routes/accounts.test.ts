import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  Account,
  Transfer,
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

/** A workspace with two bank accounts, besides its cash account. */
async function withBanks() {
  const ws = await setupWorkspace(db);
  const add = (name: string) =>
    ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name, kind: "bank" },
      201,
    );
  return {
    ...ws,
    sparkasse: await add(" Sparkasse "),
    revolut: await add("Revolut"),
  };
}

/** Accounts by name, so tests do not hang on accounts made in the same millisecond. */
const byName = (accounts: Account[]) =>
  accounts.toSorted((a, b) => a.name.localeCompare(b.name));

const entry = (groupId: string, over: object = {}) => ({
  groupId,
  categoryId: "groceries",
  date: "2026-01-01",
  amountCents: 1234,
  ...over,
});

/** A transfer side: "crypto", "deposit" or an account. */
const side = (place: string | Account) =>
  typeof place === "string"
    ? { side: place, accountId: null }
    : { side: place.kind, accountId: place.id };

const transfer = (
  groupId: string,
  from: string | Account,
  to: string | Account,
  over: object = {},
) => ({
  groupId,
  date: "2026-02-01",
  fromSide: side(from).side,
  fromAccountId: side(from).accountId,
  toSide: side(to).side,
  toAccountId: side(to).accountId,
  amountCents: 50000,
  ...over,
});

describe("accounts", () => {
  test("the admin adds, renames and lists them; everyone reads them", async () => {
    const ws = await withBanks();

    expect(ws.sparkasse).toEqual({
      id: expect.any(String),
      kind: "bank",
      name: "Sparkasse",
      currency: "EUR",
      iban: null,
      inUse: false,
    });
    expect(ws.cash).toEqual({
      id: expect.any(String),
      kind: "cash",
      name: "Cash",
      currency: "EUR",
      iban: null,
      inUse: false,
    });
    // Renaming keeps the kind.
    const renamed = await ws.admin.json<Account>(
      "PUT",
      `/expenses/accounts/${ws.revolut.id}`,
      { name: "Revolut Family", kind: "cash" },
    );
    expect(renamed).toEqual({ ...ws.revolut, name: "Revolut Family" });
    // Keeping its own name is fine.
    await ws.admin.json("PUT", `/expenses/accounts/${ws.sparkasse.id}`, {
      name: "sparkasse",
    });
    expect(
      byName(await ws.viewer.json<Account[]>("GET", "/expenses/accounts")),
    ).toEqual([
      ws.cash,
      { ...ws.revolut, name: "Revolut Family" },
      { ...ws.sparkasse, name: "sparkasse" },
    ]);
  });

  test("names are unique across kinds; only the admin changes accounts", async () => {
    const ws = await withBanks();

    const taken = await ws.admin.request("POST", "/expenses/accounts", {
      name: "SPARKASSE",
      kind: "bank",
    });
    expect(taken.status).toBe(400);
    expect(await codeOf(taken)).toBe("errors.accountNameTaken");
    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/accounts", {
          name: "cash",
          kind: "cash",
        }),
      ),
    ).toBe("errors.accountNameTaken");
    expect(
      await codeOf(
        await ws.admin.request("PUT", `/expenses/accounts/${ws.revolut.id}`, {
          name: "Sparkasse",
        }),
      ),
    ).toBe("errors.accountNameTaken");
    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/accounts", { kind: "bank" }),
      ),
    ).toBe("errors.name");
    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/accounts", { name: "N26" }),
      ),
    ).toBe("errors.accountKind");
    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/accounts", {
          name: "N26",
          kind: "crypto",
        }),
      ),
    ).toBe("errors.accountKind");
    expect(
      (
        await ws.contributor.request("POST", "/expenses/accounts", {
          name: "N26",
          kind: "bank",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await ws.contributor.request(
          "DELETE",
          `/expenses/accounts/${ws.revolut.id}`,
        )
      ).status,
    ).toBe(403);
    const missing = await ws.admin.request(
      "DELETE",
      `/expenses/accounts/${crypto.randomUUID()}`,
    );
    expect(missing.status).toBe(404);
    expect(await codeOf(missing)).toBe("errors.accountNotFound");
  });

  test("an account keeps its IBAN, unique in the workspace", async () => {
    const ws = await withBanks();
    const n26 = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "N26", kind: "bank", iban: "de89 3704 0044 0532 0130 00" },
      201,
    );
    const url = `/expenses/accounts/${n26.id}`;

    expect(n26.iban).toBe("DE89370400440532013000");
    // Renaming without it keeps it; null or "" takes it away.
    expect(
      await ws.admin.json<Account>("PUT", url, { name: "N26 Joint" }),
    ).toMatchObject({ name: "N26 Joint", iban: "DE89370400440532013000" });
    expect(
      await ws.admin.json<Account>("PUT", url, { name: "N26", iban: "" }),
    ).toMatchObject({ iban: null });
    expect(
      await ws.admin.json<Account>(
        "PUT",
        `/expenses/accounts/${ws.revolut.id}`,
        {
          name: "Revolut",
          iban: "DE89370400440532013000",
        },
      ),
    ).toMatchObject({ iban: "DE89370400440532013000" });

    for (const [body, code] of [
      [
        { name: "N26", iban: "DE89 3704 0044 0532 0130 00" },
        "errors.ibanTaken",
      ],
      [{ name: "N26", iban: "DE88370400440532013000" }, "errors.iban"],
      [{ name: "N26", iban: 42 }, "errors.iban"],
    ] as const) {
      const res = await ws.admin.request("PUT", url, body);
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
    expect(
      await codeOf(
        await ws.admin.request("POST", "/expenses/accounts", {
          name: "Other",
          kind: "bank",
          iban: "DE89370400440532013000",
        }),
      ),
    ).toBe("errors.ibanTaken");
  });

  test("an account with records cannot be deleted", async () => {
    const ws = await withBanks();
    const spent = await ws.contributor.json<ExpenseEntry>(
      "POST",
      "/expenses/entries",
      entry(ws.g1.id, { source: "bank", accountId: ws.sparkasse.id }),
      201,
    );
    expect(spent.accountId).toBe(ws.sparkasse.id);

    const blocked = await ws.admin.request(
      "DELETE",
      `/expenses/accounts/${ws.sparkasse.id}`,
    );
    expect(blocked.status).toBe(400);
    expect(await codeOf(blocked)).toBe("errors.accountInUse");
    expect(
      byName(await ws.viewer.json<Account[]>("GET", "/expenses/accounts")).map(
        (a) => a.inUse,
      ),
    ).toEqual([false, false, true]);

    // Once the record is gone, so can the account be.
    await ws.contributor.request("DELETE", `/expenses/entries/${spent.id}`);
    expect(
      (
        await ws.admin.request(
          "DELETE",
          `/expenses/accounts/${ws.sparkasse.id}`,
        )
      ).status,
    ).toBe(204);
    expect(
      (await ws.admin.request("DELETE", `/expenses/accounts/${ws.cash.id}`))
        .status,
    ).toBe(204);
    expect(
      await ws.viewer.json<Account[]>("GET", "/expenses/accounts"),
    ).toEqual([ws.revolut]);
  });

  test("planned payments and transfers keep their accounts too", async () => {
    const ws = await withBanks();
    const planned = await ws.contributor.json<PlannedPayment>(
      "POST",
      "/expenses/planned",
      {
        groupId: ws.g1.id,
        categoryId: "salary",
        amountCents: 300000,
        fixedAmount: true,
        source: "bank",
        accountId: ws.sparkasse.id,
        startDate: "2026-03-28",
        intervalMonths: 1,
      },
      201,
    );
    expect(planned.accountId).toBe(ws.sparkasse.id);
    const [next] = await ws.viewer.json<UpcomingPayment[]>(
      "GET",
      "/expenses/planned/upcoming?from=2026-03-01&to=2026-03-31",
    );
    expect(next!.accountId).toBe(ws.sparkasse.id);

    await ws.contributor.json(
      "POST",
      "/expenses/transfers",
      transfer(ws.g1.id, ws.cash, ws.revolut),
      201,
    );
    expect(
      (await ws.admin.json<Account[]>("GET", "/expenses/accounts")).every(
        (a) => a.inUse,
      ),
    ).toBe(true);
  });

  test("money needs one of the workspace's accounts, of its kind", async () => {
    const ws = await withBanks();
    const elsewhere = await withBanks();

    const cases: [object, string][] = [
      [{}, "errors.account"],
      [{ source: "cash", accountId: null }, "errors.account"],
      [{ source: "bank", accountId: "nope" }, "errors.account"],
      [{ source: "bank", accountId: elsewhere.sparkasse.id }, "errors.account"],
      [{ source: "cash", accountId: ws.sparkasse.id }, "errors.accountKind"],
      // Without a source, the money came from the bank.
      [{ accountId: ws.cash.id }, "errors.accountKind"],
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

    const byBank = await ws.contributor.json<ExpenseEntry>(
      "POST",
      "/expenses/entries",
      entry(ws.g1.id, { accountId: ws.sparkasse.id }),
      201,
    );
    expect(byBank).toMatchObject({
      source: "bank",
      accountId: ws.sparkasse.id,
    });
    const byCash = await ws.contributor.json<ExpenseEntry>(
      "POST",
      "/expenses/entries",
      entry(ws.g1.id, {
        source: "cash",
        accountId: ws.cash.id,
        allowDuplicate: true,
      }),
      201,
    );
    expect(byCash).toMatchObject({ source: "cash", accountId: ws.cash.id });
  });
});

describe("transfers", () => {
  test("users move money between accounts in their groups", async () => {
    const ws = await withBanks();

    const created = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      transfer(ws.g1.id, ws.sparkasse, ws.revolut, {
        note: " Pocket money ",
      }),
      201,
    );
    await ws.other.json(
      "POST",
      "/expenses/transfers",
      transfer(ws.g2.id, ws.revolut, ws.sparkasse),
      201,
    );

    expect(created).toEqual({
      id: expect.any(String),
      userId: ws.users.contributor.id,
      groupId: ws.g1.id,
      date: "2026-02-01",
      fromSide: "bank",
      fromAccountId: ws.sparkasse.id,
      toSide: "bank",
      toAccountId: ws.revolut.id,
      amountCents: 50000,
      currency: "EUR",
      note: "Pocket money",
    });
    expect(await ws.viewer.json("GET", "/expenses/transfers")).toEqual([
      created,
    ]);
    expect(
      await ws.admin.json<unknown[]>("GET", "/expenses/transfers"),
    ).toHaveLength(2);
    expect(
      (
        await ws.viewer.request(
          "POST",
          "/expenses/transfers",
          transfer(ws.g1.id, ws.sparkasse, ws.revolut),
        )
      ).status,
    ).toBe(403);
  });

  test("validates the body with translation keys", async () => {
    const ws = await withBanks();
    const elsewhere = await withBanks();
    const { sparkasse, revolut } = ws;

    const cases: [object, string][] = [
      [{ toAccountId: sparkasse.id }, "errors.sameTransferSide"],
      // Crypto to crypto, or deposit to deposit, moves nothing.
      [
        { fromSide: "crypto", fromAccountId: null, toSide: "crypto" },
        "errors.sameTransferSide",
      ],
      [
        { fromSide: "deposit", fromAccountId: null, toSide: "deposit" },
        "errors.sameTransferSide",
      ],
      [{ fromSide: "card" }, "errors.transferSide"],
      [{ fromAccountId: null }, "errors.account"],
      [{ toAccountId: undefined }, "errors.account"],
      [{ fromAccountId: "nope" }, "errors.account"],
      [{ toAccountId: elsewhere.revolut.id }, "errors.account"],
      [{ fromSide: "cash" }, "errors.accountKind"],
      [{ toAccountId: ws.cash.id }, "errors.accountKind"],
      [{ amountCents: 0 }, "errors.amount"],
      [{ groupId: ws.g2.id }, "errors.group"],
    ];
    for (const [over, code] of cases) {
      const res = await ws.contributor.request(
        "POST",
        "/expenses/transfers",
        transfer(ws.g1.id, sparkasse, revolut, over),
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
  });

  test("money moves between banks, cash, crypto and the deposit in any direction", async () => {
    const ws = await withBanks();

    const withdrawal = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      transfer(ws.g1.id, ws.sparkasse, ws.cash, { amountCents: 20000 }),
      201,
    );
    const toCrypto = await ws.contributor.json<Transfer>(
      "PUT",
      `/expenses/transfers/${withdrawal.id}`,
      transfer(ws.g1.id, ws.sparkasse, "crypto"),
    );
    // Only a bank or cash side keeps its account, whatever the body says.
    const payout = await ws.contributor.json<Transfer>(
      "PUT",
      `/expenses/transfers/${withdrawal.id}`,
      transfer(ws.g1.id, "crypto", ws.cash, {
        fromAccountId: ws.sparkasse.id,
      }),
    );
    const intoDeposit = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      transfer(ws.g1.id, ws.revolut, "deposit"),
      201,
    );

    expect(withdrawal).toMatchObject({
      fromSide: "bank",
      fromAccountId: ws.sparkasse.id,
      toSide: "cash",
      toAccountId: ws.cash.id,
      amountCents: 20000,
    });
    expect(toCrypto).toMatchObject({
      fromSide: "bank",
      fromAccountId: ws.sparkasse.id,
      toSide: "crypto",
      toAccountId: null,
    });
    expect(payout).toMatchObject({
      fromSide: "crypto",
      fromAccountId: null,
      toSide: "cash",
      toAccountId: ws.cash.id,
    });
    expect(intoDeposit).toMatchObject({
      fromSide: "bank",
      fromAccountId: ws.revolut.id,
      toSide: "deposit",
      toAccountId: null,
    });
    // Cash and Revolut are used now; Sparkasse no longer is.
    expect(
      byName(await ws.admin.json<Account[]>("GET", "/expenses/accounts")).map(
        (a) => a.inUse,
      ),
    ).toEqual([true, true, false]);
  });

  test("edits and deletes visible transfers; others are not found", async () => {
    const ws = await withBanks();
    const created = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      transfer(ws.g1.id, ws.sparkasse, ws.revolut),
      201,
    );

    const edited = await ws.contributor.json<Transfer>(
      "PUT",
      `/expenses/transfers/${created.id}`,
      transfer(ws.g1.id, ws.revolut, ws.sparkasse, { amountCents: 1 }),
    );
    expect(edited).toMatchObject({
      fromAccountId: ws.revolut.id,
      toAccountId: ws.sparkasse.id,
      amountCents: 1,
      userId: ws.users.contributor.id,
    });
    const moved = await ws.admin.json<Transfer>(
      "PUT",
      `/expenses/transfers/${created.id}`,
      transfer(ws.g1.id, ws.revolut, ws.sparkasse, {
        userId: ws.users.viewer.id,
      }),
    );
    expect(moved.userId).toBe(ws.users.viewer.id);

    const hidden = await ws.other.request(
      "DELETE",
      `/expenses/transfers/${created.id}`,
    );
    expect(hidden.status).toBe(404);
    expect(await codeOf(hidden)).toBe("errors.recordNotFound");
    expect(
      (await ws.other.request("PUT", "/expenses/transfers/nope", {})).status,
    ).toBe(400);
    expect(
      (
        await ws.contributor.request(
          "DELETE",
          `/expenses/transfers/${created.id}`,
        )
      ).status,
    ).toBe(204);
    expect(await ws.contributor.json("GET", "/expenses/transfers")).toEqual([]);
  });
});
