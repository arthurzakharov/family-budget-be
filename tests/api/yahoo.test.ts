import { expect, test } from "bun:test";
import { createYahoo } from "@/api/yahoo";
import { runWithRequestContext } from "@/contexts/request";
import { createTestLog } from "@tests/helpers/log";

/** Runs `fn` inside a request context, as the quote source does during a request. */
function inRequest<T>(fn: () => Promise<T>): Promise<T> {
  const { log } = createTestLog();
  return runWithRequestContext(
    {
      log: log.child({ requestId: "req-1" }),
      requestId: "req-1",
      signal: new AbortController().signal,
    },
    fn,
  );
}

function setup(body: unknown) {
  const calls: { url: URL; headers: Headers }[] = [];
  const source = createYahoo({
    fetch: async (url, init) => {
      calls.push({ url: new URL(url), headers: new Headers(init?.headers) });
      return Response.json(body);
    },
  });
  return { source, calls };
}

const chart = (meta: object) => ({ chart: { result: [{ meta }] } });

test("finds a listing by ISIN, preferring Xetra over other exchanges", async () => {
  const { source, calls } = setup({
    quotes: [
      { symbol: "IWDA.L", exchange: "LSE" },
      { symbol: "IWDA.AS", exchange: "AMS" },
      { symbol: "EUNL.DE", exchange: "GER" },
    ],
  });
  expect(await inRequest(() => source.findSymbol("IE00B4L5Y983"))).toBe(
    "EUNL.DE",
  );
  const { url, headers } = calls[0]!;
  expect(url.origin + url.pathname).toBe(
    "https://query2.finance.yahoo.com/v1/finance/search",
  );
  expect(url.searchParams.get("q")).toBe("IE00B4L5Y983");
  expect(headers.get("User-Agent")).toBe("Mozilla/5.0");
});

test("takes any listing when no euro exchange has one, and none when nothing is found", async () => {
  expect(
    await inRequest(() =>
      setup({
        quotes: [{ symbol: "XYZ" }, { symbol: "IWDA.L", exchange: "LSE" }],
      }).source.findSymbol("IE00B4L5Y983"),
    ),
  ).toBe("XYZ");
  expect(
    await inRequest(() => setup({}).source.findSymbol("IE00B4L5Y983")),
  ).toBeNull();
});

test("returns a listing's last price in its currency", async () => {
  const { source, calls } = setup(
    chart({ regularMarketPrice: 127.6, currency: "EUR" }),
  );
  expect(await inRequest(() => source.price("EUNL.DE"))).toEqual({
    price: 127.6,
    currency: "EUR",
  });
  expect(calls[0]!.url.pathname).toBe("/v8/finance/chart/EUNL.DE");
});

test("turns pence into pounds", async () => {
  const { source } = setup(
    chart({ regularMarketPrice: 9050, currency: "GBp" }),
  );
  expect(await inRequest(() => source.price("VWRL.L"))).toEqual({
    price: 90.5,
    currency: "GBP",
  });
});

test("has no price for an unknown currency, a missing price or no result", async () => {
  const price = (body: unknown) =>
    inRequest(() => setup(body).source.price("X"));
  expect(
    await price(chart({ regularMarketPrice: 1, currency: "ZAc" })),
  ).toBeNull();
  expect(await price(chart({ currency: "EUR" }))).toBeNull();
  expect(
    await price(chart({ regularMarketPrice: 1, currency: null })),
  ).toBeNull();
  expect(await price({ chart: { result: null } })).toBeNull();
});
