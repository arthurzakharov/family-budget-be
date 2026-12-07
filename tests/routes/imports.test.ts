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

const form = (fields: Record<string, string | File | undefined>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined) data.append(name, value);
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
      skipped: 1,
      duplicates: 0,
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

    expect(preview).toMatchObject({ rows: 3, transfers: 2, duplicates: 0 });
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
        fromSide: "bank",
        fromAccountId: bank.id,
        toSide: "cash",
        toAccountId: ws.cash.id,
        amountCents: 5000,
        currency: "EUR",
        note: "",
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

  test("top-ups need another account in the same currency", async () => {
    const ws = await setupWorkspace(db);
    await ws.admin.json("PUT", "/currencies", { enabled: ["EUR", "USD"] });
    const usd = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "Dollars", kind: "bank", currency: "USD" },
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
