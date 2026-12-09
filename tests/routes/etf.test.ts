import { beforeAll, describe, expect, test } from "bun:test";
import type { Db } from "@/db/client";
import type {
  Account,
  ErrorResponse,
  Etf,
  EtfAllocation,
  Transfer,
} from "@/types/responses";
import { ETF_PRICES_FRESH_MS } from "@/routes/etf";
import { fakeClock, fakeQuotes, setupWorkspace } from "@tests/helpers/api";
import { createTestDb } from "@tests/helpers/db";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});

const codeOf = async (res: Response): Promise<string | undefined> =>
  ((await res.json()) as ErrorResponse).code;

type Ws = Awaited<ReturnType<typeof setupWorkspace>>;

const WORLD = { isin: "IE00B4L5Y983", name: "iShares Core MSCI World" };
const EM = { isin: "IE00BKM4GZ66", name: "iShares Core MSCI EM IMI" };

/** Trade Republic (ETFs) and a bank account to put money in from. */
async function withEtfs(ws: Ws) {
  const add = (body: object) =>
    ws.admin.json<Account>("POST", "/expenses/accounts", body, 201);
  return {
    tr: await add({ name: "Trade Republic", kind: "bank", purposes: ["etf"] }),
    bank: await add({ name: "Sparkasse", kind: "bank" }),
    world: await ws.admin.json<Etf>("POST", "/etf/funds", WORLD, 201),
    em: await ws.admin.json<Etf>("POST", "/etf/funds", EM, 201),
  };
}

/** 100 € from the bank into the ETFs. */
const putIn = (groupId: string, bank: Account, tr: Account, over = {}) => ({
  groupId,
  date: "2026-12-01",
  fromAccountId: bank.id,
  fromPurpose: "current",
  toAccountId: tr.id,
  toPurpose: "etf",
  amountCents: 10_000,
  ...over,
});

describe("ETF funds", () => {
  test("the admin lists funds by ISIN and name; everyone reads them", async () => {
    const ws = await setupWorkspace(db);

    const world = await ws.admin.json<Etf>(
      "POST",
      "/etf/funds",
      { isin: " ie00 b4l5 y983 ", name: " World " },
      201,
    );
    await ws.admin.json("POST", "/etf/funds", EM, 201);
    expect(world).toEqual({
      id: expect.any(String),
      isin: "IE00B4L5Y983",
      name: "World",
      inUse: false,
      symbol: null,
      price: null,
      priceCurrency: null,
      priceFetchedAt: null,
    });
    expect(
      (await ws.viewer.json<Etf[]>("GET", "/etf/funds")).map((f) => f.name),
    ).toEqual(["iShares Core MSCI EM IMI", "World"]);

    const renamed = await ws.admin.json<Etf>(
      "PUT",
      `/etf/funds/${world.id}`,
      WORLD,
    );
    expect(renamed).toEqual({ ...world, name: WORLD.name });
    // Its own ISIN stays allowed; another fund's is taken.
    expect(
      await codeOf(await ws.admin.request("PUT", `/etf/funds/${world.id}`, EM)),
    ).toBe("errors.etfIsinTaken");
    expect(
      await codeOf(await ws.admin.request("POST", "/etf/funds", WORLD)),
    ).toBe("errors.etfIsinTaken");
    expect(
      await codeOf(
        await ws.admin.request("POST", "/etf/funds", {
          isin: "IE00B4L5Y984",
          name: "Typo",
        }),
      ),
    ).toBe("errors.isin");
    expect(
      (await ws.contributor.request("POST", "/etf/funds", EM)).status,
    ).toBe(403);
  });

  test("a fund no split names can be deleted; others are not found", async () => {
    const ws = await setupWorkspace(db);
    const other = await setupWorkspace(db);
    const fund = await ws.admin.json<Etf>("POST", "/etf/funds", WORLD, 201);

    const elsewhere = await other.admin.request(
      "DELETE",
      `/etf/funds/${fund.id}`,
    );
    expect(elsewhere.status).toBe(404);
    expect(await codeOf(elsewhere)).toBe("errors.etfNotFound");
    expect((await ws.admin.request("DELETE", "/etf/funds/nope")).status).toBe(
      404,
    );
    expect(
      (await ws.admin.request("DELETE", `/etf/funds/${fund.id}`)).status,
    ).toBe(204);
    expect(await ws.admin.json("GET", "/etf/funds")).toEqual([]);
  });
});

