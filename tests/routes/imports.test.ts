import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import { MAX_STATEMENT_BYTES } from "@/routes/imports";
import type {
  Account,
  ErrorResponse,
  ImportDecision,
  ImportPreview,
  ImportResult,
  Place,
  PublicUser,
  Transaction,
} from "@/types/responses";
import {
  type Browser,
  PASSWORD,
  setupWorkspace,
  sides,
} from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

/** The income and expenses `who` sees. */
const readEntries = async (who: Browser) =>
  (await who.json<Transaction[]>("GET", "/transactions")).filter(
    (t) => t.kind !== "transfer",
  );

/** The transfers `who` sees. */
const readTransfers = async (who: Browser) =>
  (await who.json<Transaction[]>("GET", "/transactions")).filter(
    (t) => t.kind === "transfer",
  );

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

type Fields = Record<string, string | string[] | File | undefined>;

/** What `who` sees in a preview of the statement. */
const previewOf = (who: Browser, fields: Fields) =>
  who.json<ImportPreview>("POST", "/imports/preview", form(fields));

/**
 * The import's `rows` field: for each new row of the preview that `which`
 * picks (all by default), the decision.
 */
const decideFor = (
  preview: ImportPreview,
  decision: ImportDecision,
  which: (row: ImportPreview["rows"][number]) => boolean = () => true,
) =>
  JSON.stringify(
    Object.fromEntries(
      preview.rows.filter(which).map((r) => [r.key, decision]),
    ),
  );

/** The rows of a preview that look like records already there. */
const suspectsOf = (preview: ImportPreview) =>
  preview.rows.filter((r) => r.matches.length > 0);

