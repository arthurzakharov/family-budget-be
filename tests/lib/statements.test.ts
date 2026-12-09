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
        // Seconds default to 0; no completion time.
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
    const own = "DE13850503001229568669";
    const statement = readStatement(
      [
        row(...columns),
        // Sent on a Saturday, booked on Monday: the day it was sent counts.
        row(
          own,
          "07.12.26",
          "05.12.26",
          "ECHTZEIT-UEBERWEISUNG",
          "OBA DATUM 05.12.2026, 19.02 UHR ",
          "Artur  Zakharov",
          "DE08 1001 0178 2900 4048 90",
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
          "DE55251523750045286929",
          "NOLADE21WAL",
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
          "85050300",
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
          "DE52850503000221180702",
          "OSDDDE81XXX",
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
        place: "Artur Zakharov",
        details: "OBA DATUM 05.12.2026, 19.02 UHR",
        transfer: false,
        crypto: false,
        pending: false,
        counterpartIban: "DE08100101782900404890",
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
        counterpartIban: "DE55251523750045286929",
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
        counterpartIban: "DE52850503000221180702",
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
