import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import { plannedPayments, transactions } from "@/db/schema";
import type {
  Account,
  ErrorResponse,
  ImportResult,
  PlannedPayment,
  SavingsGoal,
  Transaction,
  UpcomingPayment,
} from "@/types/responses";
import { type Browser, setupWorkspace, sides } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

type Ws = Awaited<ReturnType<typeof setupWorkspace>>;

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

/** The kindergarten fee: an expense from cash at "Kita", 250 €. */
const fee = (ws: Ws, date: string, over: object = {}) => ({
  groupId: ws.g1.id,
  categoryId: "kids",
  date,
  amountCents: 25000,
  place: "Kita",
  allowDuplicate: true,
  ...sides("expense", ws.cash.id),
  ...over,
});

const add = (who: Browser, body: object) =>
  who.json<Transaction>("POST", "/transactions", body, 201);

const edit = (who: Browser, id: string, body: object) =>
  who.json<Transaction>("PUT", `/transactions/${id}`, body);

const plansOf = (who: Browser) =>
  who.json<PlannedPayment[]>("GET", "/expenses/planned");

const upcoming = (who: Browser, from: string, to: string) =>
  who.json<UpcomingPayment[]>(
    "GET",
    `/expenses/planned/upcoming?from=${from}&to=${to}`,
  );

const linkedOf = async (who: Browser) =>
  (await who.json<Transaction[]>("GET", "/transactions")).map((t) => [
    t.date,
    t.plannedPaymentId,
  ]);

