import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import { MAX_STATEMENT_BYTES } from "@/routes/imports";
import type {
  Account,
  ErrorResponse,
  ExpenseEntry,
  ImportPreview,
  ImportResult,
  Place,
  Transfer,
} from "@/types/responses";
import { setupWorkspace } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

const HEADER =
  "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance";
const ROWS = [
  "Card Payment,Current,2026-11-01 10:00:00,2026-11-02 09:00:00,Rewe,-12.34,0.00,EUR,COMPLETED,100",
  "Transfer,Current,2026-11-03 10:00:00,2026-11-03 10:00:01,Employer,1000,0,EUR,COMPLETED,1100",
  "Card Payment,Current,2026-11-04 10:00:00,2026-11-04 10:00:00,REWE,-5,0,EUR,COMPLETED,1095",
  "Card Payment,Current,2026-11-05 10:00:00,,Declined,-5,0,EUR,DECLINED,",
];
const statement = (...rows: string[]) =>
  new File([[HEADER, ...rows].join("\n")], "statement.csv", {
    type: "text/csv",
  });

const form = (fields: Record<string, string | string[] | File | undefined>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const one of [value ?? []].flat()) data.append(name, one);
  }
  return data;
};

describe("statement imports", () => {
  test("a preview names the format and counts the rows", async () => {
    const ws = await setupWorkspace(db);

    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(...ROWS) }),
    );
    const unknown = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: new File(["Date,Payee\n2026-01-01,X"], "x.csv") }),
    );

    expect(preview).toEqual({
      format: "revolut",
      columns: HEADER.split(","),
      rows: 3,
      transfers: 0,
      pending: 0,
      topUps: false,
      choices: [],
      skipped: 1,
      duplicates: 0,
      suspects: [],
      currencies: ["EUR"],
      from: "2026-11-02",
      till: "2026-11-04",
    });
    expect(unknown).toMatchObject({
      format: null,
      columns: ["Date", "Payee"],
      rows: 0,
      from: null,
      till: null,
    });
  });

  test("imports rows as entries with places; a second import adds nothing", async () => {
    const ws = await setupWorkspace(db);
    await ws.admin.json(
      "POST",
      "/expenses/places",
      { name: "rewe", expenseCategoryId: "groceries" },
      201,
    );
    const fields = { accountId: ws.cash.id, groupId: ws.g1.id };

    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/expenses/imports",
      form({ file: statement(...ROWS), ...fields }),
      201,
    );
    const again = await ws.contributor.json<ImportResult>(
      "POST",
      "/expenses/imports",
      form({ file: statement(...ROWS), ...fields }),
      201,
    );
    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(...ROWS), accountId: ws.cash.id }),
    );

    expect(result).toEqual({
      format: "revolut",
      added: 3,
      transfers: 0,
      updated: 0,
      duplicates: 0,
      skipped: 1,
      uncategorized: 1,
    });
    expect(again).toMatchObject({ added: 0, duplicates: 3, uncategorized: 0 });
    expect(preview.duplicates).toBe(3);

    const entries = await ws.contributor.json<ExpenseEntry[]>(
      "GET",
      "/expenses/entries",
    );
    const places = await ws.admin.json<Place[]>("GET", "/expenses/places");
    const placeOf = (name: string) => places.find((p) => p.name === name)!.id;
    expect(entries.map((e) => ({ ...e, id: "id" }))).toEqual([
      {
        id: "id",
        userId: ws.users.contributor.id,
        groupId: ws.g1.id,
        date: "2026-11-02",
        kind: "expense",
        categoryId: "groceries",
        amountCents: 1234,
        currency: "EUR",
        source: "cash",
        accountId: ws.cash.id,
        note: "",
        placeId: placeOf("rewe"),
        plannedPaymentId: null,
        needsConfirmation: false,
        startedAt: "2026-11-01 10:00:00",
        completedAt: "2026-11-02 09:00:00",
        hasTime: true,
        pending: false,
      },
      expect.objectContaining({
        id: "id",
        kind: "income",
        categoryId: null,
        amountCents: 100000,
        placeId: placeOf("Employer"),
      }),
      expect.objectContaining({
        categoryId: "groceries",
        placeId: placeOf("rewe"),
      }),
    ]);
  });

  test("giving a place a category fills in its entries without one", async () => {
    const ws = await setupWorkspace(db);
    await ws.contributor.json(
      "POST",
      "/expenses/imports",
      form({
        file: statement(...ROWS),
        accountId: ws.cash.id,
        groupId: ws.g1.id,
      }),
      201,
    );
    const employer = (
      await ws.admin.json<Place[]>("GET", "/expenses/places")
    ).find((p) => p.name === "Employer");
    expect(employer).toMatchObject({ name: "Employer", uncategorizedCount: 1 });

    const after = await ws.admin.json<Place[]>(
      "PUT",
      `/expenses/places/${employer!.id}`,
      { name: "Employer", incomeCategoryId: "salary" },
    );

    expect(after.find((p) => p.id === employer!.id)!.uncategorizedCount).toBe(
      0,
    );
    const entries = await ws.contributor.json<ExpenseEntry[]>(
      "GET",
      "/expenses/entries",
    );
    expect(entries.find((e) => e.kind === "income")!.categoryId).toBe("salary");
  });

  test("an entry edited by hand teaches its place, which fills in the rest", async () => {
    const ws = await setupWorkspace(db);
    await ws.contributor.json(
      "POST",
      "/expenses/imports",
      form({
        file: statement(...ROWS),
        accountId: ws.cash.id,
        groupId: ws.g1.id,
      }),
      201,
    );
    const [first, , third] = await ws.contributor.json<ExpenseEntry[]>(
      "GET",
      "/expenses/entries",
    );

    await ws.contributor.json("PUT", `/expenses/entries/${first!.id}`, {
      groupId: ws.g1.id,
      categoryId: "groceries",
      date: first!.date,
      amountCents: first!.amountCents,
      source: "cash",
      accountId: ws.cash.id,
      place: "Rewe",
    });

    const entries = await ws.contributor.json<ExpenseEntry[]>(
      "GET",
      "/expenses/entries",
    );
    expect(entries.find((e) => e.id === third!.id)!.categoryId).toBe(
      "groceries",
    );
  });

  test("the admin imports under a user; validation and access", async () => {
    const ws = await setupWorkspace(db);
    const usd = await ws.admin
      .json<Account>("PUT", "/currencies", { enabled: ["EUR", "USD"] })
      .then(() =>
        ws.admin.json<Account>(
          "POST",
          "/expenses/accounts",
          { name: "Dollars", kind: "bank", currency: "USD" },
          201,
        ),
      );
    const ok = {
      file: statement(ROWS[0]!),
      accountId: ws.cash.id,
      groupId: ws.g1.id,
    };

    const byAdmin = await ws.admin.json<ImportResult>(
      "POST",
      "/expenses/imports",
      form({ ...ok, userId: ws.users.contributor.id }),
      201,
    );
    expect(byAdmin.added).toBe(1);
    const [entry] = await ws.admin.json<ExpenseEntry[]>(
      "GET",
      "/expenses/entries",
    );
    expect(entry!.userId).toBe(ws.users.contributor.id);

    const cases: [Record<string, string | File | undefined>, string][] = [
      [{ ...ok, userId: undefined }, "errors.user"],
      // Vera is not in g2: her records there would be hidden from her.
      [
        { ...ok, userId: ws.users.contributor.id, groupId: ws.g2.id },
        "errors.userGroup",
      ],
      [{ ...ok, file: new File(["Date\n1"], "x.csv") }, "errors.importFormat"],
      [{ ...ok, accountId: usd.id }, "errors.importCurrency"],
      [{ ...ok, accountId: crypto.randomUUID() }, "errors.account"],
      [{ ...ok, file: "not a file" }, "errors.importFile"],
      [{ ...ok, file: new File([], "empty.csv") }, "errors.importFile"],
      [
        {
          ...ok,
          file: new File(["x".repeat(MAX_STATEMENT_BYTES + 1)], "big.csv"),
        },
        "errors.importFile",
      ],
    ];
    for (const [fields, code] of cases) {
      const res = await ws.admin.request(
        "POST",
        "/expenses/imports",
        form(fields),
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }

    const otherGroup = await ws.contributor.request(
      "POST",
      "/expenses/imports",
      form({ ...ok, groupId: ws.g2.id }),
    );
    expect(await codeOf(otherGroup)).toBe("errors.group");
    const badAccount = await ws.contributor.request(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(), accountId: crypto.randomUUID() }),
    );
    expect(await codeOf(badAccount)).toBe("errors.account");
    expect(
      (await ws.viewer.request("POST", "/expenses/imports/preview", form(ok)))
        .status,
    ).toBe(403);
  });

  test("a statement without rows adds nothing", async () => {
    const ws = await setupWorkspace(db);
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/expenses/imports",
      form({
        file: statement(ROWS[3]!),
        accountId: ws.cash.id,
        groupId: ws.g1.id,
      }),
      201,
    );
    expect(result).toEqual({
      format: "revolut",
      added: 0,
      transfers: 0,
      updated: 0,
      duplicates: 0,
      skipped: 1,
      uncategorized: 0,
    });
  });

  test("top-ups become transfers from the other account, once", async () => {
    const ws = await setupWorkspace(db);
    const bank = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "Sparkasse", kind: "bank" },
      201,
    );
    const rows = [
      ROWS[0]!,
      "Topup,Current,2026-11-06 10:00:00,2026-11-06 10:00:00,Top-up by *1234,50,0,EUR,COMPLETED,150",
      "Topup,Current,2026-11-07 10:00:00,2026-11-07 10:00:00,Top-up reversal,-20,0,EUR,COMPLETED,130",
    ];
    const fields = {
      accountId: ws.cash.id,
      transferAccountId: bank.id,
      groupId: ws.g1.id,
    };

    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(...rows), accountId: ws.cash.id }),
    );
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/expenses/imports",
      form({ file: statement(...rows), ...fields }),
      201,
    );
    const again = await ws.contributor.json<ImportResult>(
      "POST",
      "/expenses/imports",
      form({ file: statement(...rows), ...fields }),
      201,
    );
    const previewAgain = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(...rows), accountId: ws.cash.id }),
    );

    expect(preview).toMatchObject({
      rows: 3,
      transfers: 2,
      topUps: true,
      duplicates: 0,
    });
    expect(result).toMatchObject({ added: 1, transfers: 2, duplicates: 0 });
    expect(again).toMatchObject({ added: 0, transfers: 0, duplicates: 3 });
    expect(previewAgain.duplicates).toBe(3);
    const moved = await ws.contributor.json<Transfer[]>(
      "GET",
      "/expenses/transfers",
    );
    expect(moved.map(({ id: _id, ...t }) => t)).toEqual([
      {
        userId: ws.users.contributor.id,
        groupId: ws.g1.id,
        date: "2026-11-06",
        fromAccountId: bank.id,
        fromPurpose: "current",
        toAccountId: ws.cash.id,
        toPurpose: "current",
        amountCents: 5000,
        currency: "EUR",
        note: "",
        pending: false,
      },
      expect.objectContaining({
        fromAccountId: ws.cash.id,
        toAccountId: bank.id,
        amountCents: 2000,
      }),
    ]);
    // Top-ups make no places.
    expect(
      (await ws.admin.json<Place[]>("GET", "/expenses/places")).map(
        (p) => p.name,
      ),
    ).toEqual(["Rewe"]);
  });

  test("Revolut X rows move money to and from the account's crypto", async () => {
    const ws = await setupWorkspace(db);
    const add = (purposes: string[]) =>
      ws.admin.json<Account>(
        "POST",
        "/expenses/accounts",
        { name: `Revolut ${purposes.join()}`, kind: "bank", purposes },
        201,
      );
    const revolut = await add(["current", "crypto"]);
    const plain = await add(["current"]);
    const rows = [
      ROWS[0]!,
      "REVX_TRANSFER,Current,2026-11-30 22:24:47,2026-11-30 22:24:47,EUR → Revolut X,-1000.00,0.00,EUR,COMPLETED,28.75",
      "REVX_TRANSFER,Current,2026-12-01 10:00:00,2026-12-01 10:00:00,Revolut X → EUR,250,0,EUR,COMPLETED,278.75",
    ];

    const blind = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(...rows) }),
    );
    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(...rows), accountId: revolut.id }),
    );
    const refused = await ws.contributor.request(
      "POST",
      "/expenses/imports",
      form({
        file: statement(...rows),
        accountId: plain.id,
        groupId: ws.g1.id,
      }),
    );
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/expenses/imports",
      form({
        file: statement(...rows),
        accountId: revolut.id,
        groupId: ws.g1.id,
      }),
      201,
    );

    // They are not top-ups: no other account to pick.
    expect(blind).toMatchObject({ transfers: 2, topUps: false });
    expect(preview).toMatchObject({ transfers: 2, topUps: false, choices: [] });
    expect(refused.status).toBe(400);
    expect(await codeOf(refused)).toBe("errors.importCrypto");
    expect(result).toMatchObject({ added: 1, transfers: 2 });
    const moved = await ws.contributor.json<Transfer[]>(
      "GET",
      "/expenses/transfers",
    );
    expect(
      moved.map((t) => [t.date, t.fromPurpose, t.toPurpose, t.amountCents]),
    ).toEqual([
      ["2026-11-30", "current", "crypto", 100_000],
      ["2026-12-01", "crypto", "current", 25_000],
    ]);
    expect(
      moved.every(
        (t) => t.fromAccountId === revolut.id && t.toAccountId === revolut.id,
      ),
    ).toBe(true);
  });

  describe("pending rows", () => {
    const PENDING =
      "Card Payment,Current,2026-12-09 08:09:11,,REWE.de,-9.66,0.00,EUR,PENDING,";
    const COMPLETED =
      "Card Payment,Current,2026-12-09 08:09:11,2026-12-10 07:00:00,REWE.de,-9.66,0.00,EUR,COMPLETED,90.34";
    const importInto = (
      ws: Awaited<ReturnType<typeof setupWorkspace>>,
      rows: string[],
      keep?: string,
    ) =>
      ws.contributor.json<ImportResult>(
        "POST",
        "/expenses/imports",
        form({
          file: statement(...rows),
          accountId: ws.cash.id,
          groupId: ws.g1.id,
          keep,
        }),
        201,
      );
    const previewOf = (
      ws: Awaited<ReturnType<typeof setupWorkspace>>,
      rows: string[],
    ) =>
      ws.contributor.json<ImportPreview>(
        "POST",
        "/expenses/imports/preview",
        form({ file: statement(...rows), accountId: ws.cash.id }),
      );
    const entriesOf = (ws: Awaited<ReturnType<typeof setupWorkspace>>) =>
      ws.contributor.json<ExpenseEntry[]>("GET", "/expenses/entries");

    test("are imported, and their completed row fills them in once confirmed a duplicate", async () => {
      const ws = await setupWorkspace(db);

      expect((await previewOf(ws, [PENDING])).pending).toBe(1);
      expect(await importInto(ws, [PENDING])).toMatchObject({ added: 1 });
      // The same pending row again is imported before.
      expect(await importInto(ws, [PENDING])).toMatchObject({
        added: 0,
        duplicates: 1,
      });
      const pending = (await entriesOf(ws))[0]!;
      expect(pending).toMatchObject({
        pending: true,
        date: "2026-12-09",
        startedAt: "2026-12-09 08:09:11",
        completedAt: "2026-12-09 08:09:11",
      });

      // Completed a day later: the user is asked, as for a duplicate.
      const preview = await previewOf(ws, [COMPLETED]);
      expect(preview.pending).toBe(0);
      expect(preview.suspects).toEqual([
        expect.objectContaining({
          date: "2026-12-10",
          matches: [
            {
              id: pending.id,
              userId: ws.users.contributor.id,
              note: "",
              pending: true,
            },
          ],
        }),
      ]);
      // Left out as its duplicate, it fills the pending entry in.
      expect(await importInto(ws, [COMPLETED])).toMatchObject({
        added: 0,
        updated: 1,
        duplicates: 0,
      });
      expect(await entriesOf(ws)).toEqual([
        {
          ...pending,
          date: "2026-12-10",
          startedAt: "2026-12-09 08:09:11",
          completedAt: "2026-12-10 07:00:00",
          pending: false,
        },
      ]);
      // Filled in, the row counts as imported; nothing is pending any more.
      expect(await importInto(ws, [COMPLETED])).toMatchObject({
        added: 0,
        updated: 0,
        duplicates: 1,
      });
      const later = await previewOf(ws, [COMPLETED.replace("-9.66", "-1.00")]);
      expect(later.suspects).toEqual([]);
    });

    test("a completed row kept as another payment leaves the pending one as it is", async () => {
      const ws = await setupWorkspace(db);
      await importInto(ws, [PENDING]);
      const { suspects } = await previewOf(ws, [COMPLETED]);

      expect(await importInto(ws, [COMPLETED], suspects[0]!.key)).toMatchObject(
        { added: 1, updated: 0 },
      );
      expect(
        (await entriesOf(ws))
          .toSorted((a, b) => a.date.localeCompare(b.date))
          .map((e) => [e.date, e.completedAt]),
      ).toEqual([
        ["2026-12-09", "2026-12-09 08:09:11"],
        ["2026-12-10", "2026-12-10 07:00:00"],
      ]);
    });

    test("completed the same day, the pending record is listed once", async () => {
      const ws = await setupWorkspace(db);
      await importInto(ws, [PENDING]);

      const { suspects } = await previewOf(ws, [
        COMPLETED.replace("2026-12-10 07:00:00", "2026-12-09 20:00:00"),
      ]);
      expect(suspects[0]!.matches).toEqual([
        expect.objectContaining({ pending: true }),
      ]);
    });

    test("a pending record more than a week older is not the row's", async () => {
      const ws = await setupWorkspace(db);
      await importInto(ws, [PENDING]);

      const { suspects } = await previewOf(ws, [
        COMPLETED.replace("2026-12-10 07:00:00", "2026-12-17 07:00:00"),
      ]);
      expect(suspects).toEqual([]);
    });

    test("pending top-ups are filled in by their completed row", async () => {
      const ws = await setupWorkspace(db);
      const bank = await ws.admin.json<Account>(
        "POST",
        "/expenses/accounts",
        { name: "Sparkasse", kind: "bank" },
        201,
      );
      const topUp = (state: string, completed: string) =>
        `Topup,Current,2026-12-08 10:00:00,${completed},Top-up,50,0,EUR,${state},`;
      const send = (row: string) =>
        ws.contributor.json<ImportResult>(
          "POST",
          "/expenses/imports",
          form({
            file: statement(row),
            accountId: ws.cash.id,
            transferAccountId: bank.id,
            groupId: ws.g1.id,
          }),
          201,
        );

      expect(await send(topUp("PENDING", ""))).toMatchObject({ transfers: 1 });
      expect(
        await send(topUp("COMPLETED", "2026-12-09 09:00:00")),
      ).toMatchObject({ transfers: 0, updated: 1 });
      const moved = await ws.contributor.json<Transfer[]>(
        "GET",
        "/expenses/transfers",
      );
      expect(moved.map((t) => [t.date, t.amountCents])).toEqual([
        ["2026-12-09", 5000],
      ]);
    });
  });

  test("top-ups need another account in the same currency", async () => {
    const ws = await setupWorkspace(db);
    await ws.admin.json("PUT", "/currencies", { enabled: ["EUR", "USD"] });
    const usd = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "Dollars", kind: "bank", currency: "USD" },
      201,
    );
    const savings = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "Savings", kind: "bank", purposes: ["etf"] },
      201,
    );
    const ok = {
      file: statement(
        "Topup,Current,2026-11-06 10:00:00,2026-11-06 10:00:00,Top-up,50,0,EUR,COMPLETED,150",
      ),
      accountId: ws.cash.id,
      groupId: ws.g1.id,
    };

    const cases: [Record<string, string | File | undefined>, string][] = [
      [ok, "errors.importTransferAccount"],
      [
        { ...ok, transferAccountId: ws.cash.id },
        "errors.importTransferAccount",
      ],
      [{ ...ok, transferAccountId: "nope" }, "errors.importTransferAccount"],
      [{ ...ok, transferAccountId: usd.id }, "errors.importCurrency"],
      // Top-ups come from everyday money.
      [{ ...ok, transferAccountId: savings.id }, "errors.accountPurpose"],
      [{ ...ok, transferAccountId: crypto.randomUUID() }, "errors.account"],
    ];
    for (const [fields, code] of cases) {
      const res = await ws.contributor.request(
        "POST",
        "/expenses/imports",
        form(fields),
      );
      expect(await codeOf(res)).toBe(code);
    }
    // A statement of top-ups only has no entries to look for.
    expect(
      await ws.contributor.json<ImportPreview>(
        "POST",
        "/expenses/imports/preview",
        form({ file: ok.file, accountId: ws.cash.id }),
      ),
    ).toMatchObject({ rows: 1, transfers: 1, duplicates: 0 });
  });
});