describe("ETF splits", () => {
  test("a transfer into ETFs is split among funds, at most its amount", async () => {
    const ws = await setupWorkspace(db);
    const { tr, bank, world, em } = await withEtfs(ws);
    const moved = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      putIn(ws.g1.id, bank, tr),
      201,
    );
    const url = `/etf/transactions/${moved.id}/allocations`;
    const split = (parts: object[]) =>
      ws.contributor.request("PUT", url, { parts });

    const saved = await ws.contributor.json<EtfAllocation[]>("PUT", url, {
      parts: [
        { etfId: world.id, amountCents: 7000, units: 0.5486 },
        // Typed as a share: it keeps it, to open as one again.
        { etfId: em.id, amountCents: 2500, percent: 25 },
      ],
    });
    // Parts without units are kept without them; amounts have no share.
    expect(saved.toSorted((a, b) => b.amountCents - a.amountCents)).toEqual([
      {
        transferId: moved.id,
        etfId: world.id,
        amountCents: 7000,
        units: 0.5486,
        percent: null,
      },
      {
        transferId: moved.id,
        etfId: em.id,
        amountCents: 2500,
        units: null,
        percent: 25,
      },
    ]);
    for (const percent of [0, -1, 100.5, "25"]) {
      expect(
        await codeOf(
          await split([{ etfId: world.id, amountCents: 100, percent }]),
        ),
      ).toBe("errors.etfPercent");
    }
    expect(
      await codeOf(
        await split([{ etfId: world.id, amountCents: 100, units: 0 }]),
      ),
    ).toBe("errors.etfUnits");
    expect(
      await ws.viewer.json<EtfAllocation[]>("GET", "/etf/allocations"),
    ).toHaveLength(2);
    // Another group's user does not see them.
    expect(await ws.other.json("GET", "/etf/allocations")).toEqual([]);
    // Funds with parts stay.
    expect(
      (await ws.admin.json<Etf[]>("GET", "/etf/funds")).every((f) => f.inUse),
    ).toBe(true);
    expect(
      await codeOf(await ws.admin.request("DELETE", `/etf/funds/${world.id}`)),
    ).toBe("errors.etfInUse");

    expect(
      await codeOf(
        await split([
          { etfId: world.id, amountCents: 7000 },
          { etfId: em.id, amountCents: 3001 },
        ]),
      ),
    ).toBe("errors.etfSplitExceeds");
    expect(
      await codeOf(
        await split([
          { etfId: world.id, amountCents: 1 },
          { etfId: world.id, amountCents: 1 },
        ]),
      ),
    ).toBe("errors.etf");
    expect(
      await codeOf(
        await split([{ etfId: crypto.randomUUID(), amountCents: 1 }]),
      ),
    ).toBe("errors.etf");
    expect((await ws.viewer.request("PUT", url, { parts: [] })).status).toBe(
      403,
    );

    // An empty split clears it.
    expect(await ws.contributor.json("PUT", url, { parts: [] })).toEqual([]);
    expect(await ws.viewer.json("GET", "/etf/allocations")).toEqual([]);
  });

  test("only visible transfers to or from ETFs are split", async () => {
    const ws = await setupWorkspace(db);
    const { tr, bank, world } = await withEtfs(ws);
    const plain = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      {
        ...putIn(ws.g1.id, tr, bank),
        fromPurpose: "etf",
        toPurpose: "current",
      },
      201,
    );
    const toCash = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      {
        ...putIn(ws.g1.id, bank, ws.cash),
        toPurpose: "current",
      },
      201,
    );
    const hidden = await ws.other.json<Transfer>(
      "POST",
      "/expenses/transfers",
      putIn(ws.g2.id, bank, tr),
      201,
    );
    const split = (id: string) =>
      ws.contributor.request("PUT", `/etf/transactions/${id}/allocations`, {
        parts: [{ etfId: world.id, amountCents: 100 }],
      });

    // Money taken out of ETFs is split too: which funds were sold.
    expect((await split(plain.id)).status).toBe(200);
    for (const id of [toCash.id, hidden.id, "nope"]) {
      const res = await split(id);
      expect(res.status).toBe(404);
      expect(await codeOf(res)).toBe("errors.recordNotFound");
    }
  });

  test("an edited transfer keeps its split while it fits, and loses it out of ETFs", async () => {
    const ws = await setupWorkspace(db);
    const { tr, bank, world } = await withEtfs(ws);
    const moved = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      putIn(ws.g1.id, bank, tr),
      201,
    );
    await ws.contributor.json(
      "PUT",
      `/etf/transactions/${moved.id}/allocations`,
      { parts: [{ etfId: world.id, amountCents: 6000 }] },
    );
    const edit = (over: object) =>
      ws.contributor.request(
        "PUT",
        `/expenses/transfers/${moved.id}`,
        putIn(ws.g1.id, bank, tr, over),
      );
    const split = () =>
      ws.contributor.json<EtfAllocation[]>("GET", "/etf/allocations");

    expect((await edit({ amountCents: 6000 })).status).toBe(200);
    expect(await split()).toHaveLength(1);
    expect(await codeOf(await edit({ amountCents: 5999 }))).toBe(
      "errors.etfSplitExceeds",
    );
    const elsewhere = await ws.contributor.request(
      "PUT",
      `/expenses/transfers/${moved.id}`,
      { ...putIn(ws.g1.id, bank, ws.cash), toPurpose: "current" },
    );
    expect(elsewhere.status).toBe(200);
    expect(await split()).toEqual([]);

    // A deleted transfer takes its split along.
    const again = await ws.contributor.json<Transfer>(
      "POST",
      "/expenses/transfers",
      putIn(ws.g1.id, bank, tr),
      201,
    );
    await ws.contributor.json(
      "PUT",
      `/etf/transactions/${again.id}/allocations`,
      { parts: [{ etfId: world.id, amountCents: 100 }] },
    );
    await ws.contributor.request("DELETE", `/expenses/transfers/${again.id}`);
    expect(await split()).toEqual([]);
  });
});

