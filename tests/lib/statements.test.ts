import { describe, expect, test } from "bun:test";
import { readStatement, rowMoments } from "@/lib/statements";

const HEADER =
  "Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance";

const revolut = (...rows: string[]) => [HEADER, ...rows].join("\n");

describe("readStatement", () => {
  test("reads Revolut: completed rows, fee taken off, sign gives the kind", () => {
    const statement = readStatement(
      revolut(
        "Card Payment,Current,2026-11-01 10:00:00,2026-11-02 09:00:00, Rewe ,-12.34,0.00,EUR,COMPLETED,100",
        "Topup,Current,2026-11-03 10:00:00,2026-11-03 10:00:01,Salary,1000,1.50,eur,COMPLETED,1098.5",
        "Card Payment,Current,2026-11-04T10:00,,Lidl,-5,0,EUR,COMPLETED,1093.5",
        "Card Payment,Current,2026-11-04 10:00:00,,Pending,-5,0,EUR,PENDING,",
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
        transfer: false,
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
        transfer: true,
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
        transfer: false,
        // Seconds default to 0; no completion time.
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
        transfer: false,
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
