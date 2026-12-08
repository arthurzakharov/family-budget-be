import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import {
  accounts,
  cryptoTransactions,
  expenseEntries,
  plannedPayments,
  transfers,
  workspaces,
} from "@/db/schema";
import { ApiError } from "@/errors";
import type { CurrencyCode } from "@/types/responses";

/** The currencies the admin can turn on, by ISO 4217 code. */
export const CURRENCIES = [
  "EUR",
  "USD",
  "UAH",
  "RUB",
  "GBP",
  "CHF",
  "PLN",
  "CZK",
  "HUF",
  "RON",
  "BGN",
  "SEK",
  "NOK",
  "DKK",
  "TRY",
  "CAD",
  "AUD",
  "JPY",
  "CNY",
] as const satisfies readonly CurrencyCode[];

/** The currencies the price API quotes coins in; coins in the others are priced via the euro. */
export const PRICE_CURRENCIES: readonly CurrencyCode[] = CURRENCIES.filter(
  (code) => code !== "RON" && code !== "BGN",
);

/** The given codes that are currencies, once each, in list order. */
export const orderedCurrencies = (codes: readonly string[]): CurrencyCode[] =>
  CURRENCIES.filter((code) => codes.includes(code));

/** The currencies the workspace turned on, and its default currency. */
export async function workspaceCurrencies(
  db: Db,
  workspaceId: string,
): Promise<{ enabled: CurrencyCode[]; default: CurrencyCode | null }> {
  const [workspace] = await db
    .select({
      enabled: workspaces.enabledCurrencies,
      default: workspaces.defaultCurrency,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return {
    enabled: orderedCurrencies(workspace!.enabled),
    default: workspace!.default,
  };
}

/** The workspace's default currency; 400 `errors.noCurrency` while the admin has turned none on. */
export async function defaultCurrency(
  db: Db,
  workspaceId: string,
): Promise<CurrencyCode> {
  const { default: currency } = await workspaceCurrencies(db, workspaceId);
  if (currency === null) throw new ApiError(400, "errors.noCurrency");
  return currency;
}

/**
 * The currencies some account or record is in. They stay on: turning one off
 * would leave its money in a currency the workspace no longer has.
 */
export async function currenciesInUse(
  db: Db,
  workspaceId: string,
): Promise<CurrencyCode[]> {
  const used = await Promise.all(
    [
      accounts,
      transfers,
      expenseEntries,
      plannedPayments,
      cryptoTransactions,
    ].map((table) =>
      db
        .selectDistinct({ currency: table.currency })
        .from(table)
        .where(eq(table.workspaceId, workspaceId)),
    ),
  );
  return orderedCurrencies(used.flat().map((row) => row.currency));
}

/**
 * One of a record's sides: the account its money came from or went to
 * (`null`: outside the books), the purpose of that account it is of and, for
 * entries and planned payments, the kind the account must be.
 */
export type RecordSide = {
  accountId: string | null;
  purpose: string;
  source?: string;
};

type RecordCurrencyParams = {
  workspaceId: string;
  /** The record's sides. */
  sides: RecordSide[];
  /** The currency the body asked for, if any. */
  requested: CurrencyCode | undefined;
};

/**
 * The currency a record is in. Accounts fix it: all of the record's accounts
 * must share one currency, and the body may only repeat it (400
 * `errors.currencyMismatch`). Without an account it is the requested currency,
 * or the default (400 `errors.noCurrency` without one), and must be turned on
 * (400 `errors.currency`). Also throws
 * 400 `errors.account` unless every account is the workspace's, and
 * `errors.accountKind` unless each is of its side's kind (a bank account for
 * bank money, a cash account for cash), and `errors.accountPurpose` unless
 * each has its side's purpose.
 */
export async function recordCurrency(
  db: Db,
  { workspaceId, sides, requested }: RecordCurrencyParams,
): Promise<CurrencyCode> {
  const wanted = [
    ...new Set(sides.flatMap((s) => (s.accountId ? [s.accountId] : []))),
  ];
  if (wanted.length > 0) {
    const found = await db
      .select({
        id: accounts.id,
        kind: accounts.kind,
        currency: accounts.currency,
        purposes: accounts.purposes,
      })
      .from(accounts)
      .where(
        and(
          eq(accounts.workspaceId, workspaceId),
          inArray(accounts.id, wanted),
        ),
      );
    if (found.length !== wanted.length) {
      throw new ApiError(400, "errors.account");
    }
    const byId = new Map(found.map((a) => [a.id, a]));
    const atAccount = sides.flatMap((s) =>
      s.accountId ? [{ ...s, account: byId.get(s.accountId)! }] : [],
    );
    if (
      atAccount.some(
        (s) => s.source !== undefined && s.account.kind !== s.source,
      )
    ) {
      throw new ApiError(400, "errors.accountKind");
    }
    if (
      atAccount.some(
        (s) => !(s.account.purposes as string[]).includes(s.purpose),
      )
    ) {
      throw new ApiError(400, "errors.accountPurpose");
    }
    const currencies = new Set(found.map((a) => a.currency));
    const [currency] = currencies;
    if (currencies.size > 1 || (requested && requested !== currency)) {
      throw new ApiError(400, "errors.currencyMismatch");
    }
    // Accounts only ever get a currency from the list.
    return currency as CurrencyCode;
  }
  const settings = await workspaceCurrencies(db, workspaceId);
  const currency = requested ?? settings.default;
  if (currency === null) throw new ApiError(400, "errors.noCurrency");
  if (!settings.enabled.includes(currency)) {
    throw new ApiError(400, "errors.currency");
  }
  return currency;
}
