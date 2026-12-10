import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  Account,
  Transaction,
  ErrorResponse,
  PlannedPayment,
  UpcomingPayment,
} from "@/types/responses";
import { setupWorkspace, sides } from "@tests/helpers/api";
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

/** A transfer side: an account's everyday money, `[account, purpose]`, or `null` (the outside world). */
type Side = Account | [Account, string] | null;

const side = (place: Side) =>
  place === null
    ? { accountId: null, purpose: null }
    : Array.isArray(place)
      ? { accountId: place[0].id, purpose: place[1] }
      : { accountId: place.id, purpose: "current" };

const transfer = (
  groupId: string,
  from: Side,
  to: Side,
  over: object = {},
) => ({
  groupId,
  date: "2026-02-01",
  fromAccountId: side(from).accountId,
  fromPurpose: side(from).purpose,
  toAccountId: side(to).accountId,
  toPurpose: side(to).purpose,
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
      debitIban: null,
      purposes: ["current"],
      openingBalanceCents: 0,
      openingDate: null,
      balanceCents: 0,
      iconVersion: null,
      inUse: false,
    });
    expect(ws.cash).toEqual({
      id: expect.any(String),
      kind: "cash",
      name: "Cash",
      currency: "EUR",
      iban: null,
      debitIban: null,
      purposes: ["current"],
      openingBalanceCents: 0,
      openingDate: null,
      balanceCents: 0,
      iconVersion: null,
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

  test("a balance is the opening balance plus the records after its day", async () => {
    const ws = await withBanks();
    const url = `/expenses/accounts/${ws.sparkasse.id}`;
    // Everyone sees the same balance, whichever groups they are in.
    const balance = async () =>
      (await ws.viewer.json<Account[]>("GET", "/expenses/accounts")).find(
        (a) => a.id === ws.sparkasse.id,
      )!.balanceCents;
    const add = (date: string, categoryId: string, amountCents: number) =>
      ws.contributor.json(
        "POST",
        "/transactions",
        entry(ws.g1.id, {
          date,
          categoryId,
          amountCents,
          ...sides(
            categoryId === "salary" ? "income" : "expense",
            ws.sparkasse.id,
          ),
        }),
        201,
      );
    // Before, on and after the opening day; another group's record counts too.
    await add("2026-11-01", "groceries", 10000);
    await add("2026-11-02", "groceries", 5000);
    await add("2026-11-03", "salary", 200000);
    await add("2026-11-04", "groceries", 1234);
    await ws.other.json(
      "POST",
      "/transactions",
      transfer(ws.g2.id, ws.sparkasse, ws.revolut, {
        date: "2026-11-05",
        amountCents: 30000,
      }),
      201,
    );
    await ws.other.json(
      "POST",
      "/transactions",
      transfer(ws.g2.id, ws.revolut, ws.sparkasse, {
        date: "2026-11-06",
        amountCents: 700,
      }),
      201,
    );
    // Days to come do not count yet.
    await add("2999-01-01", "groceries", 99999);

    expect(await balance()).toBe(-10000 - 5000 + 200000 - 1234 - 30000 + 700);
    const edited = await ws.admin.json<Account>("PUT", url, {
      name: "Sparkasse",
      openingBalanceCents: 63219,
      openingDate: "2026-11-02",
    });
    expect(edited).toMatchObject({
      openingBalanceCents: 63219,
      openingDate: "2026-11-02",
      balanceCents: 63219 + 200000 - 1234 - 30000 + 700,
    });
    // Renaming keeps them; a null day counts every record again.
    await ws.admin.json("PUT", url, { name: "Sparkasse (Artur)" });
    expect(await balance()).toBe(edited.balanceCents);
    await ws.admin.json("PUT", url, { name: "Sparkasse", openingDate: null });
    expect(await balance()).toBe(
      63219 - 10000 - 5000 + 200000 - 1234 - 30000 + 700,
    );

    const n26 = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      {
        name: "N26",
        kind: "bank",
        openingBalanceCents: -2500,
        openingDate: "2026-12-01",
      },
      201,
    );
    expect(n26).toMatchObject({
      openingBalanceCents: -2500,
      openingDate: "2026-12-01",
      balanceCents: -2500,
    });
    for (const [body, code] of [
      [{ name: "N26", openingBalanceCents: 1.5 }, "errors.openingBalance"],
      [{ name: "N26", openingDate: "2026-13-01" }, "errors.openingDate"],
    ] as const) {
      const res = await ws.admin.request(
        "PUT",
        `/expenses/accounts/${n26.id}`,
        body,
      );
      expect(await codeOf(res)).toBe(code);
    }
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

  test("a bank account may keep a debit IBAN, which no other account may have", async () => {
    const ws = await withBanks();
    // Trade Republic collects savings plans from another IBAN than its own.
    const broker = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      {
        name: "Broker",
        kind: "bank",
        iban: "DE89370400440532013000",
        debitIban: "de83 1000 0000 4444 4444 44",
      },
      201,
    );
    expect(broker.debitIban).toBe("DE83100000004444444444");
    const url = `/expenses/accounts/${broker.id}`;
    // Editing without it keeps it; "" takes it away.
    expect(
      await ws.admin.json<Account>("PUT", url, { name: "Broker 2" }),
    ).toMatchObject({ debitIban: "DE83100000004444444444" });

    // Neither IBAN may be another account's IBAN or debit IBAN.
    for (const body of [
      { name: "Revolut", iban: "DE83100000004444444444" },
      { name: "Revolut", debitIban: "DE83100000004444444444" },
      { name: "Revolut", debitIban: "DE89370400440532013000" },
    ]) {
      const res = await ws.admin.request(
        "PUT",
        `/expenses/accounts/${ws.revolut.id}`,
        body,
      );
      expect(await codeOf(res)).toBe("errors.ibanTaken");
    }
    expect(
      await ws.admin.json<Account>("PUT", url, {
        name: "Broker",
        debitIban: "",
      }),
    ).toMatchObject({ debitIban: null });
  });

  test("the admin gives an account an icon; everyone fetches it", async () => {
    const ws = await withBanks();
    const url = `/expenses/accounts/${ws.sparkasse.id}/icon`;
    const PNG = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13,
    ]);
    const upload = (bytes: string | Uint8Array, name = "logo") => {
      const data = new FormData();
      data.append("file", new File([bytes], name));
      return ws.admin.request("PUT", url, data);
    };

    const withIcon = (await (await upload(PNG)).json()) as Account;
    expect(withIcon).toMatchObject({ id: ws.sparkasse.id, name: "Sparkasse" });
    expect(withIcon.iconVersion).toMatch(/^\d+$/);
    const listed = await ws.viewer.json<Account[]>("GET", "/expenses/accounts");
    expect(listed.find((a) => a.id === ws.sparkasse.id)!.iconVersion).toBe(
      withIcon.iconVersion,
    );
    const fetched = await ws.viewer.request("GET", url);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("Content-Type")).toBe("image/png");
    expect(fetched.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(PNG);

    // An SVG replaces it; the type comes from the bytes, not the name.
    const svg =
      '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>';
    const replaced = (await (await upload(svg, "logo.png")).json()) as Account;
    expect(replaced.iconVersion).not.toBeNull();
    expect(
      (await ws.viewer.request("GET", url)).headers.get("Content-Type"),
    ).toBe("image/svg+xml");

    for (const bytes of [
      "not an image",
      '<svg onload="alert(1)"/>',
      "<svg><script>alert(1)</script></svg>",
      "",
      new Uint8Array(256 * 1024 + 1),
    ]) {
      const res = await upload(bytes);
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe("errors.iconFile");
    }
    const data = new FormData();
    data.append("file", new File([PNG], "logo.png"));
    expect((await ws.contributor.request("PUT", url, data)).status).toBe(403);

    const removed = await ws.admin.json<Account>("DELETE", url);
    expect(removed.iconVersion).toBeNull();
    const gone = await ws.viewer.request("GET", url);
    expect(gone.status).toBe(404);
    expect(await codeOf(gone)).toBe("errors.iconNotFound");
    expect(
      (await ws.viewer.request("GET", "/expenses/accounts/nope/icon")).status,
    ).toBe(404);
  });

  test("an account with records cannot be deleted", async () => {
    const ws = await withBanks();
    const spent = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws.g1.id, sides("expense", ws.sparkasse.id)),
      201,
    );
    expect(spent.fromAccountId).toBe(ws.sparkasse.id);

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
    await ws.contributor.request("DELETE", `/transactions/${spent.id}`);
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
    // A salary marked as planned, then deleted: its planned payment stays.
    const salary = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      {
        groupId: ws.g1.id,
        categoryId: "salary",
        date: "2026-02-28",
        amountCents: 300000,
        plannedInterval: 1,
        ...sides("income", ws.sparkasse.id),
      },
      201,
    );
    await ws.contributor.request("DELETE", `/transactions/${salary.id}`);
    const [planned] = await ws.viewer.json<PlannedPayment[]>(
      "GET",
      "/expenses/planned",
    );
    expect(planned!.toAccountId).toBe(ws.sparkasse.id);
    const [next] = await ws.viewer.json<UpcomingPayment[]>(
      "GET",
      "/expenses/planned/upcoming?from=2026-03-01&to=2026-03-31",
    );
    expect(next!.toAccountId).toBe(ws.sparkasse.id);

    await ws.contributor.json(
      "POST",
      "/transactions",
      transfer(ws.g1.id, ws.cash, ws.revolut),
      201,
    );
    expect(
      (await ws.admin.json<Account[]>("GET", "/expenses/accounts")).every(
        (a) => a.inUse,
      ),
    ).toBe(true);
  });

  test("money needs one of the workspace's accounts, with the purpose", async () => {
    const ws = await withBanks();
    const elsewhere = await withBanks();

    const cases: [object, string][] = [
      [{}, "errors.account"],
      [sides("expense", "nope"), "errors.account"],
      [sides("income", elsewhere.sparkasse.id), "errors.account"],
      // Cash is everyday money only.
      [sides("expense", ws.cash.id, "deposit"), "errors.accountPurpose"],
      [
        { ...sides("expense", ws.cash.id), fromPurpose: null },
        "errors.accountPurpose",
      ],
    ];
    for (const [over, code] of cases) {
      const res = await ws.contributor.request(
        "POST",
        "/transactions",
        entry(ws.g1.id, over),
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }

    const byBank = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      entry(ws.g1.id, sides("expense", ws.sparkasse.id)),
      201,
    );
    expect(byBank).toMatchObject({
      kind: "expense",
      fromAccountId: ws.sparkasse.id,
      fromPurpose: "current",
      toAccountId: null,
    });
  });
});

