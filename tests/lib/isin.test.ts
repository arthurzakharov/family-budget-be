import { describe, expect, test } from "bun:test";
import { toIsin } from "@/lib/isin";

describe("toIsin", () => {
  test("takes real ISINs, spaces and case not mattering", () => {
    expect(toIsin("IE00B4L5Y983")).toBe("IE00B4L5Y983");
    expect(toIsin(" ie00 b4l5 y983 ")).toBe("IE00B4L5Y983");
    expect(toIsin("US0378331005")).toBe("US0378331005");
    expect(toIsin("LU0274208692")).toBe("LU0274208692");
  });

  test("refuses a wrong shape or check digit", () => {
    expect(toIsin("IE00B4L5Y984")).toBeNull();
    expect(toIsin("IE00B4L5Y98")).toBeNull();
    expect(toIsin("1E00B4L5Y983")).toBeNull();
    expect(toIsin("")).toBeNull();
  });
});