describe("planned payments", () => {
  test("marking a transaction makes one, and links the others like it, one per month", async () => {
    const ws = await setupWorkspace(db);
    await add(ws.contributor, fee(ws, "2026-01-05"));
    const feb = await add(ws.contributor, fee(ws, "2026-02-06"));
    await add(ws.contributor, fee(ws, "2026-02-20")); // a second one that month
    await add(ws.contributor, fee(ws, "2026-01-09", { amountCents: 100 }));

    const marked = await edit(ws.contributor, feb.id, {
      ...fee(ws, "2026-02-06"),
      plannedInterval: 1,
    });
    const [plan] = await plansOf(ws.viewer);
    expect(marked.plannedPaymentId).toBe(plan!.id);
    expect(plan).toMatchObject({
      userId: ws.users.contributor.id,
      groupId: ws.g1.id,
      kind: "expense",
      ...sides("expense", ws.cash.id),
      categoryId: "kids",
      amountCents: 25000,
      amountChanges: [],
      currency: "EUR",
      anchorDate: "2026-02-06",
      startDate: null,
      intervalMonths: 1,
      endDate: null,
      lastDate: "2026-02-06",
      count: 2,
    });
    expect(await linkedOf(ws.viewer)).toEqual([
      ["2026-01-05", plan!.id],
      ["2026-01-09", null],
      ["2026-02-06", plan!.id],
      ["2026-02-20", null],
    ]);
    // Others' groups' planned payments stay hidden.
    expect(await plansOf(ws.other)).toEqual([]);
  });

  test("upcoming are the occurrences no transaction of their period fulfils", async () => {
    const ws = await setupWorkspace(db);
    const jan = await add(ws.contributor, {
      ...fee(ws, "2026-01-31"),
      plannedInterval: 1,
    });
    // March's arrived early in the month; April and May are still expected.
    await add(ws.contributor, fee(ws, "2026-03-02"));
    const expected = await upcoming(ws.viewer, "2026-02-01", "2026-05-31");
    expect(expected.map((u) => u.date)).toEqual([
      "2026-02-28",
      "2026-04-30",
      "2026-05-31",
    ]);
    expect(expected[0]).toEqual({
      plannedPaymentId: jan.plannedPaymentId!,
      groupId: ws.g1.id,
      kind: "expense",
      ...sides("expense", ws.cash.id),
      placeId: jan.placeId,
      categoryId: "kids",
      amountCents: 25000,
      currency: "EUR",
      note: "",
      date: "2026-02-28",
    });
  });

  test("a new transaction like it links when its period is open", async () => {
    const ws = await setupWorkspace(db);
    const jan = await add(ws.contributor, {
      ...fee(ws, "2026-01-05"),
      plannedInterval: 3,
    });
    const planId = jan.plannedPaymentId;
    // January to March is one period: already fulfilled.
    expect(
      (await add(ws.contributor, fee(ws, "2026-03-05"))).plannedPaymentId,
    ).toBeNull();
    expect(
      (await add(ws.contributor, fee(ws, "2026-04-05"))).plannedPaymentId,
    ).toBe(planId);
    // Another amount, place or account is not it.
    for (const over of [
      { amountCents: 25001 },
      { place: "Zoo" },
      sides("income", ws.cash.id),
    ]) {
      const other = await add(ws.contributor, {
        ...fee(ws, "2026-07-05", over),
        categoryId:
          "toAccountId" in over && over.toAccountId ? "salary" : "kids",
      });
      expect(other.plannedPaymentId).toBeNull();
    }
    // Without a start, earlier periods are its too.
    expect(
      (await add(ws.contributor, fee(ws, "2025-12-05"))).plannedPaymentId,
    ).toBe(planId);
  });

  test("statement rows like it link when imported", async () => {
    const ws = await setupWorkspace(db);
    await add(ws.contributor, {
      groupId: ws.g1.id,
      categoryId: "salary",
      date: "2026-10-28",
      amountCents: 100000,
      place: "Employer",
      plannedInterval: 1,
      ...sides("income", ws.cash.id),
    });
    const csv = [
      "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance",
      "Transfer,Current,2026-11-03 10:00:00,2026-11-03 10:00:01,Employer,1000,0,EUR,COMPLETED,1100",
      "Card Payment,Current,2026-11-04 10:00:00,2026-11-04 10:00:00,Rewe,-5,0,EUR,COMPLETED,1095",
    ].join("\n");
    const data = new FormData();
    data.append("file", new File([csv], "statement.csv", { type: "text/csv" }));
    data.append("accountId", ws.cash.id);
    const result = await ws.contributor.json<ImportResult>(
      "POST",
      "/imports",
      data,
      201,
    );
    expect(result).toMatchObject({ added: 2, planned: 1 });
    const [plan] = await plansOf(ws.viewer);
    expect(plan).toMatchObject({ count: 2, lastDate: "2026-11-03" });
    expect(await upcoming(ws.viewer, "2026-11-01", "2026-11-30")).toEqual([]);
  });

  test("marking again links to the one with its template, or changes how often it repeats", async () => {
    const ws = await setupWorkspace(db);
    const jan = await add(ws.contributor, {
      ...fee(ws, "2026-01-05"),
      plannedInterval: 1,
    });
    // Added unmarked into a filled month, then marked: the same planned payment, now quarterly.
    const twin = await add(ws.contributor, fee(ws, "2026-01-20"));
    expect(twin.plannedPaymentId).toBeNull();
    const linked = await edit(ws.contributor, twin.id, {
      ...fee(ws, "2026-01-20"),
      plannedInterval: 3,
    });
    expect(linked.plannedPaymentId).toBe(jan.plannedPaymentId);
    // Marked again: only how often it repeats changes.
    await edit(ws.contributor, jan.id, {
      ...fee(ws, "2026-01-05"),
      plannedInterval: 6,
    });
    // Left out, nothing changes.
    await edit(ws.contributor, jan.id, fee(ws, "2026-01-05", { note: "Jan" }));
    const plans = await plansOf(ws.viewer);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ intervalMonths: 6, count: 2 });

    // One a day: a twin of the same day stays unlinked.
    const sameDay = await add(ws.contributor, fee(ws, "2026-01-05"));
    const kept = await edit(ws.contributor, sameDay.id, {
      ...fee(ws, "2026-01-05"),
      plannedInterval: 6,
    });
    expect(kept.plannedPaymentId).toBeNull();
  });

  test("unmarking unlinks; the last one takes its planned payment along", async () => {
    const ws = await setupWorkspace(db);
    const jan = await add(ws.contributor, {
      ...fee(ws, "2026-01-05"),
      plannedInterval: 1,
    });
    const feb = await add(ws.contributor, fee(ws, "2026-02-05"));
    expect(feb.plannedPaymentId).toBe(jan.plannedPaymentId);

    const unmarked = await edit(ws.contributor, feb.id, {
      ...fee(ws, "2026-02-05"),
      plannedInterval: null,
    });
    expect(unmarked.plannedPaymentId).toBeNull();
    expect(await plansOf(ws.viewer)).toHaveLength(1);
    await edit(ws.contributor, jan.id, {
      ...fee(ws, "2026-01-05"),
      plannedInterval: null,
    });
    expect(await plansOf(ws.viewer)).toEqual([]);
    // Unmarking one that is not planned changes nothing.
    const again = await edit(ws.contributor, jan.id, {
      ...fee(ws, "2026-01-05"),
      plannedInterval: null,
    });
    expect(again.plannedPaymentId).toBeNull();
  });

  test("the admin changes and deletes them", async () => {
    const ws = await setupWorkspace(db);
    const jan = await add(ws.contributor, {
      ...fee(ws, "2026-01-05"),
      plannedInterval: 1,
      note: "Kita",
    });
    const id = jan.plannedPaymentId!;
    const change = {
      groupId: ws.g1.id,
      amountCents: 26000,
      amountChanges: [],
      note: "Kita, more",
      startDate: "2026-01-05",
      intervalMonths: 1,
      endDate: "2026-02-28",
    };
    expect(
      (await ws.contributor.request("PUT", `/expenses/planned/${id}`, change))
        .status,
    ).toBe(403);
    const changed = await ws.admin.json<PlannedPayment>(
      "PUT",
      `/expenses/planned/${id}`,
      change,
    );
    expect(changed).toMatchObject({ ...change, spreadMonthly: true, count: 1 });
    // Whether it is spread is kept unless said.
    const whole = await ws.admin.json<PlannedPayment>(
      "PUT",
      `/expenses/planned/${id}`,
      { ...change, spreadMonthly: false },
    );
    expect(whole.spreadMonthly).toBe(false);
    expect(
      (
        await ws.admin.json<PlannedPayment>(
          "PUT",
          `/expenses/planned/${id}`,
          change,
        )
      ).spreadMonthly,
    ).toBe(false);
    // Ended: nothing is expected after its end, and nothing later links.
    expect(
      (await upcoming(ws.viewer, "2026-02-01", "2026-06-30")).map(
        (u) => u.date,
      ),
    ).toEqual(["2026-02-05"]);
    const late = await add(
      ws.contributor,
      fee(ws, "2026-04-05", { amountCents: 26000 }),
    );
    expect(late.plannedPaymentId).toBeNull();
    await ws.contributor.json(
      "POST",
      "/transactions",
      fee(ws, "2026-02-10", { amountCents: 26000 }),
      201,
    );
    await ws.contributor.json(
      "POST",
      "/transactions",
      fee(ws, "2026-05-10", { amountCents: 26000 }),
      201,
    );
    // Marking a twin links only up to the end.
    const twin = await add(
      ws.contributor,
      fee(ws, "2026-01-25", { amountCents: 26000 }),
    );
    await ws.admin.json("PUT", `/expenses/planned/${id}`, {
      ...change,
      amountCents: 25000,
    });
    await edit(ws.contributor, twin.id, {
      ...fee(ws, "2026-01-25"),
      plannedInterval: 1,
    });

    const bad = await ws.admin.request("PUT", `/expenses/planned/${id}`, {
      ...change,
      endDate: "2025-12-31",
    });
    expect(await codeOf(bad)).toBe("errors.endDate");
    const missing = await ws.admin.request(
      "PUT",
      "/expenses/planned/00000000-0000-4000-8000-000000000000",
      change,
    );
    expect(missing.status).toBe(404);

    expect(
      (await ws.contributor.request("DELETE", `/expenses/planned/${id}`))
        .status,
    ).toBe(403);
    expect(
      (await ws.admin.request("DELETE", `/expenses/planned/${id}`)).status,
    ).toBe(204);
    expect(await plansOf(ws.viewer)).toEqual([]);
    const all = await ws.viewer.json<Transaction[]>("GET", "/transactions");
    expect(all.every((t) => t.plannedPaymentId === null)).toBe(true);
  });

  test("its amount changes from a transaction's day on, and earlier months keep theirs", async () => {
    const ws = await setupWorkspace(db);
    const phone = (date: string, amountCents: number, over: object = {}) =>
      fee(ws, date, { place: "Phone", amountCents, ...over });
    const jan = await add(ws.contributor, {
      ...phone("2026-01-10", 4000),
      plannedInterval: 1,
    });
    const planId = jan.plannedPaymentId;
    // The price went up: April's is not it until marked so.
    const apr = await add(ws.contributor, phone("2026-04-10", 5000));
    expect(apr.plannedPaymentId).toBeNull();
    const raised = await edit(ws.contributor, apr.id, {
      ...phone("2026-04-10", 5000),
      plannedInterval: 1,
      plannedFromHere: true,
    });
    expect(raised.plannedPaymentId).toBe(planId);
    const [plan] = await plansOf(ws.viewer);
    expect(plan).toMatchObject({
      amountCents: 4000,
      amountChanges: [{ fromDate: "2026-04-10", amountCents: 5000 }],
    });
    // February and March are still expected at the old price, May on at the new one.
    expect(
      (await upcoming(ws.viewer, "2026-02-01", "2026-05-31")).map((u) => [
        u.date,
        u.amountCents,
      ]),
    ).toEqual([
      ["2026-02-10", 4000],
      ["2026-03-10", 4000],
      ["2026-05-10", 5000],
    ]);
    // New ones link at the amount of their day.
    expect(
      (await add(ws.contributor, phone("2026-03-12", 4000))).plannedPaymentId,
    ).toBe(planId);
    expect(
      (await add(ws.contributor, phone("2026-05-12", 4000))).plannedPaymentId,
    ).toBeNull();
    expect(
      (await add(ws.contributor, phone("2026-06-12", 5000))).plannedPaymentId,
    ).toBe(planId);

    // Not marked yet, a new price links to the one moving its money in its period.
    const aug = await add(ws.contributor, phone("2026-08-10", 5500));
    await edit(ws.contributor, aug.id, {
      ...phone("2026-08-10", 5500),
      plannedInterval: 1,
      plannedFromHere: true,
    });
    // Marked again on the same day: the change is the new amount.
    await edit(ws.contributor, aug.id, {
      ...phone("2026-08-10", 5600),
      plannedFromHere: true,
    });
    const [again] = await plansOf(ws.viewer);
    expect(again!.amountChanges).toEqual([
      { fromDate: "2026-04-10", amountCents: 5000 },
      { fromDate: "2026-08-10", amountCents: 5600 },
    ]);
    // The same amount needs no change.
    await edit(ws.contributor, jan.id, {
      ...phone("2026-01-10", 4000),
      plannedFromHere: true,
    });
    expect((await plansOf(ws.viewer))[0]!.amountChanges).toHaveLength(2);

    // The admin rewrites the history; one change a day.
    const history = {
      groupId: ws.g1.id,
      amountCents: 4000,
      amountChanges: [{ fromDate: "2026-04-01", amountCents: 5000 }],
      note: "",
      startDate: "2026-01-01",
      intervalMonths: 1,
      endDate: null,
    };
    const rewritten = await ws.admin.json<PlannedPayment>(
      "PUT",
      `/expenses/planned/${planId}`,
      history,
    );
    expect(rewritten).toMatchObject(history);
    const twice = await ws.admin.request("PUT", `/expenses/planned/${planId}`, {
      ...history,
      amountChanges: [
        { fromDate: "2026-04-01", amountCents: 5000 },
        { fromDate: "2026-04-01", amountCents: 6000 },
      ],
    });
    expect(await codeOf(twice)).toBe("errors.amountChange");
  });

  test("a transaction marked the last ends it", async () => {
    const ws = await setupWorkspace(db);
    const jan = await add(ws.contributor, {
      ...fee(ws, "2026-01-05"),
      plannedInterval: 1,
    });
    const mar = await add(ws.contributor, fee(ws, "2026-03-05"));
    await edit(ws.contributor, mar.id, {
      ...fee(ws, "2026-03-05"),
      plannedLast: true,
    });
    const [plan] = await plansOf(ws.viewer);
    expect(plan!.endDate).toBe("2026-03-05");
    // Nothing is expected after it, and nothing later links.
    expect(
      (await upcoming(ws.viewer, "2026-01-01", "2026-06-30")).map(
        (u) => u.date,
      ),
    ).toEqual(["2026-02-05"]);
    expect(
      (await add(ws.contributor, fee(ws, "2026-04-05"))).plannedPaymentId,
    ).toBeNull();
    // Unticked on another month's transaction, it stays; on its own month's, it goes.
    await edit(ws.contributor, jan.id, {
      ...fee(ws, "2026-01-05"),
      plannedLast: false,
    });
    expect((await plansOf(ws.viewer))[0]!.endDate).toBe("2026-03-05");
    await edit(ws.contributor, mar.id, {
      ...fee(ws, "2026-03-05"),
      plannedLast: false,
    });
    expect((await plansOf(ws.viewer))[0]!.endDate).toBeNull();

    // Not before its start.
    await ws.admin.json("PUT", `/expenses/planned/${jan.plannedPaymentId}`, {
      groupId: ws.g1.id,
      amountCents: 25000,
      amountChanges: [],
      note: "",
      startDate: "2026-03-01",
      intervalMonths: 1,
      endDate: null,
    });
    const early = await ws.contributor.request(
      "PUT",
      `/transactions/${jan.id}`,
      { ...fee(ws, "2026-01-05"), plannedLast: true },
    );
    expect(await codeOf(early)).toBe("errors.endDate");

    // A new one may be its own last right away.
    const once = await add(ws.contributor, {
      ...fee(ws, "2026-05-05", { place: "Zoo" }),
      plannedInterval: 12,
      plannedLast: true,
    });
    const made = (await plansOf(ws.viewer)).find(
      (p) => p.id === once.plannedPaymentId,
    );
    expect(made!.endDate).toBe("2026-05-05");
  });

  test("without a start it is expected from the first transaction on", async () => {
    const ws = await setupWorkspace(db);
    await add(ws.contributor, fee(ws, "2026-01-20", { place: "Rewe" }));
    await add(ws.contributor, { ...fee(ws, "2026-03-05"), plannedInterval: 1 });
    expect(
      (await upcoming(ws.viewer, "2025-10-01", "2026-03-31")).map(
        (u) => u.date,
      ),
    ).toEqual(["2026-01-05", "2026-02-05"]);
  });

  test("two contracts with one payee stay apart by their mandates, and each follows its own price", async () => {
    const ws = await setupWorkspace(db);
    const OWN = "DE30100000001111111111";
    const bank = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "Sparkasse", kind: "bank", iban: OWN },
      201,
    );
    const PAYEE = "ALLIANZ VERSICHERUNGS-AG MUNCHEN";
    const HOUSEHOLD = "SA01A000000085011897";
    const LIABILITY = "SA01A000000085008595";
    const debit = (booked: string, mandate: string, amount: string) => [
      OWN,
      booked,
      "FOLGELASTSCHRIFT",
      `Vertrag ${mandate}`,
      mandate,
      PAYEE,
      "DE70700500000004306142",
      amount,
      "EUR",
      "Umsatz gebucht",
    ];
    const importRows = (...rows: string[][]) => {
      const lines = [
        [
          "Auftragskonto",
          "Buchungstag",
          "Buchungstext",
          "Verwendungszweck",
          "Mandatsreferenz",
          "Beguenstigter/Zahlungspflichtiger",
          "Kontonummer/IBAN",
          "Betrag",
          "Waehrung",
          "Info",
        ],
        ...rows,
      ].map((r) => r.map((f) => `"${f}"`).join(";"));
      const data = new FormData();
      data.append("file", new File([lines.join("\r\n")], "umsaetze.csv"));
      data.append("accountId", bank.id);
      return ws.contributor.json<ImportResult>("POST", "/imports", data, 201);
    };
    const november = [
      debit("02.11.26", HOUSEHOLD, "-10,93"),
      debit("02.11.26", LIABILITY, "-7,74"),
    ];
    await importRows(...november);
    const imported = await ws.contributor.json<Transaction[]>(
      "GET",
      "/transactions",
    );
    expect(imported.map((t) => [t.amountCents, t.mandateReference])).toEqual(
      expect.arrayContaining([
        [1093, HOUSEHOLD],
        [774, LIABILITY],
      ]),
    );
    for (const t of imported) {
      await edit(ws.contributor, t.id, {
        groupId: ws.g1.id,
        categoryId: "insurance",
        date: t.date,
        amountCents: t.amountCents,
        place: PAYEE,
        ...sides("expense", bank.id),
        plannedInterval: 1,
      });
    }
    const planOf = async (mandate: string) =>
      (await plansOf(ws.viewer)).find((p) => p.mandateReference === mandate)!;
    const household = await planOf(HOUSEHOLD);
    const liability = await planOf(LIABILITY);
    expect([household.amountCents, liability.amountCents]).toEqual([1093, 774]);

    // December: the liability insurance costs more; it still is its own.
    const december = [
      debit("01.12.26", HOUSEHOLD, "-10,93"),
      debit("01.12.26", LIABILITY, "-8,74"),
    ];
    expect(await importRows(...november, ...december)).toMatchObject({
      added: 2,
      planned: 2,
    });
    expect(await planOf(LIABILITY)).toMatchObject({
      id: liability.id,
      amountCents: 774,
      amountChanges: [{ fromDate: "2026-12-01", amountCents: 874 }],
      count: 2,
    });
    expect(await planOf(HOUSEHOLD)).toMatchObject({
      id: household.id,
      amountChanges: [],
      count: 2,
    });
    expect(
      (await upcoming(ws.viewer, "2026-11-01", "2027-01-31")).map((u) => [
        u.plannedPaymentId,
        u.amountCents,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [household.id, 1093],
        [liability.id, 874],
      ]),
    );
    expect(await upcoming(ws.viewer, "2026-11-01", "2026-12-31")).toEqual([]);

    // A third contract with the payee is none of theirs, even marked as a new price.
    const ACCIDENT = "SA01A000000085099999";
    await importRows(debit("04.01.27", ACCIDENT, "-5,00"));
    const accident = (
      await ws.contributor.json<Transaction[]>("GET", "/transactions")
    ).find((t) => t.mandateReference === ACCIDENT)!;
    expect(accident.plannedPaymentId).toBeNull();
    const own = await edit(ws.contributor, accident.id, {
      groupId: ws.g1.id,
      categoryId: "insurance",
      date: accident.date,
      amountCents: 500,
      place: PAYEE,
      ...sides("expense", bank.id),
      plannedInterval: 1,
      plannedFromHere: true,
    });
    expect([household.id, liability.id]).not.toContain(own.plannedPaymentId);
    expect(await planOf(ACCIDENT)).toMatchObject({
      id: own.plannedPaymentId,
      amountCents: 500,
    });
    expect((await planOf(HOUSEHOLD)).amountChanges).toEqual([]);

    // One added by hand names no mandate: a new price goes to a plan moving its money.
    const byHand = await add(ws.contributor, {
      groupId: ws.g1.id,
      categoryId: "insurance",
      date: "2027-02-01",
      amountCents: 1193,
      place: PAYEE,
      ...sides("expense", bank.id),
      plannedInterval: 1,
      plannedFromHere: true,
    });
    expect([household.id, liability.id]).toContain(byHand.plannedPaymentId!);

    // Planned payments made before mandates were kept take them up when the
    // statement is imported again.
    await db.update(transactions).set({ mandateReference: null });
    await db.update(plannedPayments).set({ mandateReference: null });
    expect(await importRows(...november, ...december)).toMatchObject({
      added: 0,
    });
    expect((await planOf(HOUSEHOLD)).id).toBe(household.id);
    expect((await planOf(LIABILITY)).id).toBe(liability.id);
  });

  test("the admin adds one by hand, before any transaction of it", async () => {
    const ws = await setupWorkspace(db);
    const create = (who: Browser, body: object) =>
      who.request("POST", "/expenses/planned", body);
    const swimming = {
      groupId: ws.g1.id,
      ...sides("expense", ws.cash.id),
      categoryId: "kids",
      place: "Schwimmschule",
      amountCents: 12000,
      note: "Swimming",
      anchorDate: "2027-02-15",
      intervalMonths: 6,
    };
    const res = await create(ws.admin, swimming);
    expect(res.status).toBe(201);
    const made = (await res.json()) as PlannedPayment;
    expect(made).toMatchObject({
      userId: ws.users.admin.id,
      groupId: ws.g1.id,
      kind: "expense",
      ...sides("expense", ws.cash.id),
      placeId: expect.any(String),
      categoryId: "kids",
      mandateReference: null,
      amountCents: 12000,
      amountChanges: [],
      currency: "EUR",
      note: "Swimming",
      anchorDate: "2027-02-15",
      startDate: "2027-02-15",
      intervalMonths: 6,
      spreadMonthly: true,
      endDate: null,
      lastDate: null,
      count: 0,
    });
    // Expected from its first due day on, every half year; nothing before.
    expect(
      (await upcoming(ws.viewer, "2026-01-01", "2027-12-31")).map((u) => [
        u.date,
        u.amountCents,
      ]),
    ).toEqual([
      ["2027-02-15", 12000],
      ["2027-08-15", 12000],
    ]);

    // A transaction of a period it covers, already there, links to it.
    await add(
      ws.contributor,
      fee(ws, "2027-01-03", { place: "Strom", amountCents: 6000 }),
    );
    const power = (await (
      await create(ws.admin, {
        ...swimming,
        categoryId: "utilities",
        place: "Strom",
        amountCents: 6000,
        note: "",
        anchorDate: "2026-12-01",
        intervalMonths: 1,
        endDate: "2027-06-30",
      })
    ).json()) as PlannedPayment;
    expect(power).toMatchObject({ count: 1, lastDate: "2027-01-03" });

    // A transfer needs no category.
    const bank = await ws.admin.json<Account>(
      "POST",
      "/expenses/accounts",
      { name: "Bank", kind: "bank" },
      201,
    );
    const toDeposit = await create(ws.admin, {
      groupId: ws.g1.id,
      fromAccountId: ws.cash.id,
      fromPurpose: "current",
      toAccountId: bank.id,
      toPurpose: "current",
      amountCents: 5000,
      anchorDate: "2027-01-01",
      intervalMonths: 3,
      spreadMonthly: false,
    });
    expect(toDeposit.status).toBe(201);
    expect(await toDeposit.json()).toMatchObject({
      kind: "transfer",
      spreadMonthly: false,
      placeId: null,
      categoryId: null,
    });

    expect(
      await codeOf(
        await create(ws.admin, { ...swimming, endDate: "2027-01-31" }),
      ),
    ).toBe("errors.endDate");
    expect(
      await codeOf(await create(ws.admin, { ...swimming, categoryId: null })),
    ).toBe("errors.category");
    expect(
      await codeOf(await create(ws.admin, { ...swimming, intervalMonths: 2 })),
    ).toBe("errors.interval");
    expect((await create(ws.contributor, swimming)).status).toBe(403);
  });

  test("the interval is validated", async () => {
    const ws = await setupWorkspace(db);
    const res = await ws.contributor.request("POST", "/transactions", {
      ...fee(ws, "2026-01-05"),
      plannedInterval: 2,
    });
    expect(await codeOf(res)).toBe("errors.interval");
  });
});

