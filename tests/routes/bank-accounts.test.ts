import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  BankAccount,
  BankTransfer,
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

/** A workspace with two bank accounts. */
async function withBanks() {
  const ws = await setupWorkspace(db);
  const add = (name: string) =>
    ws.admin.json<BankAccount>("POST", "/expenses/banks", { name }, 201);
  return {
    ...ws,
    sparkasse: await add(" Sparkasse "),
    revolut: await add("Revolut"),
  };
}

/** Accounts by name, so tests do not hang on accounts made in the same millisecond. */
const byName = (accounts: BankAccount[]) =>
  accounts.toSorted((a, b) => a.name.localeCompare(b.name));

const entry = (groupId: string, over: object = {}) => ({
  groupId,
  categoryId: "groceries",
  date: "2026-01-01",
  amountCents: 1234,
  ...over,
});

/** A transfer side: "cash", "crypto", "deposit" or a bank account's id. */
const side = (place: string) =>
  ["cash", "crypto", "deposit"].includes(place)
    ? { side: place, accountId: null }
    : { side: "bank", accountId: place };

const transfer = (
  groupId: string,
  from: string,
  to: string,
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

describe("bank accounts", () => {
  test("the admin adds, renames and lists them; everyone reads them", async () => {
    const ws = await withBanks();

    expect(ws.sparkasse).toEqual({
      id: expect.any(String),
      name: "Sparkasse",
      currency: "EUR",
      inUse: false,
    });
    const renamed = await ws.admin.json<BankAccount>(
      "PUT",
      `/expenses/banks/${ws.revolut.id}`,
      { name: "Revolut Family" },
    );
    expect(renamed).toEqual({ ...ws.revolut, name: "Revolut Family" });
    // Keeping its own name is fine.
    await ws.admin.json("PUT", `/expenses/banks/${ws.sparkasse.id}`, {
      name: "sparkasse",
    });
    expect(
      byName(await ws.viewer.json<BankAccount[]>("GET", "/expenses/banks")),
    ).toEqual([
      { ...ws.revolut, name: "Revolut Family" },
      { ...ws.sparkasse, name: "sparkasse" },
    ]);
  });

  test("names are unique; only the admin changes accounts", async () => {
    const ws = await withBanks();

    const taken = await ws.admin.request("POST", "/expenses/banks", {
      name: "SPARKASSE",
    });
    expect(taken.status).toBe(400);
    expect(await codeOf(taken)).toBe("errors.bankAccountNameTaken");
    expect(
      await codeOf(
        await ws.admin.request("PUT", `/expenses/banks/${ws.revolut.id}`, {
          name: "Sparkasse",
        }),
      ),
    ).toBe("errors.bankAccountNameTaken");
    expect(
      await codeOf(await ws.admin.request("POST", "/expenses/banks", {})),
    ).toBe("errors.name");
    expect(
      (
        await ws.contributor.request("POST", "/expenses/banks", {
          name: "N26",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await ws.contributor.request(
          "DELETE",
          `/expenses/banks/${ws.revolut.id}`,
        )
      ).status,
    ).toBe(403);
    const missing = await ws.admin.request(
      "DELETE",
      `/expenses/banks/${crypto.randomUUID()}`,
    );
    expect(missing.status).toBe(404);
    expect(await codeOf(missing)).toBe("errors.bankAccountNotFound");
  });

  test("an account with records cannot be deleted", async () => {
    const ws = await withBanks();
    const spent = await ws.contributor.json<ExpenseEntry>(
      "POST",
      "/expenses/entries",
      entry(ws.g1.id, { source: "bank", bankAccountId: ws.sparkasse.id }),
      201,
    );
    expect(spent.bankAccountId).toBe(ws.sparkasse.id);

    const blocked = await ws.admin.request(
      "DELETE",
      `/expenses/banks/${ws.sparkasse.id}`,
    );
    expect(blocked.status).toBe(400);
    expect(await codeOf(blocked)).toBe("errors.bankAccountInUse");
    expect(
      byName(await ws.viewer.json<BankAccount[]>("GET", "/expenses/banks")).map(
        (a) => a.inUse,
      ),
    ).toEqual([false, true]);

    // Once the record is gone, so can the account be.
    await ws.contributor.request("DELETE", `/expenses/entries/${spent.id}`);
    expect(
      (await ws.admin.request("DELETE", `/expenses/banks/${ws.sparkasse.id}`))
        .status,
    ).toBe(204);
    expect(
      await ws.viewer.json<BankAccount[]>("GET", "/expenses/banks"),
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
        bankAccountId: ws.sparkasse.id,
        startDate: "2026-03-28",
        intervalMonths: 1,
      },
      201,
    );
    expect(planned.bankAccountId).toBe(ws.sparkasse.id);
    const [next] = await ws.viewer.json<UpcomingPayment[]>(
      "GET",
      "/expenses/planned/upcoming?from=2026-03-01&to=2026-03-31",
    );
    expect(next!.bankAccountId).toBe(ws.sparkasse.id);

    await ws.contributor.json(
      "POST",
      "/expenses/transfers",
      transfer(ws.g1.id, ws.sparkasse.id, ws.revolut.id),
      201,
    );
    expect(
      (await ws.admin.json<BankAccount[]>("GET", "/expenses/banks")).every(
        (a) => a.inUse,
      ),
    ).toBe(true);
  });

  test("bank money needs one of the workspace's accounts; cash drops it", async () => {
    const ws = await withBanks();
    const elsewhere = await withBanks();

    const cases: [object, string][] = [
      [{}, "errors.bankAccount"],
      [{ source: "bank", bankAccountId: null }, "errors.bankAccount"],
      [{ source: "bank", bankAccountId: "nope" }, "errors.bankAccount"],
      [
        { source: "bank", bankAccountId: elsewhere.sparkasse.id },
        "errors.bankAccount",
      ],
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

    // Without a source, the money came from the bank.
    await ws.contributor.json(
      "POST",
      "/expenses/entries",
      entry(ws.g1.id, { bankAccountId: ws.sparkasse.id }),
      201,
    );
    const cash = await ws.contributor.json<ExpenseEntry>(
      "POST",
      "/expenses/entries",
      entry(ws.g1.id, { source: "cash", bankAccountId: ws.sparkasse.id }),
      201,
    );
    expect(cash).toMatchObject({ source: "cash", bankAccountId: null });
  });
});

describe("bank transfers", () => {
  test("users move money between accounts in their groups", async () => {
    const ws = await withBanks();

    const created = await ws.contributor.json<BankTransfer>(
      "POST",
      "/expenses/transfers",
      transfer(ws.g1.id, ws.sparkasse.id, ws.revolut.id, {
        note: " Pocket money ",
      }),
      201,
    );
    await ws.other.json(
      "POST",
      "/expenses/transfers",
      transfer(ws.g2.id, ws.revolut.id, ws.sparkasse.id),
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
          transfer(ws.g1.id, ws.sparkasse.id, ws.revolut.id),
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
      // Cash to cash, or crypto to crypto, moves nothing.
      [
        { fromSide: "cash", fromAccountId: null, toSide: "cash" },
        "errors.sameTransferSide",
      ],
      [{ fromSide: "crypto", toSide: "crypto" }, "errors.sameTransferSide"],
      [{ fromSide: "deposit", toSide: "deposit" }, "errors.sameTransferSide"],
      [{ fromSide: "card" }, "errors.transferSide"],
      [{ fromAccountId: null }, "errors.bankAccount"],
      [{ toAccountId: undefined }, "errors.bankAccount"],
      [{ fromAccountId: "nope" }, "errors.bankAccount"],
      [{ toAccountId: elsewhere.revolut.id }, "errors.bankAccount"],
      [{ amountCents: 0 }, "errors.amount"],
      [{ groupId: ws.g2.id }, "errors.group"],
    ];
    for (const [over, code] of cases) {
      const res = await ws.contributor.request(
        "POST",
        "/expenses/transfers",
        transfer(ws.g1.id, sparkasse.id, revolut.id, over),
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
  });

  test("money moves between banks, cash and crypto in any direction", async () => {
    const ws = await withBanks();

    const withdrawal = await ws.contributor.json<BankTransfer>(
      "POST",
      "/expenses/transfers",
      transfer(ws.g1.id, ws.sparkasse.id, "cash", { amountCents: 20000 }),
      201,
    );
    const toCrypto = await ws.contributor.json<BankTransfer>(
      "PUT",
      `/expenses/transfers/${withdrawal.id}`,
      transfer(ws.g1.id, ws.sparkasse.id, "crypto"),
    );
    const payout = await ws.contributor.json<BankTransfer>(
      "PUT",
      `/expenses/transfers/${withdrawal.id}`,
      transfer(ws.g1.id, "crypto", "cash"),
    );
    // Only a bank side keeps its account, whatever the body says.
    const deposit = await ws.contributor.json<BankTransfer>(
      "PUT",
      `/expenses/transfers/${withdrawal.id}`,
      transfer(ws.g1.id, "cash", ws.revolut.id, {
        fromAccountId: ws.sparkasse.id,
      }),
    );

    expect(withdrawal).toMatchObject({
      fromSide: "bank",
      fromAccountId: ws.sparkasse.id,
      toSide: "cash",
      toAccountId: null,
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
      toAccountId: null,
    });
    const intoDeposit = await ws.contributor.json<BankTransfer>(
      "POST",
      "/expenses/transfers",
      transfer(ws.g1.id, ws.revolut.id, "deposit"),
      201,
    );
    expect(intoDeposit).toMatchObject({
      fromSide: "bank",
      fromAccountId: ws.revolut.id,
      toSide: "deposit",
      toAccountId: null,
    });
    expect(deposit).toMatchObject({
      fromSide: "cash",
      fromAccountId: null,
      toSide: "bank",
      toAccountId: ws.revolut.id,
    });
    // Only the bank side keeps its account from being deleted.
    expect(
      byName(await ws.admin.json<BankAccount[]>("GET", "/expenses/banks")).map(
        (a) => a.inUse,
      ),
    ).toEqual([true, false]);
  });

  test("edits and deletes visible transfers; others are not found", async () => {
    const ws = await withBanks();
    const created = await ws.contributor.json<BankTransfer>(
      "POST",
      "/expenses/transfers",
      transfer(ws.g1.id, ws.sparkasse.id, ws.revolut.id),
      201,
    );

    const edited = await ws.contributor.json<BankTransfer>(
      "PUT",
      `/expenses/transfers/${created.id}`,
      transfer(ws.g1.id, ws.revolut.id, ws.sparkasse.id, { amountCents: 1 }),
    );
    expect(edited).toMatchObject({
      fromAccountId: ws.revolut.id,
      toAccountId: ws.sparkasse.id,
      amountCents: 1,
      userId: ws.users.contributor.id,
    });
    const moved = await ws.admin.json<BankTransfer>(
      "PUT",
      `/expenses/transfers/${created.id}`,
      transfer(ws.g1.id, ws.revolut.id, ws.sparkasse.id, {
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
