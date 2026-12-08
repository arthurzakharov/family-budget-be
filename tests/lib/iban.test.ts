import { describe, expect, test } from "bun:test";
import { toIban } from "@/lib/iban";

describe("toIban", () => {
  test("drops spaces and case; checks the shape and check digits", () => {
    expect(toIban(" de89 3704 0044 0532 0130 00 ")).toBe(
      "DE89370400440532013000",
    );
    expect(toIban("GB82WEST12345698765432")).toBe("GB82WEST12345698765432");
    expect(toIban("DE88370400440532013000")).toBeNull();
    expect(toIban("85050300")).toBeNull();
    expect(toIban("")).toBeNull();
    expect(toIban(null)).toBeNull();
  });
});