describe("savings goals", () => {
  test("set per group and month, within the user's groups", async () => {
    const ws = await setupWorkspace(db);
    await ws.contributor.json("PUT", "/budget/goals", {
      groupId: ws.g1.id,
      month: "2026-03",
      amountCents: 50000,
    });
    await ws.contributor.json("PUT", "/budget/goals", {
      groupId: ws.g1.id,
      month: "2026-03",
      amountCents: 60000,
    });
    await ws.other.json("PUT", "/budget/goals", {
      groupId: ws.g2.id,
      month: "2026-04",
      amountCents: 100,
    });

    expect(await ws.viewer.json<SavingsGoal[]>("GET", "/budget/goals")).toEqual(
      [
        {
          groupId: ws.g1.id,
          month: "2026-03",
          amountCents: 60000,
          saved: false,
        },
      ],
    );
    // Marked as moved to savings; changing the amount alone keeps the mark.
    const saved = await ws.contributor.json<SavingsGoal>(
      "PUT",
      "/budget/goals",
      {
        groupId: ws.g1.id,
        month: "2026-03",
        amountCents: 60000,
        saved: true,
      },
    );
    expect(saved.saved).toBe(true);
    expect(
      (
        await ws.contributor.json<SavingsGoal>("PUT", "/budget/goals", {
          groupId: ws.g1.id,
          month: "2026-03",
          amountCents: 70000,
        })
      ).saved,
    ).toBe(true);
    expect(
      (
        await ws.contributor.json<SavingsGoal>("PUT", "/budget/goals", {
          groupId: ws.g1.id,
          month: "2026-05",
          amountCents: 1,
          saved: true,
        })
      ).saved,
    ).toBe(true);
    expect(
      await ws.admin.json<SavingsGoal[]>("GET", "/budget/goals"),
    ).toHaveLength(3);

    const bad = await ws.contributor.request("PUT", "/budget/goals", {
      groupId: ws.g2.id,
      month: "2026-03",
      amountCents: 1,
    });
    expect(await codeOf(bad)).toBe("errors.group");
    const badMonth = await ws.contributor.request("PUT", "/budget/goals", {
      groupId: ws.g1.id,
      month: "2026-13",
      amountCents: 1,
    });
    expect(await codeOf(badMonth)).toBe("errors.month");
    expect(
      (
        await ws.viewer.request("PUT", "/budget/goals", {
          groupId: ws.g1.id,
          month: "2026-03",
          amountCents: 1,
        })
      ).status,
    ).toBe(403);
  });
});
