import { z } from "zod";
import { HttpClient } from "@/api/http-client";
import { orderedCurrencies } from "@/lib/currencies";
import type { CurrencyCode } from "@/types/responses";

/** A listing's last price, in a currency the app knows. */
export type FundPrice = { price: number; currency: CurrencyCode };

/** Where fund listings and their prices come from; injectable for tests. */
export type QuoteSource = {
  /** The symbol of one of the fund's listings, preferring euro exchanges; `null` when none is found. */
  findSymbol(isin: string): Promise<string | null>;
  /** The listing's last price; `null` when it has none or quotes it in a currency the app does not know. */
  price(symbol: string): Promise<FundPrice | null>;
};

type YahooParams = {
  /** `fetch`-compatible function; injectable for tests. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
};

/** `/v1/finance/search` answer, the parts used. */
const searchSchema = z.object({
  quotes: z
    .array(z.object({ symbol: z.string(), exchange: z.string().optional() }))
    .default([]),
});

/** `/v8/finance/chart/:symbol` answer, the parts used. */
const chartSchema = z.object({
  chart: z.object({
    result: z
      .array(
        z.object({
          meta: z.object({
            regularMarketPrice: z.number().optional(),
            currency: z.string().nullable().optional(),
          }),
        }),
      )
      .nullable(),
  }),
});

/** Exchanges that quote in euros, most liquid first: Xetra, then the others. */
const EURO_EXCHANGES = ["GER", "AMS", "PAR", "MIL", "FRA"];

/** Yahoo quotes London listings in pence; these codes are hundredths of the currency. */
const MINOR_UNITS: Record<string, string> = { GBp: "GBP", GBX: "GBP" };

/**
 * Fund listings (searched by ISIN) and their last prices from Yahoo Finance's
 * public endpoints. Must run inside a request (it uses the request-bound
 * `HttpClient`).
 */
export function createYahoo({ fetch }: YahooParams = {}): QuoteSource {
  const http = new HttpClient({
    baseUrl: "https://query2.finance.yahoo.com",
    // Yahoo turns away requests without a browser-like agent.
    headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
    ...(fetch && { fetch }),
  });

  return {
    async findSymbol(isin) {
      const { quotes } = await http.get("/v1/finance/search", searchSchema, {
        query: { q: isin, quotesCount: 10, newsCount: 0 },
      });
      const rank = (exchange = "") => {
        const at = EURO_EXCHANGES.indexOf(exchange);
        return at === -1 ? EURO_EXCHANGES.length : at;
      };
      const [best] = quotes.toSorted(
        (a, b) => rank(a.exchange) - rank(b.exchange),
      );
      return best?.symbol ?? null;
    },
    async price(symbol) {
      const { chart } = await http.get(
        `/v8/finance/chart/${encodeURIComponent(symbol)}`,
        chartSchema,
        { query: { range: "1d", interval: "1d" } },
      );
      const meta = chart.result?.[0]?.meta;
      const price = meta?.regularMarketPrice;
      const quoted = meta?.currency ?? "";
      const minor = MINOR_UNITS[quoted];
      const [currency] = orderedCurrencies([minor ?? quoted]);
      if (price === undefined || currency === undefined) return null;
      return { price: minor ? price / 100 : price, currency };
    },
  };
}
