/**
 * Bank statements the backend can import. Each format names the columns that
 * identify it and turns one of its rows into an entry, or skips the row.
 */
import { CURRENCIES } from "@/lib/currencies";
import { momentOf } from "@/lib/dates";
import { parseCsv } from "@/lib/csv";
import type {
  CategoryKind,
  CurrencyCode,
  ImportFormat,
} from "@/types/responses";

/** A statement row that becomes an entry. */
export type StatementRow = {
  /** `YYYY-MM-DD` */
  date: string;
  kind: CategoryKind;
  /** Positive cents. */
  amountCents: number;
  currency: CurrencyCode;
  /** Where the money went or came from; "" when the row does not say. */
  place: string;
  /**
   * Money moved between the household's own accounts (e.g. a top-up from
   * another bank), which becomes a transfer instead of income or an expense.
   */
  transfer: boolean;
  /** When the payment started and was completed, `YYYY-MM-DD HH:MM:SS`; `null` when the row does not say. */
  startedAt: string | null;
  completedAt: string | null;
  /** A fingerprint of the row (see `expenseEntries.importKey`). */
  key: string;
};

/**
 * The moments an entry from a statement row gets. A moment the row lacks is
 * taken from the other one; without either, both are noon of its day and the
 * entry has no exact time.
 */
export function rowMoments(
  row: Pick<StatementRow, "date" | "startedAt" | "completedAt">,
): { startedAt: string; completedAt: string; hasTime: boolean } {
  const known = row.completedAt ?? row.startedAt;
  const fallback = known ?? momentOf(row.date, null);
  return {
    startedAt: row.startedAt ?? fallback,
    completedAt: row.completedAt ?? fallback,
    hasTime: known !== null,
  };
}

/** A row's fields, keyed by column name. */
type RawRow = Record<string, string>;

/** A row's entry fields, without its fingerprint; `null` skips the row. */
type ReadRow = Omit<StatementRow, "key"> | null;

type Format = {
  id: ImportFormat;
  /** Columns a statement must have to be in this format. */
  columns: string[];
  read: (row: RawRow) => ReadRow;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MOMENT = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?/;

/** A date and time like `2026-11-02 09:00:00` (seconds optional), or `null`. */
function toMoment(text: string | undefined): string | null {
  const match = MOMENT.exec((text ?? "").trim());
  return match ? `${match[1]} ${match[2]}${match[3] ?? ":00"}` : null;
}

/** Whole cents of a decimal like `-12.34`; `null` when it is not a number. */
function toCents(text: string | undefined): number | null {
  const value = Number((text ?? "").trim());
  return text?.trim() && Number.isFinite(value)
    ? Math.round(value * 100)
    : null;
}

const isCurrency = (code: string): code is CurrencyCode =>
  (CURRENCIES as readonly string[]).includes(code);

/**
 * Revolut's account statement (CSV export). Only completed rows count; the
 * fee is taken off the amount, and the sign gives the direction. The
 * description (the shop, the sender...) becomes the entry's place. Top-ups
 * bring in money from the household's other accounts, so they are transfers.
 */
const revolut: Format = {
  id: "revolut",
  columns: [
    "Type",
    "Started Date",
    "Completed Date",
    "Description",
    "Amount",
    "Fee",
    "Currency",
    "State",
  ],
  read(row) {
    if (row.State !== "COMPLETED") return null;
    const amount = toCents(row.Amount);
    const fee = toCents(row.Fee || "0");
    const date = (row["Completed Date"] || row["Started Date"] || "").slice(
      0,
      10,
    );
    const currency = (row.Currency ?? "").trim().toUpperCase();
    if (amount === null || fee === null || !DAY.test(date)) return null;
    if (!isCurrency(currency)) return null;
    const net = amount - fee;
    if (net === 0) return null;
    return {
      date,
      kind: net < 0 ? "expense" : "income",
      amountCents: Math.abs(net),
      currency,
      place: (row.Description ?? "").trim().slice(0, 100),
      transfer: row.Type === "Topup",
      startedAt: toMoment(row["Started Date"]),
      completedAt: toMoment(row["Completed Date"]),
    };
  },
};

const FORMATS: Format[] = [revolut];

/** What a statement holds. */
export type Statement = {
  /** The format its columns match; `null` when none does (then it has no rows). */
  format: ImportFormat | null;
  columns: string[];
  rows: StatementRow[];
  /** Rows the format skips. */
  skipped: number;
};

/** Reads a CSV statement: finds its format by its columns, then its rows. */
export function readStatement(text: string): Statement {
  const [header = [], ...lines] = parseCsv(text);
  const columns = header.map((c) => c.trim());
  const format = FORMATS.find((f) =>
    f.columns.every((c) => columns.includes(c)),
  );
  if (!format) return { format: null, columns, rows: [], skipped: 0 };

  const rows: StatementRow[] = [];
  // Identical rows (twice the same coffee in a second) are told apart by their order.
  const seen = new Map<string, number>();
  for (const line of lines) {
    const raw: RawRow = Object.fromEntries(
      columns.map((c, i) => [c, line[i] ?? ""]),
    );
    const read = format.read(raw);
    if (!read) continue;
    const content = [format.id, ...line].join("\u0000");
    const nth = (seen.get(content) ?? 0) + 1;
    seen.set(content, nth);
    const key = new Bun.CryptoHasher("sha256")
      .update(`${content}\u0000${nth}`)
      .digest("hex");
    rows.push({ ...read, key });
  }
  return {
    format: format.id,
    columns,
    rows,
    skipped: lines.length - rows.length,
  };
}
