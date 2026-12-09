import { describe, expect, test } from "bun:test";
import {
  covers,
  occurrence,
  occurrencesBetween,
  periodOf,
} from "@/lib/schedule";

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
  const monthly = {
    anchorDate: "2026-01-10",
    intervalMonths: 1,
    startDate: null,
    endDate: null,
  };

  test("lists the dates in the range, both ends included, before the anchor too", () => {
    expect(occurrencesBetween(monthly, "2026-03-10", "2026-05-10")).toEqual([
      "2026-03-10",
      "2026-04-10",
      "2026-05-10",
    ]);
    expect(occurrencesBetween(monthly, "2025-11-01", "2026-01-09")).toEqual([
      "2025-11-10",
      "2025-12-10",
    ]);
    expect(occurrencesBetween(monthly, "2026-01-11", "2026-02-09")).toEqual([]);
  });

  test("nothing before the start's period or after the end's", () => {
    expect(
      occurrencesBetween(
        { ...monthly, startDate: "2025-12-31", endDate: "2026-03-01" },
        "2025-01-01",
        "2026-12-31",
      ),
    ).toEqual(["2025-12-10", "2026-01-10", "2026-02-10", "2026-03-10"]);
  });
});

describe("periods", () => {
  const quarterly = {
    anchorDate: "2026-02-15",
    intervalMonths: 3,
    startDate: "2026-02-01",
    endDate: "2026-08-01",
  };

  test("count intervals of calendar months from the anchor's month", () => {
    expect(periodOf(quarterly, "2026-01-31")).toBe(-1);
    expect(periodOf(quarterly, "2026-02-01")).toBe(0);
    expect(periodOf(quarterly, "2026-04-30")).toBe(0);
    expect(periodOf(quarterly, "2026-05-01")).toBe(1);
  });

  test("a schedule covers the periods from its start's to its end's", () => {
    expect(covers(quarterly, "2026-01-31")).toBe(false);
    expect(covers(quarterly, "2026-10-31")).toBe(true);
    expect(covers(quarterly, "2026-11-01")).toBe(false);
  });
});