describe("duplicates", () => {
  test("overlapping statements add each row once", async () => {
    const ws = await setupWorkspace(db);
    const fields = { accountId: ws.cash.id, groupId: ws.g1.id };
    await ws.contributor.json(
      "POST",
      "/expenses/imports",
      form({ file: statement(ROWS[0]!, ROWS[1]!), ...fields }),
      201,
    );

    const later = statement(ROWS[1]!, ROWS[2]!);
    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: later, accountId: ws.cash.id }),
    );
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/expenses/imports",
      form({ file: later, ...fields }),
      201,
    );

    expect(preview).toMatchObject({ rows: 2, duplicates: 1, suspects: [] });
    expect(result).toMatchObject({ added: 1, duplicates: 1 });
  });

  test("rows like entries added by hand wait for the user to keep them", async () => {
    const ws = await setupWorkspace(db);
    const byHand = (over: object) =>
      ws.contributor.json<ExpenseEntry>(
        "POST",
        "/expenses/entries",
        {
          groupId: ws.g1.id,
          categoryId: "groceries",
          date: "2026-11-02",
          amountCents: 1234,
          source: "cash",
          accountId: ws.cash.id,
          ...over,
        },
        201,
      );
    const rewe = await byHand({ place: "rewe", note: "by hand" });
    const unnamed = await byHand({ date: "2026-11-08", amountCents: 700 });
    // Another kind is another payment.
    await byHand({
      categoryId: "salary",
      date: "2026-11-04",
      amountCents: 500,
    });
    const rows = [
      ...ROWS,
      "Card Payment,Current,2026-11-08 10:00:00,2026-11-08 10:00:00,,-7,0,EUR,COMPLETED,1",
    ];

    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(...rows), accountId: ws.cash.id }),
    );
    const blind = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(...rows) }),
    );

    const suspect = {
      key: expect.any(String),
      kind: "expense" as const,
      currency: "EUR" as const,
      transfer: false,
    };
    expect(preview.suspects).toEqual([
      {
        ...suspect,
        date: "2026-11-02",
        amountCents: 1234,
        place: "Rewe",
        matches: [
          {
            id: rewe.id,
            userId: ws.users.contributor.id,
            note: "by hand",
            pending: false,
          },
        ],
      },
      {
        ...suspect,
        date: "2026-11-08",
        amountCents: 700,
        place: "",
        matches: [
          {
            id: unnamed.id,
            userId: ws.users.contributor.id,
            note: "",
            pending: false,
          },
        ],
      },
    ]);
    expect(blind.suspects).toEqual([]);

    // The unnamed one is a separate payment; the Rewe one is the same.
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/expenses/imports",
      form({
        file: statement(...rows),
        accountId: ws.cash.id,
        groupId: ws.g1.id,
        keep: preview.suspects[1]!.key,
      }),
      201,
    );
    expect(result).toMatchObject({ added: 3, duplicates: 1 });
    const entries = await ws.contributor.json<ExpenseEntry[]>(
      "GET",
      "/expenses/entries",
    );
    expect(entries.filter((e) => e.date === "2026-11-02")).toHaveLength(1);
    expect(entries.filter((e) => e.date === "2026-11-08")).toHaveLength(2);
  });

  test("top-ups like transfers added by hand wait too", async () => {
    const ws = await setupWorkspace(db);
    const bank = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "Sparkasse", kind: "bank" },
      201,
    );
    const byHand = (date: string, from: Account, to: Account, cents: number) =>
      ws.contributor.json(
        "POST",
        "/expenses/transfers",
        {
          groupId: ws.g1.id,
          date,
          fromAccountId: from.id,
          fromPurpose: "current",
          toAccountId: to.id,
          toPurpose: "current",
          amountCents: cents,
        },
        201,
      );
    await byHand("2026-11-06", bank, ws.cash, 5000);
    await byHand("2026-11-07", ws.cash, bank, 2000);
    // The other way round is another move.
    await byHand("2026-11-07", bank, ws.cash, 2000);
    const rows = [
      "Topup,Current,2026-11-06 10:00:00,2026-11-06 10:00:00,Top-up,50,0,EUR,COMPLETED,150",
      "Topup,Current,2026-11-07 10:00:00,2026-11-07 10:00:00,Top-up reversal,-20,0,EUR,COMPLETED,130",
    ];
    const fields = { accountId: ws.cash.id, transferAccountId: bank.id };

    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(...rows), ...fields }),
    );
    const withoutOther = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(...rows), accountId: ws.cash.id }),
    );
    const noTopups = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: statement(ROWS[0]!), ...fields }),
    );

    expect(preview.suspects.map((s) => [s.date, s.transfer])).toEqual([
      ["2026-11-06", true],
      ["2026-11-07", true],
    ]);
    expect(preview.suspects[1]!.matches).toHaveLength(1);
    expect(withoutOther.suspects).toEqual([]);
    expect(noTopups.suspects).toEqual([]);

    const kept = await ws.contributor.json<ImportResult>(
      "POST",
      "/expenses/imports",
      form({
        file: statement(...rows),
        ...fields,
        groupId: ws.g1.id,
        keep: preview.suspects.map((s) => s.key),
      }),
      201,
    );
    expect(kept).toMatchObject({ transfers: 2, duplicates: 0 });
  });

  describe("Sparkasse statements", () => {
    const COLUMNS = [
      "Auftragskonto",
      "Buchungstag",
      "Valutadatum",
      "Buchungstext",
      "Verwendungszweck",
      "Beguenstigter/Zahlungspflichtiger",
      "Kontonummer/IBAN",
      "BIC (SWIFT-Code)",
      "Betrag",
      "Waehrung",
      "Info",
    ];
    const OWN = "DE30100000001111111111";
    const REVOLUT = "DE80100000002222222222";
    const TRADE_REPUBLIC = "DE33100000003333333333";
    const line = (fields: string[]) => fields.map((f) => `"${f}"`).join(";");
    const sparkasse = (...rows: string[][]) =>
      new File(
        [
          // As Sparkasse sends it: Windows-1252, not UTF-8.
          Uint8Array.from(
            [COLUMNS, ...rows].map(line).join("\r\n"),
            (c) => ({ ß: 0xdf, ü: 0xfc })[c] ?? c.charCodeAt(0),
          ),
        ],
        "umsaetze.csv",
      );
    const ROWS = [
      [
        OWN,
        "07.12.26",
        "05.12.26",
        "ECHTZEIT-UEBERWEISUNG",
        "OBA1 DATUM 05.12.2026, 19.02 UHR ",
        "Max Mustermann",
        REVOLUT,
        "REVODEB2XXX",
        "-100,00",
        "EUR",
        "Umsatz gebucht",
      ],
      [
        OWN,
        "01.12.26",
        "01.12.26",
        "ECHTZEIT-UEBERWEISUNG",
        "top-up 0001 DATUM 01.12.2026, 14.14 UHR ",
        "Max Mustermann",
        TRADE_REPUBLIC,
        "TRBKDEBBXXX",
        "-200,00",
        "EUR",
        "Umsatz gebucht",
      ],
      [
        OWN,
        "01.12.26",
        "01.12.26",
        "ONLINE-UEBERWEISUNG",
        "Musterstraße 1, TG + Küche ",
        "Hans und Erika Beispiel",
        "DE65400000007777777777",
        "TESTDEFFXXX",
        "-105,00",
        "EUR",
        "Umsatz gebucht",
      ],
      [
        OWN,
        "26.11.26",
        "26.11.26",
        "LOHN  GEHALT",
        "Lohn - Gehalt Abrechnung 11/2026 ",
        "Employer GmbH",
        "DE77200000005555555555",
        "TESTDEFFXXX",
        "4654,88",
        "EUR",
        "Umsatz gebucht",
      ],
      [
        OWN,
        "07.12.26",
        "09.12.26",
        "FOLGELASTSCHRIFT",
        "Re.Nr. 1001 ",
        "Kita",
        "DE71300000006666666666",
        "TESTDEFFXXX",
        "-22,50",
        "EUR",
        "Umsatz vorgemerkt",
      ],
    ];

    test("rows to or from an account's IBAN become transfers with it", async () => {
      const ws = await setupWorkspace(db);
      const add = (name: string, iban: string | null) =>
        ws.admin.json<Account>(
          "POST",
          "/expenses/accounts",
          { name, kind: "bank", iban },
          201,
        );
      const bank = await add("Sparkasse", OWN);
      const revolut = await add("Revolut", REVOLUT);
      const tradeRepublic = await add("Trade Republic", TRADE_REPUBLIC);
      const fields = { accountId: bank.id, groupId: ws.g1.id };

      const blind = await ws.contributor.json<ImportPreview>(
        "POST",
        "/expenses/imports/preview",
        form({ file: sparkasse(...ROWS) }),
      );
      const result = await ws.contributor.json<ImportResult>(
        "POST",
        "/expenses/imports",
        form({ file: sparkasse(...ROWS), ...fields }),
        201,
      );
      const again = await ws.contributor.json<ImportResult>(
        "POST",
        "/expenses/imports",
        form({ file: sparkasse(...ROWS), ...fields }),
        201,
      );

      expect(blind).toMatchObject({
        format: "sparkasse",
        rows: 5,
        transfers: 2,
        pending: 1,
        topUps: false,
        skipped: 0,
        from: "2026-11-26",
        till: "2026-12-07",
      });
      expect(result).toMatchObject({
        format: "sparkasse",
        added: 3,
        transfers: 2,
        duplicates: 0,
        skipped: 0,
      });
      expect(again).toMatchObject({ added: 0, transfers: 0, duplicates: 5 });

      const moves = await ws.contributor.json<Transfer[]>(
        "GET",
        "/expenses/transfers",
      );
      expect(
        moves
          .toSorted((a, b) => a.date.localeCompare(b.date))
          .map((t) => [t.date, t.fromAccountId, t.toAccountId, t.amountCents]),
      ).toEqual([
        ["2026-12-01", bank.id, tradeRepublic.id, 20000],
        ["2026-12-05", bank.id, revolut.id, 10000],
      ]);
      const entries = await ws.contributor.json<ExpenseEntry[]>(
        "GET",
        "/expenses/entries",
      );
      const places = await ws.contributor.json<Place[]>(
        "GET",
        "/expenses/places",
      );
      const placeName = (id: string | null) =>
        places.find((p) => p.id === id)?.name;
      expect(
        entries
          .toSorted((a, b) => a.date.localeCompare(b.date))
          .map((e) => [e.date, e.kind, e.amountCents, placeName(e.placeId)]),
      ).toEqual([
        ["2026-11-26", "income", 465488, "Employer GmbH"],
        ["2026-12-01", "expense", 10500, "Hans und Erika Beispiel"],
        ["2026-12-07", "expense", 2250, "Kita"],
      ]);
    });

    test("a transfer to an account with several purposes is of the one picked", async () => {
      const ws = await setupWorkspace(db);
      const add = (body: object) =>
        ws.admin.json<Account>("POST", "/expenses/accounts", body, 201);
      const bank = await add({ name: "Sparkasse", kind: "bank", iban: OWN });
      await add({ name: "Revolut", kind: "bank", iban: REVOLUT });
      const tr = await add({
        name: "Trade Republic",
        kind: "bank",
        iban: TRADE_REPUBLIC,
        purposes: ["deposit", "etf"],
      });
      const fields = { accountId: bank.id, groupId: ws.g1.id };
      const [, toTr] = ROWS;

      // Oldest first.
      const earlier = toTr!.with(4, "DATUM 01.11.2026, 10.00 UHR");
      const both = await ws.contributor.json<ImportPreview>(
        "POST",
        "/expenses/imports/preview",
        form({ file: sparkasse(toTr!, earlier), accountId: bank.id }),
      );
      expect(both.choices.map((c) => c.date)).toEqual([
        "2026-11-01",
        "2026-12-01",
      ]);
      const preview = await ws.contributor.json<ImportPreview>(
        "POST",
        "/expenses/imports/preview",
        form({ file: sparkasse(...ROWS), accountId: bank.id }),
      );
      expect(preview.choices).toEqual([
        {
          key: expect.any(String),
          date: "2026-12-01",
          kind: "expense",
          amountCents: 20000,
          currency: "EUR",
          place: "Max Mustermann",
          details: "top-up 0001 DATUM 01.12.2026, 14.14 UHR",
          accountId: tr.id,
          purposes: ["deposit", "etf"],
        },
      ]);
      const key = preview.choices[0]!.key;
      for (const [purposes, code] of [
        [undefined, "errors.importPurpose"],
        ["not json", "errors.importPurpose"],
        [JSON.stringify({ [key]: "current" }), "errors.accountPurpose"],
      ] as const) {
        const res = await ws.contributor.request(
          "POST",
          "/expenses/imports",
          form({ file: sparkasse(toTr!), ...fields, purposes }),
        );
        expect(await codeOf(res)).toBe(code);
      }
      // Statements are of everyday money.
      const intoSavings = await ws.contributor.request(
        "POST",
        "/expenses/imports",
        form({ file: sparkasse(toTr!), accountId: tr.id, groupId: ws.g1.id }),
      );
      expect(await codeOf(intoSavings)).toBe("errors.accountPurpose");

      const result = await ws.contributor.json<ImportResult>(
        "POST",
        "/expenses/imports",
        form({
          file: sparkasse(...ROWS),
          ...fields,
          purposes: JSON.stringify({ [key]: "etf" }),
        }),
        201,
      );
      expect(result).toMatchObject({ added: 3, transfers: 2 });
      const moves = await ws.contributor.json<Transfer[]>(
        "GET",
        "/expenses/transfers",
      );
      expect(
        moves
          .toSorted((a, b) => a.date.localeCompare(b.date))
          .map((t) => [t.fromPurpose, t.toAccountId, t.toPurpose]),
      ).toEqual([
        ["current", tr.id, "etf"],
        ["current", expect.any(String), "current"],
      ]);
      expect(
        await ws.contributor.json<unknown[]>("GET", "/etf/transactions"),
      ).toHaveLength(1);
      // Imported once, it needs no choice again.
      const later = await ws.contributor.json<ImportPreview>(
        "POST",
        "/expenses/imports/preview",
        form({ file: sparkasse(...ROWS), accountId: bank.id }),
      );
      expect(later.choices).toEqual([]);
    });

    test("a transfer looks like one added by hand from outside the books", async () => {
      const ws = await setupWorkspace(db);
      const add = (body: object) =>
        ws.admin.json<Account>("POST", "/expenses/accounts", body, 201);
      const bank = await add({ name: "Sparkasse", kind: "bank", iban: OWN });
      const tr = await add({
        name: "Trade Republic",
        kind: "bank",
        iban: TRADE_REPUBLIC,
        purposes: ["deposit", "etf"],
      });
      await ws.contributor.json(
        "POST",
        "/expenses/transfers",
        {
          groupId: ws.g1.id,
          date: "2026-12-01",
          fromAccountId: null,
          toAccountId: tr.id,
          toPurpose: "deposit",
          amountCents: 20000,
          note: "By hand",
        },
        201,
      );
      const preview = await ws.contributor.json<ImportPreview>(
        "POST",
        "/expenses/imports/preview",
        form({ file: sparkasse(ROWS[1]!), accountId: bank.id }),
      );
      expect(preview.suspects).toEqual([
        expect.objectContaining({
          date: "2026-12-01",
          transfer: true,
          matches: [expect.objectContaining({ note: "By hand" })],
        }),
      ]);
    });

    test("a transfer looks like the same top-up from the other statement", async () => {
      const ws = await setupWorkspace(db);
      const bank = await ws.admin.json<Account>(
        "POST",
        "/expenses/accounts",
        { name: "Sparkasse", kind: "bank" },
        201,
      );
      const revolut = await ws.admin.json<Account>(
        "POST",
        "/expenses/accounts",
        { name: "Revolut", kind: "bank", iban: REVOLUT },
        201,
      );
      // Revolut's statement first: the top-up comes from Sparkasse.
      await ws.contributor.json<ImportResult>(
        "POST",
        "/expenses/imports",
        form({
          file: statement(
            "Topup,Current,2026-12-05 19:02:00,2026-12-05 19:02:05,Top-up by *8669,100,0,EUR,COMPLETED,100",
          ),
          accountId: revolut.id,
          transferAccountId: bank.id,
          groupId: ws.g1.id,
        }),
        201,
      );

      const preview = await ws.contributor.json<ImportPreview>(
        "POST",
        "/expenses/imports/preview",
        form({ file: sparkasse(ROWS[0]!), accountId: bank.id }),
      );
      expect(preview.suspects).toMatchObject([
        { date: "2026-12-05", amountCents: 10000, transfer: true },
      ]);
    });

    test("an account in another currency cannot be the other end", async () => {
      const ws = await setupWorkspace(db);
      await ws.admin.json("PUT", "/currencies", {
        enabled: ["EUR", "USD"],
        default: "EUR",
      });
      const bank = await ws.admin.json<Account>(
        "POST",
        "/expenses/accounts",
        { name: "Sparkasse", kind: "bank" },
        201,
      );
      await ws.admin.json(
        "POST",
        "/expenses/accounts",
        { name: "Revolut USD", kind: "bank", currency: "USD", iban: REVOLUT },
        201,
      );

      const res = await ws.contributor.request(
        "POST",
        "/expenses/imports",
        form({
          file: sparkasse(ROWS[0]!),
          accountId: bank.id,
          groupId: ws.g1.id,
        }),
      );
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe("errors.importCurrency");
    });
  });
});

