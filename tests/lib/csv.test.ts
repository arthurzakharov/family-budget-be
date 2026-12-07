import { describe, expect, test } from "bun:test";
import { parseCsv } from "@/lib/csv";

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
