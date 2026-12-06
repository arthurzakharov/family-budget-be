import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { bankAccounts, workspaces } from "@/db/schema";
import { ApiError } from "@/errors";
import type { CurrencyCode } from "@/types/responses";

/** The default currency: always on, and every record's currency unless it says otherwise. */
export const DEFAULT_CURRENCY = "EUR";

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

/** The workspace's currencies in list order; the default is always among them. */
export function enabledCurrencies(stored: string[] | null): CurrencyCode[] {
  return CURRENCIES.filter(
    (code) => code === DEFAULT_CURRENCY || stored?.includes(code),
  );
}

export async function workspaceCurrencies(
  db: Db,
  workspaceId: string,
): Promise<CurrencyCode[]> {
  const [workspace] = await db
    .select({ enabled: workspaces.enabledCurrencies })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return enabledCurrencies(workspace!.enabled);
}

type RecordCurrencyParams = {
  workspaceId: string;
  /** The record's bank accounts; `null` for sides that are not a bank. */
  accountIds: (string | null)[];
  /** The currency the body asked for, if any. */
  requested: CurrencyCode | undefined;
  /** When editing, the record's currency, which it may keep after the admin turns it off. */
  existing?: string | undefined;
};

/**
 * The currency a record is in. Bank accounts fix it: all of the record's
 * accounts must share one currency, and the body may only repeat it (400
 * `errors.currencyMismatch`). Without a bank account it is the requested
 * currency, or the default, and must be turned on (400 `errors.currency`).
 * Also throws 400 `errors.bankAccount` unless every account is the workspace's.
 */
export async function recordCurrency(
  db: Db,
  { workspaceId, accountIds, requested, existing }: RecordCurrencyParams,
): Promise<CurrencyCode> {
  const wanted = [...new Set(accountIds.filter((id) => id !== null))];
  if (wanted.length > 0) {
    const found = await db
      .select({ currency: bankAccounts.currency })
      .from(bankAccounts)
      .where(
        and(
          eq(bankAccounts.workspaceId, workspaceId),
          inArray(bankAccounts.id, wanted),
        ),
      );
    if (found.length !== wanted.length) {
      throw new ApiError(400, "errors.bankAccount");
    }
    const currencies = new Set(found.map((a) => a.currency));
    const [currency] = currencies;
    if (currencies.size > 1 || (requested && requested !== currency)) {
      throw new ApiError(400, "errors.currencyMismatch");
    }
    // Accounts only ever get a currency from the list.
    return currency as CurrencyCode;
  }
  const currency = requested ?? DEFAULT_CURRENCY;
  const enabled = await workspaceCurrencies(db, workspaceId);
  if (!enabled.includes(currency) && currency !== existing) {
    throw new ApiError(400, "errors.currency");
  }
  return currency;
}