describe("statement imports", () => {
  test("a preview lists the account's new rows and what they need", async () => {
    const ws = await setupWorkspace(db);

    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/imports/preview",
      form({ file: statement(...ROWS), accountId: ws.cash.id }),
    );
    const unknown = await ws.contributor.json<ImportPreview>(
      "POST",
      "/imports/preview",
      form({
        file: new File(["Date,Payee\n2026-01-01,X"], "x.csv"),
        accountId: ws.cash.id,
      }),
    );

    expect(preview).toEqual({
      format: "revolut",
      columns: HEADER.split(","),
      skipped: 1,
      duplicates: 0,
      ownPurposes: ["current"],
      rows: [
        {
          key: expect.any(String),
          date: "2026-11-02",
          kind: "expense",
          amountCents: 1234,
          currency: "EUR",
          place: "Rewe",
          details: "",
          pending: false,
          toldAccountId: null,
          topUp: false,
          otherAccountId: null,
          otherPurposes: [],
          needs: [],
          matches: [],
        },
        expect.objectContaining({ date: "2026-11-03", kind: "income" }),
        expect.objectContaining({ date: "2026-11-04", amountCents: 500 }),
      ],
      currencies: ["EUR"],
      from: "2026-11-02",
      till: "2026-11-04",
    });
    expect(unknown).toMatchObject({
      format: null,
      columns: ["Date", "Payee"],
      rows: [],
      from: null,
      till: null,
    });
    // The account comes first.
    const without = await ws.contributor.request(
      "POST",
      "/imports/preview",
      form({ file: statement(...ROWS) }),
    );
    expect(await codeOf(without)).toBe("errors.account");
  });

  test("imports rows as entries with places; a second import adds nothing", async () => {
    const ws = await setupWorkspace(db);
    await ws.admin.json(
      "POST",
      "/expenses/places",
      { name: "rewe", expenseCategoryId: "groceries" },
      201,
    );
    const fields = { accountId: ws.cash.id };

    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/imports",
      form({ file: statement(...ROWS), ...fields }),
      201,
    );
    const again = await ws.contributor.json<ImportResult>(
      "POST",
      "/imports",
      form({ file: statement(...ROWS), ...fields }),
      201,
    );
    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/imports/preview",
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
      planned: 0,
    });
    expect(again).toMatchObject({ added: 0, duplicates: 3, uncategorized: 0 });
    expect(preview.duplicates).toBe(3);

    const entries = await readEntries(ws.contributor);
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
        ...sides("expense", ws.cash.id),
        note: "",
        placeId: placeOf("rewe"),
        plannedPaymentId: null,
        mandateReference: null,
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
      "/imports",
      form({
        file: statement(...ROWS),
        accountId: ws.cash.id,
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
    const entries = await readEntries(ws.contributor);
    expect(entries.find((e) => e.kind === "income")!.categoryId).toBe("salary");
  });

  test("an entry edited by hand teaches its place, which fills in the rest", async () => {
    const ws = await setupWorkspace(db);
    await ws.contributor.json(
      "POST",
      "/imports",
      form({
        file: statement(...ROWS),
        accountId: ws.cash.id,
      }),
      201,
    );
    const [first, , third] = await readEntries(ws.contributor);

    await ws.contributor.json("PUT", `/transactions/${first!.id}`, {
      groupId: ws.g1.id,
      categoryId: "groceries",
      date: first!.date,
      amountCents: first!.amountCents,
      ...sides("expense", ws.cash.id),
      place: "Rewe",
    });

    const entries = await readEntries(ws.contributor);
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
    const ok = { file: statement(ROWS[0]!), accountId: ws.cash.id };
    const preview = await previewOf(ws.admin, ok);
    const rows = (decision: ImportDecision) => decideFor(preview, decision);

    const byAdmin = await ws.admin.json<ImportResult>(
      "POST",
      "/imports",
      // Vera has one group: it is hers.
      form({ ...ok, rows: rows({ userId: ws.users.contributor.id }) }),
      201,
    );
    expect(byAdmin.added).toBe(1);
    const [entry] = await readEntries(ws.admin);
    expect(entry).toMatchObject({
      userId: ws.users.contributor.id,
      groupId: ws.g1.id,
    });

    // Each row says what is wrong with it.
    const second = { file: statement(ROWS[2]!), accountId: ws.cash.id };
    const secondPreview = await previewOf(ws.admin, second);
    for (const [decision, field, code] of [
      [{}, "userId", "errors.user"],
      [{ userId: ws.users.admin.id }, "userId", "errors.user"],
      // Vera is not in g2: her records there would be hidden from her.
      [
        { userId: ws.users.contributor.id, groupId: ws.g2.id },
        "groupId",
        "errors.group",
      ],
    ] as const) {
      const res = await ws.admin.request(
        "POST",
        "/imports",
        form({ ...second, rows: decideFor(secondPreview, decision) }),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code,
        issues: [
          {
            path: `form.rows.${secondPreview.rows[0]!.key}.${field}`,
            message: code,
          },
        ],
      });
    }

    const coinsOnly = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "Exchange", kind: "bank", purposes: ["crypto"] },
      201,
    );
    const cases: [Fields, string][] = [
      // A statement is of money the account holds besides its crypto.
      [{ ...ok, accountId: coinsOnly.id }, "errors.accountPurpose"],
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
      [{ ...ok, rows: "not json" }, "errors.importRows"],
      [{ ...ok, rows: "[1]" }, "errors.importRows"],
      [
        { ...ok, rows: JSON.stringify({ x: { groupId: "nope" } }) },
        "errors.group",
      ],
    ];
    for (const [fields, code] of cases) {
      const res = await ws.admin.request("POST", "/imports", form(fields));
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe(code);
    }

    const otherGroup = await ws.contributor.request(
      "POST",
      "/imports",
      form({
        ...ok,
        file: statement(ROWS[2]!),
        rows: decideFor(
          await previewOf(ws.contributor, {
            ...ok,
            file: statement(ROWS[2]!),
          }),
          { groupId: ws.g2.id },
        ),
      }),
    );
    expect(await otherGroup.json()).toMatchObject({
      code: "errors.group",
      issues: [{ path: expect.stringMatching(/^form\.rows\..+\.groupId$/) }],
    });
    const badAccount = await ws.contributor.request(
      "POST",
      "/imports/preview",
      form({ file: statement(), accountId: crypto.randomUUID() }),
    );
    expect(await codeOf(badAccount)).toBe("errors.account");
    expect(
      (await ws.viewer.request("POST", "/imports/preview", form(ok))).status,
    ).toBe(403);
  });

  test("any row may become a transfer with an account picked for it", async () => {
    const ws = await setupWorkspace(db);
    const vera = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "Revolut (Vera)", kind: "bank", purposes: ["current", "crypto"] },
      201,
    );
    const fields = {
      file: statement(ROWS[0]!, ROWS[2]!),
      accountId: ws.cash.id,
    };
    const preview = await previewOf(ws.contributor, fields);
    const first = preview.rows[0]!;
    const rows = JSON.stringify({
      [first.key]: { otherAccountId: vera.id, otherPurpose: "current" },
    });
    expect(
      (await previewOf(ws.contributor, { ...fields, rows })).rows[0],
    ).toMatchObject({
      topUp: false,
      otherAccountId: vera.id,
      otherPurposes: ["current", "crypto"],
      needs: [],
    });

    expect(
      await ws.contributor.json<ImportResult>(
        "POST",
        "/imports",
        form({ ...fields, rows }),
        201,
      ),
    ).toMatchObject({ added: 1, transfers: 1 });
    expect(await readTransfers(ws.contributor)).toEqual([
      expect.objectContaining({
        fromAccountId: ws.cash.id,
        toAccountId: vera.id,
        toPurpose: "current",
        amountCents: 1234,
        placeId: null,
      }),
    ]);
  });

  test("a row's group may be left out only when its user has one", async () => {
    const ws = await setupWorkspace(db);
    const both = await ws.admin.json<PublicUser>(
      "POST",
      "/users",
      {
        name: "Granny",
        role: "contributor",
        password: PASSWORD,
        groupIds: [ws.g1.id, ws.g2.id],
      },
      201,
    );
    const fields = { file: statement(ROWS[0]!), accountId: ws.cash.id };
    const preview = await previewOf(ws.admin, fields);
    const send = (decision: ImportDecision) =>
      ws.admin.request(
        "POST",
        "/imports",
        form({ ...fields, rows: decideFor(preview, decision) }),
      );

    const unsaid = await send({ userId: both.id });
    expect(await unsaid.json()).toMatchObject({
      code: "errors.importGroup",
      issues: [{ path: `form.rows.${preview.rows[0]!.key}.groupId` }],
    });
    expect((await send({ userId: both.id, groupId: ws.g2.id })).status).toBe(
      201,
    );
    const [entry] = await readEntries(ws.admin);
    expect(entry).toMatchObject({ userId: both.id, groupId: ws.g2.id });
  });

  test("a statement without rows adds nothing", async () => {
    const ws = await setupWorkspace(db);
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/imports",
      form({
        file: statement(ROWS[3]!),
        accountId: ws.cash.id,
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
      planned: 0,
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
    const fields = { file: statement(...rows), accountId: ws.cash.id };

    const preview = await previewOf(ws.contributor, fields);
    // Each top-up needs its account, row by row; none is the default.
    const missing = await ws.contributor.request(
      "POST",
      "/imports",
      form(fields),
    );
    expect(await missing.json()).toMatchObject({
      code: "errors.importAccount",
      issues: preview.rows
        .filter((r) => r.topUp)
        .map((r) => ({
          path: `form.rows.${r.key}.otherAccountId`,
          message: "errors.importAccount",
        })),
    });
    const decided = {
      ...fields,
      rows: decideFor(preview, { otherAccountId: bank.id }, (r) => r.topUp),
    };
    const picked = await previewOf(ws.contributor, decided);
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/imports",
      form(decided),
      201,
    );
    const again = await ws.contributor.json<ImportResult>(
      "POST",
      "/imports",
      form(fields),
      201,
    );
    const previewAgain = await previewOf(ws.contributor, fields);

    expect(preview.duplicates).toBe(0);
    expect(
      preview.rows.map((r) => [r.date, r.topUp, r.otherAccountId, r.needs]),
    ).toEqual([
      ["2026-11-02", false, null, []],
      ["2026-11-06", true, null, ["otherAccount"]],
      ["2026-11-07", true, null, ["otherAccount"]],
    ]);
    expect(
      picked.rows.map((r) => [r.otherAccountId, r.otherPurposes, r.needs]),
    ).toEqual([
      [null, [], []],
      [bank.id, ["current"], []],
      [bank.id, ["current"], []],
    ]);
    expect(result).toMatchObject({ added: 1, transfers: 2, duplicates: 0 });
    expect(again).toMatchObject({ added: 0, transfers: 0, duplicates: 3 });
    expect(previewAgain).toMatchObject({ duplicates: 3, rows: [] });
    const moved = await readTransfers(ws.contributor);
    expect(moved.map(({ id: _id, ...t }) => t)).toEqual([
      {
        userId: ws.users.contributor.id,
        groupId: ws.g1.id,
        date: "2026-11-06",
        kind: "transfer",
        fromAccountId: bank.id,
        fromPurpose: "current",
        toAccountId: ws.cash.id,
        toPurpose: "current",
        amountCents: 5000,
        currency: "EUR",
        note: "",
        categoryId: null,
        placeId: null,
        plannedPaymentId: null,
        mandateReference: null,
        // Transfers keep the statement's moments too.
        startedAt: "2026-11-06 10:00:00",
        completedAt: "2026-11-06 10:00:00",
        hasTime: true,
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

    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/imports/preview",
      form({ file: statement(...rows), accountId: revolut.id }),
    );
    const refused = await ws.contributor.request(
      "POST",
      "/imports",
      form({
        file: statement(...rows),
        accountId: plain.id,
      }),
    );
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/imports",
      form({
        file: statement(...rows),
        accountId: revolut.id,
      }),
      201,
    );

    // They are not top-ups: the statement names the other side, the
    // account's crypto, and its everyday money is the only other purpose.
    expect(preview.ownPurposes).toEqual(["current"]);
    expect(
      preview.rows.map((r) => [
        r.toldAccountId,
        r.topUp,
        r.otherPurposes,
        r.needs,
      ]),
    ).toEqual([
      [null, false, [], []],
      [revolut.id, false, ["crypto"], []],
      [revolut.id, false, ["crypto"], []],
    ]);
    expect(refused.status).toBe(400);
    expect(await codeOf(refused)).toBe("errors.importCrypto");
    expect(result).toMatchObject({ added: 1, transfers: 2 });
    const moved = await readTransfers(ws.contributor);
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
        "/imports",
        form({
          file: statement(...rows),
          accountId: ws.cash.id,
          rows: keep && JSON.stringify({ [keep]: { keep: true } }),
        }),
        201,
      );
    const previewRows = (
      ws: Awaited<ReturnType<typeof setupWorkspace>>,
      rows: string[],
    ) =>
      previewOf(ws.contributor, {
        file: statement(...rows),
        accountId: ws.cash.id,
      });
    const entriesOf = (ws: Awaited<ReturnType<typeof setupWorkspace>>) =>
      readEntries(ws.contributor);

    test("are imported, and their completed row fills them in once confirmed a duplicate", async () => {
      const ws = await setupWorkspace(db);

      expect((await previewRows(ws, [PENDING])).rows[0]!.pending).toBe(true);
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
      const preview = await previewRows(ws, [COMPLETED]);
      expect(preview.rows).toEqual([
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
      const later = await previewRows(ws, [
        COMPLETED.replace("-9.66", "-1.00"),
      ]);
      expect(later.rows[0]!.matches).toEqual([]);
    });

    test("a completed row kept as another payment leaves the pending one as it is", async () => {
      const ws = await setupWorkspace(db);
      await importInto(ws, [PENDING]);
      const { rows } = await previewRows(ws, [COMPLETED]);

      expect(await importInto(ws, [COMPLETED], rows[0]!.key)).toMatchObject({
        added: 1,
        updated: 0,
      });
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

      const { rows } = await previewRows(ws, [
        COMPLETED.replace("2026-12-10 07:00:00", "2026-12-09 20:00:00"),
      ]);
      expect(rows[0]!.matches).toEqual([
        expect.objectContaining({ pending: true }),
      ]);
    });

    test("a pending record more than a week older is not the row's", async () => {
      const ws = await setupWorkspace(db);
      await importInto(ws, [PENDING]);

      const { rows } = await previewRows(ws, [
        COMPLETED.replace("2026-12-10 07:00:00", "2026-12-17 07:00:00"),
      ]);
      expect(rows[0]!.matches).toEqual([]);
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
      const send = (row: string, rows?: string) =>
        ws.contributor.json<ImportResult>(
          "POST",
          "/imports",
          form({ file: statement(row), accountId: ws.cash.id, rows }),
          201,
        );
      const pending = topUp("PENDING", "");
      const preview = await previewRows(ws, [pending]);

      expect(
        await send(pending, decideFor(preview, { otherAccountId: bank.id })),
      ).toMatchObject({ transfers: 1 });
      // The completed row finds the pending transfer without its account
      // being picked again.
      const completed = topUp("COMPLETED", "2026-12-09 09:00:00");
      expect((await previewRows(ws, [completed])).rows[0]).toMatchObject({
        needs: ["otherAccount"],
        matches: [expect.objectContaining({ pending: true })],
      });
      expect(await send(completed)).toMatchObject({ transfers: 0, updated: 1 });
      const moved = await readTransfers(ws.contributor);
      expect(moved.map((t) => [t.date, t.amountCents])).toEqual([
        ["2026-12-09", 5000],
      ]);
    });
  });

  test("a top-up's account is one of the workspace's, in the same currency", async () => {
    const ws = await setupWorkspace(db);
    await ws.admin.json("PUT", "/currencies", { enabled: ["EUR", "USD"] });
    const add = (body: object) =>
      ws.admin.json<Account>("POST", "/expenses/accounts", body, 201);
    const usd = await add({ name: "Dollars", kind: "bank", currency: "USD" });
    const savings = await add({
      name: "Savings",
      kind: "bank",
      purposes: ["current", "deposit"],
    });
    const fields = {
      file: statement(
        "Topup,Current,2026-11-06 10:00:00,2026-11-06 10:00:00,Top-up,50,0,EUR,COMPLETED,150",
      ),
      accountId: ws.cash.id,
    };
    const preview = await previewOf(ws.contributor, fields);
    const key = preview.rows[0]!.key;

    for (const [decision, field, code] of [
      [{}, "otherAccountId", "errors.importAccount"],
      // Cash to its own everyday money moves nothing.
      [
        { otherAccountId: ws.cash.id },
        "otherAccountId",
        "errors.sameTransferSide",
      ],
      [{ otherAccountId: usd.id }, "otherAccountId", "errors.importCurrency"],
      [
        { otherAccountId: crypto.randomUUID() },
        "otherAccountId",
        "errors.account",
      ],
      [{ otherAccountId: savings.id }, "otherPurpose", "errors.importPurpose"],
      [
        { otherAccountId: savings.id, otherPurpose: "etf" },
        "otherPurpose",
        "errors.accountPurpose",
      ],
    ] as const) {
      const res = await ws.contributor.request(
        "POST",
        "/imports",
        form({ ...fields, rows: JSON.stringify({ [key]: decision }) }),
      );
      expect(await res.json()).toMatchObject({
        code,
        issues: [{ path: `form.rows.${key}.${field}`, message: code }],
      });
    }
    const badId = await ws.contributor.request(
      "POST",
      "/imports",
      form({
        ...fields,
        rows: JSON.stringify({ [key]: { otherAccountId: "nope" } }),
      }),
    );
    expect(await codeOf(badId)).toBe("errors.account");

    // From the deposit; or, after all, income from outside the household.
    const fromDeposit = await previewOf(ws.contributor, {
      ...fields,
      rows: JSON.stringify({
        [key]: { otherAccountId: savings.id, otherPurpose: "deposit" },
      }),
    });
    expect(fromDeposit.rows[0]).toMatchObject({
      otherAccountId: savings.id,
      otherPurposes: ["current", "deposit"],
      needs: [],
    });
    expect(
      await ws.contributor.json<ImportResult>(
        "POST",
        "/imports",
        form({
          ...fields,
          rows: JSON.stringify({ [key]: { otherAccountId: null } }),
        }),
        201,
      ),
    ).toMatchObject({ added: 1, transfers: 0 });
  });
});

describe("duplicates", () => {
  test("overlapping statements add each row once", async () => {
    const ws = await setupWorkspace(db);
    const fields = { accountId: ws.cash.id };
    await ws.contributor.json(
      "POST",
      "/imports",
      form({ file: statement(ROWS[0]!, ROWS[1]!), ...fields }),
      201,
    );

    const later = statement(ROWS[1]!, ROWS[2]!);
    const preview = await ws.contributor.json<ImportPreview>(
      "POST",
      "/imports/preview",
      form({ file: later, accountId: ws.cash.id }),
    );
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/imports",
      form({ file: later, ...fields }),
      201,
    );

    expect(preview.duplicates).toBe(1);
    expect(preview.rows.map((r) => [r.date, r.matches])).toEqual([
      ["2026-11-04", []],
    ]);
    expect(result).toMatchObject({ added: 1, duplicates: 1 });
  });

  test("rows like entries added by hand wait for the user to keep them", async () => {
    const ws = await setupWorkspace(db);
    const byHand = (over: object) =>
      ws.contributor.json<Transaction>(
        "POST",
        "/transactions",
        {
          groupId: ws.g1.id,
          categoryId: "groceries",
          date: "2026-11-02",
          amountCents: 1234,
          ...sides("expense", ws.cash.id),
          ...over,
        },
        201,
      );
    const rewe = await byHand({ place: "rewe", note: "by hand" });
    const unnamed = await byHand({ date: "2026-11-08", amountCents: 700 });
    // Another kind is another payment.
    await byHand({
      categoryId: "salary",
      ...sides("income", ws.cash.id),
      date: "2026-11-04",
      amountCents: 500,
    });
    const rows = [
      ...ROWS,
      "Card Payment,Current,2026-11-08 10:00:00,2026-11-08 10:00:00,,-7,0,EUR,COMPLETED,1",
    ];

    const preview = await previewOf(ws.contributor, {
      file: statement(...rows),
      accountId: ws.cash.id,
    });
    // Someone who does not see them is not asked.
    const blind = await previewOf(ws.other, {
      file: statement(...rows),
      accountId: ws.cash.id,
    });

    expect(
      suspectsOf(preview).map(({ date, amountCents, place, matches }) => ({
        date,
        amountCents,
        place,
        matches,
      })),
    ).toEqual([
      {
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
    expect(suspectsOf(blind)).toEqual([]);

    // The unnamed one is a separate payment; the Rewe one is the same.
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/imports",
      form({
        file: statement(...rows),
        accountId: ws.cash.id,
        rows: JSON.stringify({ [suspectsOf(preview)[1]!.key]: { keep: true } }),
      }),
      201,
    );
    expect(result).toMatchObject({ added: 3, duplicates: 1 });
    const entries = await readEntries(ws.contributor);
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
        "/transactions",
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
    const fields = { file: statement(...rows), accountId: ws.cash.id };
    const open = await previewOf(ws.contributor, fields);
    const picked = {
      ...fields,
      rows: decideFor(open, { otherAccountId: bank.id }),
    };
    const preview = await previewOf(ws.contributor, picked);
    const blind = await previewOf(ws.other, picked);

    expect(suspectsOf(preview).map((s) => s.date)).toEqual([
      "2026-11-06",
      "2026-11-07",
    ]);
    expect(suspectsOf(preview)[1]!.matches).toHaveLength(1);
    // Without an account picked, a transfer of either account fits.
    expect(suspectsOf(open)[1]!.matches).toHaveLength(1);
    expect(suspectsOf(blind)).toEqual([]);

    const kept = await ws.contributor.json<ImportResult>(
      "POST",
      "/imports",
      form({
        ...fields,
        rows: decideFor(preview, { otherAccountId: bank.id, keep: true }),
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
      const fields = { accountId: bank.id };

      const preview = await previewOf(ws.contributor, {
        file: sparkasse(...ROWS),
        ...fields,
      });
      const result = await ws.contributor.json<ImportResult>(
        "POST",
        "/imports",
        form({ file: sparkasse(...ROWS), ...fields }),
        201,
      );
      const again = await ws.contributor.json<ImportResult>(
        "POST",
        "/imports",
        form({ file: sparkasse(...ROWS), ...fields }),
        201,
      );

      expect(preview).toMatchObject({
        format: "sparkasse",
        skipped: 0,
        from: "2026-11-26",
        till: "2026-12-07",
      });
      // The IBANs tell the other accounts: nothing to pick.
      expect(
        preview.rows.map((r) => [r.date, r.toldAccountId, r.pending, r.needs]),
      ).toEqual([
        ["2026-11-26", null, false, []],
        ["2026-12-01", tradeRepublic.id, false, []],
        ["2026-12-01", null, false, []],
        ["2026-12-05", revolut.id, false, []],
        ["2026-12-07", null, true, []],
      ]);
      expect(result).toMatchObject({
        format: "sparkasse",
        added: 3,
        transfers: 2,
        duplicates: 0,
        skipped: 0,
      });
      expect(again).toMatchObject({ added: 0, transfers: 0, duplicates: 5 });

      const moves = await readTransfers(ws.contributor);
      expect(
        moves
          .toSorted((a, b) => a.date.localeCompare(b.date))
          .map((t) => [t.date, t.fromAccountId, t.toAccountId, t.amountCents]),
      ).toEqual([
        ["2026-12-01", bank.id, tradeRepublic.id, 20000],
        ["2026-12-05", bank.id, revolut.id, 10000],
      ]);
      const entries = await readEntries(ws.contributor);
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
      const fields = { accountId: bank.id };
      const [, toTr] = ROWS;

      // Oldest first.
      const earlier = toTr!.with(4, "DATUM 01.11.2026, 10.00 UHR");
      const both = await previewOf(ws.contributor, {
        file: sparkasse(toTr!, earlier),
        ...fields,
      });
      expect(both.rows.map((r) => r.date)).toEqual([
        "2026-11-01",
        "2026-12-01",
      ]);
      const preview = await previewOf(ws.contributor, {
        file: sparkasse(...ROWS),
        ...fields,
      });
      const choice = preview.rows.find((r) => r.needs.length > 0)!;
      expect(choice).toEqual({
        key: expect.any(String),
        date: "2026-12-01",
        kind: "expense",
        amountCents: 20000,
        currency: "EUR",
        place: "Max Mustermann",
        details: "top-up 0001 DATUM 01.12.2026, 14.14 UHR",
        pending: false,
        toldAccountId: tr.id,
        topUp: false,
        otherAccountId: tr.id,
        otherPurposes: ["deposit", "etf"],
        needs: ["otherPurpose"],
        matches: [],
      });
      const key = choice.key;
      for (const [rows, code] of [
        [undefined, "errors.importPurpose"],
        ["not json", "errors.importRows"],
        [
          JSON.stringify({ [key]: { otherPurpose: "current" } }),
          "errors.accountPurpose",
        ],
      ] as const) {
        const res = await ws.contributor.request(
          "POST",
          "/imports",
          form({ file: sparkasse(toTr!), ...fields, rows }),
        );
        expect(await codeOf(res)).toBe(code);
      }
      // Into an account of several purposes, each row says which it is of.
      const intoSavings = { file: sparkasse(ROWS[0]!), accountId: tr.id };
      const savingsPreview = await previewOf(ws.contributor, intoSavings);
      expect(savingsPreview.ownPurposes).toEqual(["deposit", "etf"]);
      expect(savingsPreview.rows[0]!.needs).toEqual(["ownPurpose"]);
      const unpicked = await ws.contributor.request(
        "POST",
        "/imports",
        form(intoSavings),
      );
      expect(await unpicked.json()).toMatchObject({
        code: "errors.importPurpose",
        issues: [
          { path: `form.rows.${savingsPreview.rows[0]!.key}.ownPurpose` },
        ],
      });
      const wrong = await ws.contributor.request(
        "POST",
        "/imports",
        form({
          ...intoSavings,
          rows: decideFor(savingsPreview, { ownPurpose: "current" }),
        }),
      );
      expect(await codeOf(wrong)).toBe("errors.accountPurpose");

      const result = await ws.contributor.json<ImportResult>(
        "POST",
        "/imports",
        form({
          file: sparkasse(...ROWS),
          ...fields,
          rows: JSON.stringify({ [key]: { otherPurpose: "etf" } }),
        }),
        201,
      );
      expect(result).toMatchObject({ added: 3, transfers: 2 });
      const moves = await readTransfers(ws.contributor);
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
      const later = await previewOf(ws.contributor, {
        file: sparkasse(...ROWS),
        ...fields,
      });
      expect(later.rows).toEqual([]);
    });

    test("a transfer looks like one added by hand", async () => {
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
        "/transactions",
        {
          groupId: ws.g1.id,
          date: "2026-12-01",
          fromAccountId: bank.id,
          fromPurpose: "current",
          toAccountId: tr.id,
          toPurpose: "deposit",
          amountCents: 20000,
          note: "By hand",
        },
        201,
      );
      const preview = await previewOf(ws.contributor, {
        file: sparkasse(ROWS[1]!),
        accountId: bank.id,
      });
      expect(suspectsOf(preview)).toEqual([
        expect.objectContaining({
          date: "2026-12-01",
          toldAccountId: tr.id,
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
      const topUp = {
        file: statement(
          "Topup,Current,2026-12-05 19:02:00,2026-12-05 19:02:05,Top-up by *8669,100,0,EUR,COMPLETED,100",
        ),
        accountId: revolut.id,
      };
      await ws.contributor.json<ImportResult>(
        "POST",
        "/imports",
        form({
          ...topUp,
          rows: decideFor(await previewOf(ws.contributor, topUp), {
            otherAccountId: bank.id,
          }),
        }),
        201,
      );

      const preview = await previewOf(ws.contributor, {
        file: sparkasse(ROWS[0]!),
        accountId: bank.id,
      });
      expect(suspectsOf(preview)).toMatchObject([
        { date: "2026-12-05", amountCents: 10000, toldAccountId: revolut.id },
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
        "/imports",
        form({
          file: sparkasse(ROWS[0]!),
          accountId: bank.id,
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
    // Added by hand before the statement.
    const byHand = await ws.contributor.json<Transaction>(
      "POST",
      "/transactions",
      {
        groupId: ws.g1.id,
        date: "2026-11-20",
        fromAccountId: bank.id,
        fromPurpose: "current",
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
    const preview = await previewOf(ws.contributor, {
      file: sparkasse(...rows),
      accountId: bank.id,
    });
    expect(preview.rows.filter((r) => r.toldAccountId)).toHaveLength(4);
    expect(suspectsOf(preview).map((s) => s.date)).toEqual(["2026-11-20"]);
    const plan = preview.rows.find((r) => r.date === "2026-11-12")!;
    expect(plan.toldAccountId).toBe(broker.id);

    expect(
      await ws.contributor.json<ImportResult>(
        "POST",
        "/imports",
        form({
          file: sparkasse(...rows),
          accountId: bank.id,
          rows: JSON.stringify({ [plan.key]: { otherPurpose: "etf" } }),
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
    const revolutFields = {
      file: statement(...revolutRows),
      accountId: revolut.id,
    };
    const revolutPreview = await previewOf(ws.contributor, revolutFields);
    // The top-up finds Sparkasse's transfer without its account being picked.
    expect(revolutPreview.rows.map((r) => [r.topUp, r.matches.length])).toEqual(
      [
        [false, 0],
        [true, 1],
        [false, 0],
      ],
    );
    expect(
      await ws.contributor.json<ImportResult>(
        "POST",
        "/imports",
        form(revolutFields),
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
    const moved = await readTransfers(ws.contributor);
    // The transfer added by hand stands for its row.
    expect(moved.filter((t) => t.date === "2026-11-20")).toEqual([
      expect.objectContaining({ id: byHand.id, toPurpose: "deposit" }),
    ]);
    expect(moved.find((t) => t.date === "2026-11-12")!.toPurpose).toBe("etf");
  });
});
