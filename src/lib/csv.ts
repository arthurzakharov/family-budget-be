/**
 * The text of a file: UTF-8, or Windows-1252 (a superset of ISO-8859-1, which
 * German banks export) when the bytes are not valid UTF-8.
 */
export function decodeText(bytes: ArrayBuffer | Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/**
 * The field separator of CSV text: `;` (as German banks use) when its first
 * line has more semicolons than commas, else `,`.
 */
export function csvDelimiter(text: string): "," | ";" {
  const first = text.split("\n", 1)[0] ?? "";
  const count = (char: string) => first.split(char).length - 1;
  return count(";") > count(",") ? ";" : ",";
}

/**
 * Splits CSV text into rows of fields (RFC 4180): fields are separated by
 * `delimiter`, rows by LF or CRLF; a field in double quotes may hold
 * delimiters, line breaks and doubled quotes (`""`). A leading byte order
 * mark is dropped, and so are empty lines.
 */
export function parseCsv(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const input = text.replace(/^﻿/, "");

  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRow = () => {
    endField();
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
  };

  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    if (quoted) {
      if (char !== '"') field += char;
      else if (input[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === delimiter) endField();
    else if (char === "\n") endRow();
    else if (char !== "\r") field += char;
  }
  if (field !== "" || row.length > 0) endRow();
  return rows;
}
