import { describe, expect, test } from "bun:test";
import { occurrence, occurrencesBetween } from "@/lib/schedule";

describe("occurrence", () => {
  test("repeats on the start's day every interval", () => {
    expect(occurrence("2026-01-15", 1, 0)).toBe("2026-01-15");
    expect(occurrence("2026-01-15", 1, 13)).toBe("2027-02-15");
    expect(occurrence("2026-11-05", 3, 1)).toBe("2027-02-05");
    expect(occurrence("2026-05-01", 12, 2)).toBe("2028-05-01");
  });

  test("falls on the month's last day when the month is shorter", () => {
    expect(occurrence("2026-01-31", 1, 1)).toBe("2026-02-28");
    expect(occurrence("2026-01-31", 1, 2)).toBe("2026-03-31");
    expect(occurrence("2026-01-31", 1, 3)).toBe("2026-04-30");
    expect(occurrence("2027-08-29", 6, 1)).toBe("2028-02-29");
  });
});

describe("occurrencesBetween", () => {
  const monthly = { startDate: "2026-01-10", intervalMonths: 1, endDate: null };

  test("lists the dates in the range, both ends included", () => {
    expect(occurrencesBetween(monthly, "2026-03-10", "2026-05-10")).toEqual([
      "2026-03-10",
      "2026-04-10",
      "2026-05-10",
    ]);
  });

  test("nothing before the start or after the end date", () => {
    expect(occurrencesBetween(monthly, "2025-01-01", "2026-01-31")).toEqual([
      "2026-01-10",
    ]);
    expect(
      occurrencesBetween(
        { ...monthly, endDate: "2026-03-09" },
        "2026-01-01",
        "2026-12-31",
      ),
    ).toEqual(["2026-01-10", "2026-02-10"]);
    expect(occurrencesBetween(monthly, "2026-01-11", "2026-02-09")).toEqual([]);
  });
});