describe("ETF prices", () => {
  const EUNL = { price: 127.6, currency: "EUR" } as const;

  test("prices are found by ISIN, kept on the funds and fetched again once stale", async () => {
    const quotes = fakeQuotes({ [WORLD.isin]: "EUNL.DE" }, { "EUNL.DE": EUNL });
    const clock = fakeClock();
    const ws = await setupWorkspace(db, {
      quotes: quotes.source,
      now: clock.now,
    });
    const { world, em } = await withEtfs(ws);

    const funds = await ws.viewer.json<Etf[]>("POST", "/etf/prices");
    // EM has no listing: it stays unpriced.
    expect(funds.find((f) => f.id === world.id)).toEqual({
      ...world,
      symbol: "EUNL.DE",
      price: 127.6,
      priceCurrency: "EUR",
      priceFetchedAt: clock.now().toISOString(),
    });
    expect(funds.find((f) => f.id === em.id)).toEqual(em);
    expect(quotes.searches.toSorted()).toEqual(
      [EM.isin, WORLD.isin].toSorted(),
    );

    // Fresh prices are not fetched again; the found symbol is kept.
    await ws.viewer.json("POST", "/etf/prices");
    expect(quotes.calls).toEqual(["EUNL.DE"]);
    clock.advance(ETF_PRICES_FRESH_MS);
    quotes.prices["EUNL.DE"] = { price: 130, currency: "EUR" };
    const later = await ws.viewer.json<Etf[]>("POST", "/etf/prices");
    expect(later.find((f) => f.id === world.id)?.price).toBe(130);
    expect(quotes.searches.filter((isin) => isin === WORLD.isin)).toHaveLength(
      1,
    );
    expect(await ws.viewer.json("GET", "/etf/funds")).toEqual(later);
  });

  test("the admin sets the listing; another listing or ISIN drops the stored price", async () => {
    const quotes = fakeQuotes(
      {},
      { "IWDA.L": { price: 138.76, currency: "USD" }, "EUNL.DE": EUNL },
    );
    const clock = fakeClock();
    const ws = await setupWorkspace(db, {
      quotes: quotes.source,
      now: clock.now,
    });
    const fund = await ws.admin.json<Etf>(
      "POST",
      "/etf/funds",
      { ...WORLD, symbol: " iwda.l " },
      201,
    );
    expect(fund.symbol).toBe("IWDA.L");
    const [priced] = await ws.viewer.json<Etf[]>("POST", "/etf/prices");
    expect(priced).toMatchObject({ price: 138.76, priceCurrency: "USD" });
    expect(quotes.searches).toEqual([]);

    // The same listing keeps its price.
    const renamed = await ws.admin.json<Etf>("PUT", `/etf/funds/${fund.id}`, {
      ...WORLD,
      name: "World",
      symbol: "IWDA.L",
    });
    expect(renamed.price).toBe(138.76);
    const relisted = await ws.admin.json<Etf>("PUT", `/etf/funds/${fund.id}`, {
      ...WORLD,
      symbol: "EUNL.DE",
    });
    expect(relisted).toMatchObject({
      symbol: "EUNL.DE",
      price: null,
      priceCurrency: null,
      priceFetchedAt: null,
    });
    const [again] = await ws.viewer.json<Etf[]>("POST", "/etf/prices");
    expect(again?.price).toBe(127.6);
    // Left out, the symbol is cleared and found by ISIN next time.
    const cleared = await ws.admin.json<Etf>(
      "PUT",
      `/etf/funds/${fund.id}`,
      WORLD,
    );
    expect(cleared).toMatchObject({ symbol: null, price: null });

    expect(
      await codeOf(
        await ws.admin.request("POST", "/etf/funds", {
          ...EM,
          symbol: "not a symbol",
        }),
      ),
    ).toBe("errors.etfSymbol");
  });

  test("a failed or empty lookup keeps what was stored", async () => {
    const quotes = fakeQuotes(
      { [WORLD.isin]: "EUNL.DE", [EM.isin]: "EMIM.AS" },
      {},
      ["EUNL.DE"],
    );
    const ws = await setupWorkspace(db, { quotes: quotes.source });
    const { world, em } = await withEtfs(ws);

    const funds = await ws.viewer.json<Etf[]>("POST", "/etf/prices");
    // The failing listing is not stored; the one without a price is.
    expect(funds.find((f) => f.id === world.id)).toEqual(world);
    expect(funds.find((f) => f.id === em.id)).toEqual({
      ...em,
      symbol: "EMIM.AS",
    });
    // Both are asked again next time.
    await ws.viewer.json("POST", "/etf/prices");
    expect(quotes.calls).toHaveLength(4);
  });
});