describe("balances follow the bank", () => {
  const COLUMNS = [
    "Auftragskonto",
    "Buchungstag",
    "Verwendungszweck",
    "Beguenstigter/Zahlungspflichtiger",
    "Kontonummer/IBAN",
    "Buchungstext",
    "Betrag",
    "Waehrung",
    "Info",
  ];
  const OWN = "DE30100000001111111111";
  const REVOLUT = "DE80100000002222222222";
  const BROKER = "DE33100000003333333333";
  // Where the broker collects savings plans from: not its customer's IBAN.
  const BROKER_DEBIT = "DE83100000004444444444";
  const sparkasse = (...rows: string[][]) =>
    new File(
      [
        [COLUMNS, ...rows]
          .map((r) => r.map((f) => `"${f}"`).join(";"))
          .join("\r\n"),
      ],
      "umsaetze.csv",
    );
  const row = (
    booked: string,
    purpose: string,
    iban: string,
    amount: string,
    info = "Umsatz gebucht",
  ) => [
    OWN,
    booked,
    purpose,
    "Payee",
    iban,
    "UEBERWEISUNG",
    amount,
    "EUR",
    info,
  ];

  test("records move a balance on the bank's day; matched records learn it", async () => {
    const ws = await setupWorkspace(db);
    const add = (body: object) =>
      ws.admin.json<Account>("POST", "/expenses/accounts", body, 201);
    const opening = { openingDate: "2026-10-30", kind: "bank" };
    const bank = await add({
      ...opening,
      name: "Sparkasse",
      iban: OWN,
      openingBalanceCents: 100_000,
    });
    const revolut = await add({
      ...opening,
      name: "Revolut",
      iban: REVOLUT,
      openingBalanceCents: 10_000,
    });
    const broker = await add({
      name: "Broker",
      kind: "bank",
      iban: BROKER,
      debitIban: BROKER_DEBIT,
      purposes: ["current", "deposit", "etf"],
    });
    // Added by hand before the statement: from outside the books.
    const byHand = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      {
        groupId: ws.g1.id,
        date: "2026-11-20",
        fromAccountId: null,
        toAccountId: broker.id,
        toPurpose: "deposit",
        amountCents: 20_000,
      },
      201,
    );
    const rows = [
      // Sent on the opening day, booked after it: it was not in the opening balance yet.
      row("02.11.26", "OBA1 DATUM 30.10.2026, 21.23 UHR", REVOLUT, "-100,00"),
      row("07.11.26", "OBA2 DATUM 05.11.2026, 19.02 UHR", REVOLUT, "-50,00"),
      // The broker's savings plan, collected from its debit IBAN.
      row("12.11.26", "Savings plan", BROKER_DEBIT, "-100,00"),
      // The one added by hand.
      row("20.11.26", "top-up DATUM 20.11.2026, 14.14 UHR", BROKER, "-200,00"),
      // Only noted: not in the balance yet.
      row(
        "21.11.26",
        "Phone",
        "DE59500000008888888888",
        "-44,95",
        "Umsatz vorgemerkt",
      ),
    ];
    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/expenses/imports/preview",
      form({ file: sparkasse(...rows), accountId: bank.id }),
    );
    expect(preview.transfers).toBe(4);
    expect(preview.suspects.map((s) => s.date)).toEqual(["2026-11-20"]);
    const plan = preview.choices.find((c) => c.date === "2026-11-12")!;
    expect(plan.accountId).toBe(broker.id);

    expect(
      await ws.contributor.json<ImportResult>(
        "POST",
        "/expenses/imports",
        form({
          file: sparkasse(...rows),
          accountId: bank.id,
          groupId: ws.g1.id,
          purposes: JSON.stringify({ [plan.key]: "etf" }),
        }),
        201,
      ),
    ).toMatchObject({ added: 1, transfers: 3, updated: 0, duplicates: 1 });

    // Revolut takes a card payment when it starts (here before the opening
    // day); a top-up matches the transfer above; money someone else sends is income.
    const revolutRows = [
      "Card Payment,Current,2026-10-30 19:30:38,2026-11-01 01:43:29,Kaufland,-45.07,0.00,EUR,COMPLETED,91.23",
      "Topup,Current,2026-11-05 19:02:10,2026-11-05 19:02:30,Open banking top-up,50.00,0.00,EUR,COMPLETED,141.23",
      "Topup,Current,2026-11-11 03:05:56,2026-11-11 03:05:57,Payment from ACME GMBH,259.00,0.00,EUR,COMPLETED,400.23",
    ];
    expect(
      await ws.contributor.json<ImportResult>(
        "POST",
        "/expenses/imports",
        form({
          file: statement(...revolutRows),
          accountId: revolut.id,
          transferAccountId: bank.id,
          groupId: ws.g1.id,
        }),
        201,
      ),
    ).toMatchObject({ added: 2, transfers: 0, duplicates: 1 });

    const balances = Object.fromEntries(
      (await ws.viewer.json<Account[]>("GET", "/expenses/accounts")).map(
        (a) => [a.name, a.balanceCents],
      ),
    );
    // 1000 − 100 − 50 − 100 − 200; the noted 44.95 not yet.
    expect(balances.Sparkasse).toBe(55_000);
    // 100 − 45.07 (before the opening day) + 50 + 259: the 30 October transfer was in the opening balance.
    expect(balances.Revolut).toBe(10_000 + 5_000 + 25_900);
    const moved = await ws.contributor.json<Transfer[]>(
      "GET",
      "/expenses/transfers",
    );
    // The transfer added by hand now says where the money came from.
    expect(moved.find((t) => t.id === byHand.id)).toMatchObject({
      fromAccountId: bank.id,
      fromPurpose: "current",
      toPurpose: "deposit",
    });
    expect(moved.find((t) => t.date === "2026-11-12")!.toPurpose).toBe("etf");
  });
});