describe("transfers", () => {
  test("users move money between accounts in their groups", async () => {
    const ws = await withBanks();

    const created = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      transfer(ws.g1.id, ws.sparkasse, ws.revolut, {
        note: " Pocket money ",
      }),
      201,
    );
    await ws.other.json(
      "POST",
      "/transactions",
      transfer(ws.g2.id, ws.revolut, ws.sparkasse),
      201,
    );

    expect(created).toEqual({
      id: expect.any(String),
      userId: ws.users.contributor.id,
      groupId: ws.g1.id,
      date: "2026-02-01",
      fromAccountId: ws.sparkasse.id,
      fromPurpose: "current",
      toAccountId: ws.revolut.id,
      toPurpose: "current",
      kind: "transfer",
      amountCents: 50000,
      currency: "EUR",
      note: "Pocket money",
      categoryId: null,
      placeId: null,
      plannedPaymentId: null,
      mandateReference: null,
      startedAt: "2026-02-01 12:00:00",
      completedAt: "2026-02-01 12:00:00",
      hasTime: false,
      pending: false,
    });
    expect(await ws.viewer.json("GET", "/transactions")).toEqual([created]);
    expect(await ws.admin.json<unknown[]>("GET", "/transactions")).toHaveLength(
      2,
    );
    expect(
      (
        await ws.viewer.request(
          "POST",
          "/transactions",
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
      // From the outside world to the outside world moves nothing.
      [{ fromAccountId: null, toAccountId: null }, "errors.account"],
      [{ fromPurpose: "card" }, "errors.accountPurpose"],
      [{ fromPurpose: null }, "errors.accountPurpose"],
      // Accounts hold only the purposes they are for.
      [{ toPurpose: "deposit" }, "errors.accountPurpose"],
      [{ fromAccountId: "nope" }, "errors.account"],
      [{ toAccountId: elsewhere.revolut.id }, "errors.account"],
      [{ amountCents: 0 }, "errors.amount"],
      [{ groupId: ws.g2.id }, "errors.group"],
    ];
    for (const [over, code] of cases) {
      const res = await ws.contributor.request(
        "POST",
        "/transactions",
        transfer(ws.g1.id, sparkasse, revolut, over),
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }
  });

  test("money moves between accounts' purposes and the outside world", async () => {
    const ws = await withBanks();
    // Trade Republic holds the deposit and ETFs, no everyday money.
    const tr = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "Trade Republic", kind: "bank", purposes: ["etf", "deposit"] },
      201,
    );
    expect(tr.purposes).toEqual(["deposit", "etf"]);

    const withdrawal = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      transfer(ws.g1.id, ws.sparkasse, ws.cash, { amountCents: 20000 }),
      201,
    );
    const toEtf = await ws.contributor.json<Transaction>(
      "PUT",
      `/transactions/${withdrawal.id}`,
      transfer(ws.g1.id, ws.sparkasse, [tr, "etf"]),
    );
    // The outside world keeps no purpose, whatever the body says: money from
    // it is income.
    const before = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      transfer(ws.g1.id, null, [tr, "deposit"], {
        fromPurpose: "current",
        categoryId: "investments",
      }),
      201,
    );
    const between = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      transfer(ws.g1.id, [tr, "deposit"], [tr, "etf"], {
        categoryId: "groceries",
        place: "Rewe",
      }),
      201,
    );

    expect(withdrawal).toMatchObject({
      fromAccountId: ws.sparkasse.id,
      fromPurpose: "current",
      toAccountId: ws.cash.id,
      toPurpose: "current",
      amountCents: 20000,
    });
    expect(toEtf).toMatchObject({
      fromAccountId: ws.sparkasse.id,
      toAccountId: tr.id,
      toPurpose: "etf",
    });
    expect(before).toMatchObject({
      kind: "income",
      fromAccountId: null,
      fromPurpose: null,
      toAccountId: tr.id,
      toPurpose: "deposit",
      categoryId: "investments",
    });
    // A transfer has neither category nor place, whatever the body says.
    expect(between).toMatchObject({
      kind: "transfer",
      fromPurpose: "deposit",
      toPurpose: "etf",
      categoryId: null,
      placeId: null,
    });
    for (const [body, code] of [
      [
        transfer(ws.g1.id, [tr, "current"], ws.sparkasse),
        "errors.accountPurpose",
      ],
      [
        transfer(ws.g1.id, [ws.cash, "etf"], ws.sparkasse),
        "errors.accountPurpose",
      ],
    ] as const) {
      const res = await ws.contributor.request("POST", "/transactions", body);
      expect(await codeOf(res)).toBe(code);
    }
    // Only everyday money is in a balance: what went to ETFs left Sparkasse,
    // but is not Trade Republic's balance.
    const balances = Object.fromEntries(
      (await ws.admin.json<Account[]>("GET", "/expenses/accounts")).map((a) => [
        a.name,
        a.balanceCents,
      ]),
    );
    expect(balances).toEqual({
      Cash: 0,
      Sparkasse: -50000,
      Revolut: 0,
      "Trade Republic": 0,
    });
  });

  test("an account keeps the purposes its records use", async () => {
    const ws = await withBanks();
    const url = `/expenses/accounts/${ws.revolut.id}`;
    const put = (purposes: unknown) =>
      ws.admin.request("PUT", url, { name: "Revolut", purposes });
    for (const [purposes, code] of [
      [[], "errors.accountPurposes"],
      [["stocks"], "errors.accountPurpose"],
    ] as const) {
      expect(await codeOf(await put(purposes))).toBe(code);
    }
    // Cash is everyday money only.
    const cash = await ws.admin.request(
      "PUT",
      `/expenses/accounts/${ws.cash.id}`,
      {
        name: "Cash",
        purposes: ["current", "etf"],
      },
    );
    expect(await codeOf(cash)).toBe("errors.accountPurposes");

    expect((await put(["current", "etf"])).status).toBe(200);
    await ws.contributor.json(
      "POST",
      "/transactions",
      transfer(ws.g1.id, ws.sparkasse, [ws.revolut, "etf"]),
      201,
    );
    expect(await codeOf(await put(["current"]))).toBe("errors.purposeInUse");
    // Left out, the purposes stay.
    const renamed = await ws.admin.json<Account>("PUT", url, { name: "R" });
    expect(renamed.purposes).toEqual(["current", "etf"]);
    expect((await put(["etf"])).status).toBe(200);
  });

  test("edits and deletes visible transfers; others are not found", async () => {
    const ws = await withBanks();
    const created = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      transfer(ws.g1.id, ws.sparkasse, ws.revolut),
      201,
    );

    const edited = await ws.contributor.json<Transaction>(
      "PUT",
      `/transactions/${created.id}`,
      transfer(ws.g1.id, ws.revolut, ws.sparkasse, { amountCents: 1 }),
    );
    expect(edited).toMatchObject({
      fromAccountId: ws.revolut.id,
      toAccountId: ws.sparkasse.id,
      amountCents: 1,
      userId: ws.users.contributor.id,
    });
    const moved = await ws.admin.json<Transaction>(
      "PUT",
      `/transactions/${created.id}`,
      transfer(ws.g1.id, ws.revolut, ws.sparkasse, {
        userId: ws.users.viewer.id,
      }),
    );
    expect(moved.userId).toBe(ws.users.viewer.id);

    const hidden = await ws.other.request(
      "DELETE",
      `/transactions/${created.id}`,
    );
    expect(hidden.status).toBe(404);
    expect(await codeOf(hidden)).toBe("errors.recordNotFound");
    expect(
      (await ws.other.request("PUT", "/transactions/nope", {})).status,
    ).toBe(400);
    expect(
      (await ws.contributor.request("DELETE", `/transactions/${created.id}`))
        .status,
    ).toBe(204);
    expect(await ws.contributor.json("GET", "/transactions")).toEqual([]);
  });
});
