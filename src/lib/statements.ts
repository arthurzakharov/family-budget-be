/**
 * Bank statements the backend can import. Each format names the columns that
 * identify it and turns one of its rows into an entry, or skips the row.
 */
import { CURRENCIES } from "@/lib/currencies";
import { momentOf } from "@/lib/dates";
import { csvDelimiter, parseCsv } from "@/lib/csv";
import { toIban } from "@/lib/iban";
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
  /** The row's own text about the payment (e.g. its reference), at most 200 characters; "" when none. */
  details: string;
  /**
   * Money moved between the household's own accounts (e.g. a top-up from
   * another bank), which becomes a transfer instead of income or an expense.
   */
  transfer: boolean;
  /**
   * Money moved between the account's everyday money and its crypto (e.g.
   * Revolut to Revolut X): a transfer within the account.
   */
  crypto: boolean;
  /**
   * Not completed at the bank yet (pending, or only noted): it may still
   * change. A later statement's completed row fills in its record.
   */
  pending: boolean;
  /**
   * The IBAN of the other side of the payment; `null` when the row does not
   * say. A row to or from one of the workspace's accounts becomes a transfer
   * with it.
   */
  counterpartIban: string | null;
  /**
   * The SEPA direct debit mandate the row was taken under (Sparkasse's
   * "Mandatsreferenz"): the same for every debit of one contract, so it tells
   * apart two contracts with one payee; `null` when the row does not say.
   */
  mandate: string | null;
  /**
   * The day the account's balance moved, as the bank counts it, `YYYY-MM-DD`;
   * `null`: not yet (a pending row the bank leaves out of the balance until it
   * is booked).
   */
  balanceDate: string | null;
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

/** A Revolut top-up someone else sent by bank transfer, not one from the household's own accounts. */
const PAID_BY_OTHERS = /^Payment from /i;

const isCurrency = (code: string): code is CurrencyCode =>
  (CURRENCIES as readonly string[]).includes(code);

/**
 * Revolut's account statement (CSV export). Completed and pending rows count
 * (a pending one has no completion date yet); declined or reverted ones do
 * not. The fee is taken off the amount, and the sign gives the direction. The
 * description (the shop, the sender...) becomes the entry's place. Top-ups
 * bring in money from the household's other accounts, so they are transfers,
 * but a payment someone else sent ("Payment from ...", e.g. child benefit)
 * is income; Revolut X transfers move money to or from the account's crypto.
 * Revolut takes the money when a payment starts, so its balance moves on the
 * day it started, pending or not.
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
    const pending = row.State === "PENDING";
    if (row.State !== "COMPLETED" && !pending) return null;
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
    const place = (row.Description ?? "").trim().slice(0, 100);
    return {
      date,
      kind: net < 0 ? "expense" : "income",
      amountCents: Math.abs(net),
      currency,
      place,
      details: "",
      transfer: row.Type === "Topup" && !PAID_BY_OTHERS.test(place),
      crypto: row.Type === "REVX_TRANSFER",
      pending,
      counterpartIban: null,
      mandate: null,
      balanceDate: (row["Started Date"] || date).slice(0, 10),
      startedAt: toMoment(row["Started Date"]),
      completedAt: toMoment(row["Completed Date"]),
    };
  },
};

/** `-1.292,61` (German style) in whole cents; `null` when it is not a number. */
function germanCents(text: string | undefined): number | null {
  const plain = (text ?? "").trim();
  if (!/^[-+]?\d{1,3}(\.?\d{3})*(,\d{1,2})?$/.test(plain)) return null;
  return toCents(plain.replaceAll(".", "").replace(",", "."));
}

/** `07.12.26` (or `07.12.2026`) as `2026-12-07`; `null` when it is not a day. */
function germanDay(text: string | undefined): string | null {
  const match = /^(\d{2})\.(\d{2})\.(\d{2}|\d{4})$/.exec((text ?? "").trim());
  if (!match) return null;
  const [, day, month, year] = match;
  return `${year!.length === 2 ? `20${year}` : year}-${month}-${day}`;
}

/** When a transfer was sent, as its purpose says: `DATUM 05.12.2026, 19.02 UHR`. */
const SENT_AT = /DATUM (\d{2})\.(\d{2})\.(\d{4}), (\d{2})\.(\d{2}) UHR/;

/**
 * Sparkasse's account statement (CSV-CAMT export, `;`-separated, German
 * numbers and dates). Booked rows ("Umsatz gebucht") and noted ones ("Umsatz
 * vorgemerkt", which may still change: pending) count. The payee becomes the entry's place, or the booking
 * text when there is none (fees, cash deposits). A transfer's purpose says
 * when it was sent: that moment and its day are the entry's; other rows take
 * their booking day. The balance moves on the booking day; noted rows are
 * not in it yet. Rows to or from one of the household's accounts are told by
 * their IBAN.
 */
const sparkasse: Format = {
  id: "sparkasse",
  columns: [
    "Auftragskonto",
    "Buchungstag",
    "Buchungstext",
    "Verwendungszweck",
    "Beguenstigter/Zahlungspflichtiger",
    "Kontonummer/IBAN",
    "Betrag",
    "Waehrung",
    "Info",
  ],
  read(row) {
    const info = (row.Info ?? "").trim();
    const pending = info === "Umsatz vorgemerkt";
    if (info !== "Umsatz gebucht" && !pending) return null;
    const amount = germanCents(row.Betrag);
    const currency = (row.Waehrung ?? "").trim().toUpperCase();
    if (amount === null || amount === 0 || !isCurrency(currency)) return null;
    const sent = SENT_AT.exec(row.Verwendungszweck ?? "");
    const booked = germanDay(row.Buchungstag);
    const date = sent ? `${sent[3]}-${sent[2]}-${sent[1]}` : booked;
    if (!date || !booked) return null;
    const place =
      (row["Beguenstigter/Zahlungspflichtiger"] ?? "").trim() ||
      (row.Buchungstext ?? "").trim();
    return {
      date,
      kind: amount < 0 ? "expense" : "income",
      amountCents: Math.abs(amount),
      currency,
      place: place.replace(/\s+/g, " ").slice(0, 100),
      details: (row.Verwendungszweck ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200),
      transfer: false,
      crypto: false,
      pending,
      counterpartIban: toIban(row["Kontonummer/IBAN"]),
      mandate: (row.Mandatsreferenz ?? "").trim().slice(0, 35) || null,
      balanceDate: pending ? null : booked,
      startedAt: sent ? `${date} ${sent[4]}:${sent[5]}:00` : null,
      completedAt: null,
    };
  },
};

const FORMATS: Format[] = [revolut, sparkasse];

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
  const [header = [], ...lines] = parseCsv(text, csvDelimiter(text));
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
