import { describe, expect, test } from "bun:test";
import { csvDelimiter, decodeText, parseCsv } from "@/lib/csv";

describe("parseCsv", () => {
  test("splits rows and fields; quotes hold commas, quotes and line breaks", () => {
    expect(parseCsv('﻿a,b,c\r\n1,"x, ""y""",\n\n"two\nlines",2,3')).toEqual([
      ["a", "b", "c"],
      ["1", 'x, "y"', ""],
      ["two\nlines", "2", "3"],
    ]);
  });

  test("a last line without a line break counts; empty text has no rows", () => {
    expect(parseCsv("a\nb")).toEqual([["a"], ["b"]]);
    expect(parseCsv("a,\n")).toEqual([["a", ""]]);
    expect(parseCsv("")).toEqual([]);
  });
});

describe("csvDelimiter", () => {
  test("semicolons when the first line has more of them than commas", () => {
    expect(csvDelimiter('"a";"b, c";"d"\n1,2,3,4')).toBe(";");
    expect(csvDelimiter("a,b;c,d")).toBe(",");
    expect(csvDelimiter("")).toBe(",");
  });

  test("parseCsv splits by it", () => {
    expect(parseCsv('a;"b;c"\n1,5;2', ";")).toEqual([
      ["a", "b;c"],
      ["1,5", "2"],
    ]);
  });
});

describe("decodeText", () => {
  test("UTF-8, or Windows-1252 when the bytes are not UTF-8", () => {
    expect(decodeText(new TextEncoder().encode("Großstraße"))).toBe(
      "Großstraße",
    );
    expect(
      decodeText(new Uint8Array([0x57, 0x65, 0x69, 0xdf, 0x69, 0x80])),
    ).toBe("Weißi€");
  });
});
