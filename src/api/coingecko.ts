import { z } from "zod";
import { HttpClient } from "@/api/http-client";
import { COINGECKO_IDS } from "@/lib/coins";
import type { CoinSymbol, CurrencyCode } from "@/types/responses";

/** Current coin prices in one currency; coins the source has no price for are left out. */
export type CoinPriceMap = Partial<Record<CoinSymbol, number>>;

/**
 * Exchange rates: units of each currency one bitcoin is worth, so one unit of
 * `a` is `rates[b] / rates[a]` units of `b`. Currencies the source does not
 * know are left out.
 */
export type RateMap = Partial<Record<CurrencyCode, number>>;

/** Where current coin prices and exchange rates come from; injectable for tests. */
export type PriceSource = {
  /** Prices in `currency`, which must be one the source quotes coins in. */
  prices(
    coins: readonly CoinSymbol[],
    currency: CurrencyCode,
  ): Promise<CoinPriceMap>;
  /** Rates for the `currencies` asked for. */
  exchangeRates(currencies: readonly CurrencyCode[]): Promise<RateMap>;
};

type CoinGeckoParams = {
  /**
   * Optional CoinGecko Demo API key. Without one the public API is used,
   * which has lower rate limits.
   */
  apiKey?: string | undefined;
  /** `fetch`-compatible function; injectable for tests. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
};

/** `/simple/price` answer: `{ bitcoin: { eur: 91234.5 }, ... }`. */
const simplePriceSchema = z.record(
  z.string(),
  z.record(z.string(), z.number()),
);

/** `/exchange_rates` answer: `{ rates: { eur: { value: 91234.5, ... }, ... } }`, per bitcoin. */
const exchangeRatesSchema = z.object({
  rates: z.record(z.string(), z.object({ value: z.number() })),
});

/**
 * Coin prices (`/simple/price`, one request for all asked coins) and exchange
 * rates (`/exchange_rates`) from CoinGecko. Must run inside a request (it uses
 * the request-bound `HttpClient`).
 */
export function createCoinGecko({
  apiKey,
  fetch,
}: CoinGeckoParams = {}): PriceSource {
  const http = new HttpClient({
    baseUrl: "https://api.coingecko.com/api/v3",
    headers: {
      Accept: "application/json",
      ...(apiKey && { "x-cg-demo-api-key": apiKey }),
    },
    ...(fetch && { fetch }),
  });

  return {
    async prices(coins, currency) {
      if (coins.length === 0) return {};
      const vs = currency.toLowerCase();
      const data = await http.get("/simple/price", simplePriceSchema, {
        query: {
          ids: coins.map((coin) => COINGECKO_IDS[coin]).join(","),
          vs_currencies: vs,
        },
      });
      const prices: CoinPriceMap = {};
      for (const coin of coins) {
        const price = data[COINGECKO_IDS[coin]]?.[vs];
        if (price !== undefined) prices[coin] = price;
      }
      return prices;
    },
    async exchangeRates(currencies) {
      const { rates } = await http.get("/exchange_rates", exchangeRatesSchema);
      const found: RateMap = {};
      for (const code of currencies) {
        const rate = rates[code.toLowerCase()]?.value;
        if (rate !== undefined) found[code] = rate;
      }
      return found;
    },
  };
}
