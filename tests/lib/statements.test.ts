import { describe, expect, test } from "bun:test";
import { readStatement, rowMoments } from "@/lib/statements";

const HEADER =
  "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance";

const revolut = (...rows: string[]) => [HEADER, ...rows].join("\n");

describe("readStatement", () => {
  test("reads Revolut: completed and pending rows, fee taken off, sign gives the kind", () => {
    const statement = readStatement(
      revolut(
        "Card Payment,Current,2026-11-01 10:00:00,2026-11-02 09:00:00, Rewe ,-12.34,0.00,EUR,COMPLETED,100",
        "Topup,Current,2026-11-03 10:00:00,2026-11-03 10:00:01,Salary,1000,1.50,eur,COMPLETED,1098.5",
        "Card Payment,Current,2026-11-04T10:00,,Lidl,-5,0,EUR,COMPLETED,1093.5",
        "Card Payment,Current,2026-11-04 10:00:00,,Pending,-5,0,EUR,PENDING,",
        "Card Payment,Current,2026-11-04 10:00:00,,Declined,-5,0,EUR,DECLINED,",
        "Card Payment,Current,2026-11-04 10:00:00,,Zero,-1,-1,EUR,COMPLETED,",
        "Card Payment,Current,2026-11-04 10:00:00,,Bad,abc,0,EUR,COMPLETED,",
        "Card Payment,Current,2026-11-04 10:00:00,,Coin,-1,0,XYZ,COMPLETED,",
        "Card Payment,Current,nope,,Undated,-1,0,EUR,COMPLETED,",
        "Card Payment,Current,2026-11-05 10:00:00,,,-1,,EUR,COMPLETED",
      ),
    );

    expect(statement.format).toBe("revolut");
    expect(statement.skipped).toBe(5);
    expect(statement.rows.map((r) => ({ ...r, key: "k" }))).toEqual([
      {
        date: "2026-11-02",
        key: "k",
        kind: "expense",
        amountCents: 1234,
        currency: "EUR",
        place: "Rewe",
        details: "",
        transfer: false,
        crypto: false,
        pending: false,
        counterpartIban: null,
        mandate: null,
        balanceDate: "2026-11-01",
        startedAt: "2026-11-01 10:00:00",
        completedAt: "2026-11-02 09:00:00",
      },
      {
        date: "2026-11-03",
        key: "k",
        kind: "income",
        amountCents: 99850,
        currency: "EUR",
        place: "Salary",
        details: "",
        transfer: true,
        crypto: false,
        pending: false,
        counterpartIban: null,
        mandate: null,
        balanceDate: "2026-11-03",
        startedAt: "2026-11-03 10:00:00",
        completedAt: "2026-11-03 10:00:01",
      },
      {
        date: "2026-11-04",
        key: "k",
        kind: "expense",
        amountCents: 500,
        currency: "EUR",
        place: "Lidl",
        details: "",
        transfer: false,
        crypto: false,
        pending: false,
        counterpartIban: null,
        mandate: null,
        // Seconds default to 0; no completion time.
        balanceDate: "2026-11-04",
        startedAt: "2026-11-04 10:00:00",
        completedAt: null,
      },
      // Not completed yet: its start day.
      {
        date: "2026-11-04",
        key: "k",
        kind: "expense",
        amountCents: 500,
        currency: "EUR",
        place: "Pending",
        details: "",
        transfer: false,
        crypto: false,
        pending: true,
        counterpartIban: null,
        mandate: null,
        balanceDate: "2026-11-04",
        startedAt: "2026-11-04 10:00:00",
        completedAt: null,
      },
      {
        date: "2026-11-05",
        key: "k",
        kind: "expense",
        amountCents: 100,
        currency: "EUR",
        place: "",
        details: "",
        transfer: false,
        crypto: false,
        pending: false,
        counterpartIban: null,
        mandate: null,
        balanceDate: "2026-11-05",
        startedAt: "2026-11-05 10:00:00",
        completedAt: null,
      },
    ]);
    expect(statement.rows[0]!.key).toMatch(/^[0-9a-f]{64}$/);
  });

  test("fingerprints stay the same across reads and tell identical rows apart", () => {
    const row =
      "Card Payment,Current,2026-11-01 10:00:00,2026-11-01 10:00:00,Coffee,-3,0,EUR,COMPLETED,10";
    const once = readStatement(revolut(row));
    const twice = readStatement(revolut(row, row));

    expect(twice.rows[0]!.key).toBe(once.rows[0]!.key);
    expect(twice.rows[1]!.key).not.toBe(twice.rows[0]!.key);
  });

  test("Revolut: money someone else sent is income, top-ups from own accounts are transfers", () => {
    const rows = readStatement(
      revolut(
        "Topup,Current,2026-11-11 03:05:56,2026-11-11 03:05:57,Payment from ACME GMBH,259.00,0.00,EUR,COMPLETED,300",
        "Topup,Current,2026-11-05 17:16:18,2026-11-05 17:16:34,Open banking top-up,100.00,0.00,EUR,COMPLETED,400",
      ),
    ).rows;
    expect(rows.map((r) => [r.kind, r.transfer])).toEqual([
      ["income", false],
      ["income", true],
    ]);
  });

  test("Revolut: the balance moves when a payment starts", () => {
    // Paid on 30 October, completed on 1 November: Revolut took the money on the 30th.
    const [row] = readStatement(
      revolut(
        "Card Payment,Current,2026-10-30 19:30:38,2026-11-01 01:43:29,Kaufland,-45.07,0.00,EUR,COMPLETED,91.23",
      ),
    ).rows;
    expect(row).toMatchObject({
      date: "2026-11-01",
      balanceDate: "2026-10-30",
    });
  });

  test("Revolut X transfers are crypto rows", () => {
    const [row] = readStatement(
      revolut(
        "REVX_TRANSFER,Current,2026-11-30 22:24:47,2026-11-30 22:24:47,EUR → Revolut X,-1000.00,0.00,EUR,COMPLETED,28.75",
      ),
    ).rows;
    expect(row).toMatchObject({
      kind: "expense",
      amountCents: 100_000,
      transfer: false,
      crypto: true,
    });
  });

  test("reads Sparkasse: booked and noted rows, German numbers, the payee's IBAN", () => {
    const columns = [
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
    const row = (...fields: string[]) => fields.map((f) => `"${f}"`).join(";");
    const own = "DE30100000001111111111";
    const statement = readStatement(
      [
        row(...columns),
        // Sent on a Saturday, booked on Monday: the day it was sent is its day, the balance moves when booked.
        row(
          own,
          "07.12.26",
          "05.12.26",
          "ECHTZEIT-UEBERWEISUNG",
          "OBA DATUM 05.12.2026, 19.02 UHR ",
          "Max  Mustermann",
          "DE80 1000 0000 2222 2222 22",
          "REVODEB2XXX",
          "-1.100,00",
          "EUR",
          "Umsatz gebucht",
        ),
        row(
          own,
          "26.11.26",
          "26.11.26",
          "LOHN  GEHALT",
          "Lohn 11/2026 ",
          "Employer GmbH",
          "DE77200000005555555555",
          "TESTDEFFXXX",
          "4654,88",
          "EUR",
          "Umsatz gebucht",
        ),
        // Fees name no payee: the booking text is the place.
        row(
          own,
          "30.11.26",
          "01.12.26",
          "ENTGELTABSCHLUSS",
          "Entgeltabrechnung ",
          "",
          "",
          "10000000",
          "-3,9",
          "EUR",
          "Umsatz gebucht",
        ),
        row(
          own,
          "07.12.26",
          "09.12.26",
          "FOLGELASTSCHRIFT",
          "Re.Nr. 1 ",
          "Kita",
          "DE71300000006666666666",
          "TESTDEFFXXX",
          "-22,50",
          "EUR",
          "Umsatz vorgemerkt",
        ),
        row(
          own,
          "01.12.26",
          "30.11.26",
          "ABSCHLUSS",
          "Pflichtinformation ",
          "",
          "",
          "",
          "0,00",
          "EUR",
          "Umsatz gebucht",
        ),
        row(
          own,
          "01.12.26",
          "01.12.26",
          "X",
          "",
          "Bad",
          "",
          "",
          "1,2,3",
          "EUR",
          "Umsatz gebucht",
        ),
      ].join("\r\n"),
    );

    expect(statement.format).toBe("sparkasse");
    expect(statement.skipped).toBe(2);
    expect(statement.rows.map((r) => ({ ...r, key: "k" }))).toEqual([
      {
        date: "2026-12-05",
        key: "k",
        kind: "expense",
        amountCents: 110000,
        currency: "EUR",
        place: "Max Mustermann",
        details: "OBA DATUM 05.12.2026, 19.02 UHR",
        transfer: false,
        crypto: false,
        pending: false,
        counterpartIban: "DE80100000002222222222",
        mandate: null,
        balanceDate: "2026-12-07",
        startedAt: "2026-12-05 19:02:00",
        completedAt: null,
      },
      {
        date: "2026-11-26",
        key: "k",
        kind: "income",
        amountCents: 465488,
        currency: "EUR",
        place: "Employer GmbH",
        details: "Lohn 11/2026",
        transfer: false,
        crypto: false,
        pending: false,
        counterpartIban: "DE77200000005555555555",
        mandate: null,
        balanceDate: "2026-11-26",
        startedAt: null,
        completedAt: null,
      },
      {
        date: "2026-11-30",
        key: "k",
        kind: "expense",
        amountCents: 390,
        currency: "EUR",
        place: "ENTGELTABSCHLUSS",
        details: "Entgeltabrechnung",
        transfer: false,
        crypto: false,
        pending: false,
        counterpartIban: null,
        mandate: null,
        balanceDate: "2026-11-30",
        startedAt: null,
        completedAt: null,
      },
      // Only noted, not booked yet: pending.
      {
        date: "2026-12-07",
        key: "k",
        kind: "expense",
        amountCents: 2250,
        currency: "EUR",
        place: "Kita",
        details: "Re.Nr. 1",
        transfer: false,
        crypto: false,
        pending: true,
        counterpartIban: "DE71300000006666666666",
        mandate: null,
        balanceDate: null,
        startedAt: null,
        completedAt: null,
      },
    ]);
  });

  test("an unknown layout has no format and no rows", () => {
    expect(readStatement("Date,Payee,Value\n2026-01-01,X,1")).toEqual({
      format: null,
      columns: ["Date", "Payee", "Value"],
      rows: [],
      skipped: 0,
    });
    expect(readStatement("").format).toBeNull();
  });
});

describe("rowMoments", () => {
  test("keeps the row's moments, and marks them exact", () => {
    expect(
      rowMoments({
        date: "2026-11-03",
        startedAt: "2026-11-02 21:15:00",
        completedAt: "2026-11-03 08:00:00",
      }),
    ).toEqual({
      startedAt: "2026-11-02 21:15:00",
      completedAt: "2026-11-03 08:00:00",
      hasTime: true,
    });
  });

  test("takes a missing moment from the other one", () => {
    expect(
      rowMoments({
        date: "2026-11-02",
        startedAt: "2026-11-02 21:15:00",
        completedAt: null,
      }),
    ).toEqual({
      startedAt: "2026-11-02 21:15:00",
      completedAt: "2026-11-02 21:15:00",
      hasTime: true,
    });
  });

  test("without moments, both are noon of the day and not exact", () => {
    expect(
      rowMoments({ date: "2026-11-02", startedAt: null, completedAt: null }),
    ).toEqual({
      startedAt: "2026-11-02 12:00:00",
      completedAt: "2026-11-02 12:00:00",
      hasTime: false,
    });
  });
});
