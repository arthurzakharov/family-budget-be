import type { CoinPriceMap, PriceSource, RateMap } from "@/api/coingecko";
import type { FundPrice, QuoteSource } from "@/api/yahoo";
import { createApp } from "@/app";
import type { Db } from "@/db/client";
import type {
  Account,
  AccountPurpose,
  AuthStatus,
  Group,
  PublicUser,
} from "@/types/responses";
import { createTestLog } from "@tests/helpers/log";

export const TODAY = "2026-03-15";

/** The frontend's origin; allowed by `createTestApp` and sent by `Browser`. */
export const ORIGIN = "http://localhost:5173";

/**
 * A price source instead of CoinGecko. Coin prices are given in euros
 * (`prices`, for the asked coins only) and turned into other currencies at
 * `rates` (units per bitcoin, as the API gives them). Records each price
 * call's coins in `calls` and currency in `currencies`, and counts rate calls.
 */
export function fakePrices(prices: CoinPriceMap = {}, rates: RateMap = {}) {
  const calls: string[][] = [];
  const currencies: string[] = [];
  const counts = { rateCalls: 0 };
  const source: PriceSource = {
    async prices(coins, currency) {
      calls.push([...coins]);
      currencies.push(currency);
      const factor =
        currency === "EUR" ? 1 : (rates[currency] ?? NaN) / (rates.EUR ?? NaN);
      return Object.fromEntries(
        coins.flatMap((coin) =>
          prices[coin] === undefined ? [] : [[coin, prices[coin] * factor]],
        ),
      );
    },
    async exchangeRates(codes) {
      counts.rateCalls += 1;
      return Object.fromEntries(
        codes.flatMap((code) =>
          rates[code] === undefined ? [] : [[code, rates[code]]],
        ),
      );
    },
  };
  return {
    source,
    calls,
    currencies,
    get rateCalls() {
      return counts.rateCalls;
    },
  };
}

/**
 * A quote source instead of Yahoo Finance: `symbols` by ISIN and `prices` by
 * symbol; anything missing is not found, and a symbol in `failing` throws.
 * Records the asked ISINs in `searches` and symbols in `calls`.
 */
export function fakeQuotes(
  symbols: Record<string, string> = {},
  prices: Record<string, FundPrice> = {},
  failing: string[] = [],
) {
  const searches: string[] = [];
  const calls: string[] = [];
  const source: QuoteSource = {
    async findSymbol(isin) {
      searches.push(isin);
      return symbols[isin] ?? null;
    },
    async price(symbol) {
      calls.push(symbol);
      if (failing.includes(symbol)) throw new Error("upstream down");
      return prices[symbol] ?? null;
    },
  };
  return { source, searches, calls, prices };
}

/** A clock the test moves forward by hand. */
export function fakeClock(start = "2026-03-15T12:00:00.000Z") {
  let time = new Date(start).getTime();
  return {
    now: () => new Date(time),
    advance: (ms: number) => {
      time += ms;
    },
  };
}

type CreateTestAppParams = {
  db: Db;
  origin?: string[];
  secure?: boolean;
  prices?: PriceSource;
  quotes?: QuoteSource;
  now?: () => Date;
};

export function createTestApp({
  db,
  origin = [ORIGIN],
  secure = false,
  prices = fakePrices().source,
  quotes = fakeQuotes().source,
  now,
}: CreateTestAppParams) {
  const { log } = createTestLog();
  return createApp({
    log,
    commitInfo: null,
    origin,
    db,
    cookie: { secure },
    today: () => TODAY,
    prices,
    quotes,
    now,
  });
}

type TestApp = ReturnType<typeof createTestApp>;

/** Sends JSON requests to the app and keeps the session cookie, like a browser. */
export class Browser {
  #cookie: string | undefined;

  public constructor(public readonly app: TestApp) {}

  public get cookie(): string | undefined {
    return this.#cookie;
  }

  public async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    // A form (e.g. a file upload) goes as multipart, anything else as JSON.
    const form = body instanceof FormData;
    const res = await this.app.request(path, {
      method,
      headers: {
        Origin: ORIGIN,
        ...(this.#cookie && { Cookie: this.#cookie }),
        ...(body !== undefined &&
          !form && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && {
        body: form ? body : JSON.stringify(body),
      }),
    });
    const setCookie = res.headers.get("Set-Cookie");
    if (setCookie) {
      const pair = setCookie.split(";")[0]!;
      this.#cookie = pair.endsWith("=") ? undefined : pair;
    }
    return res;
  }

  /** Sends a request and returns the JSON body, failing on an unexpected status. */
  public async json<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    status = 200,
  ): Promise<NoInfer<T>> {
    const res = await this.request(method, path, body);
    if (res.status !== status) {
      throw new Error(
        `${method} ${path}: expected ${status}, got ${res.status} ${await res.text()}`,
      );
    }
    return (await res.json()) as T;
  }

  /** Logs in as a user of the workspace (both steps). */
  public async login(email: string, userId: string): Promise<AuthStatus> {
    await this.json("POST", "/auth/login", { email, password: PASSWORD });
    return this.json<AuthStatus>("POST", "/auth/user-login", {
      userId,
      password: PASSWORD,
    });
  }
}

export const PASSWORD = "secret1";

/**
 * A workspace with two groups and four users, each logged in in their own browser:
 * admin; contributor in g1; viewer in g1; other (contributor) in g2. It has
 * the euro turned on, as its default currency, and one account, `cash`:
 * cash in euros.
 */
export async function setupWorkspace(
  db: Db,
  options: Omit<CreateTestAppParams, "db"> = {},
) {
  const app = createTestApp({ db, ...options });
  const email = `${crypto.randomUUID()}@example.com`;
  const admin = new Browser(app);
  const signup = await admin.json<AuthStatus & { stage: "user" }>(
    "POST",
    "/auth/signup",
    { email, password: PASSWORD, name: "Admin", userPassword: PASSWORD },
  );
  const g1 = await admin.json<Group>(
    "POST",
    "/groups",
    { name: "Family" },
    201,
  );
  const g2 = await admin.json<Group>(
    "POST",
    "/groups",
    { name: "Father" },
    201,
  );
  await admin.json("PUT", "/currencies", { enabled: ["EUR"] });
  const cash = await admin.json<Account>(
    "POST",
    "/expenses/accounts",
    { name: "Cash", kind: "cash" },
    201,
  );
  const createUser = (name: string, role: string, groupIds: string[]) =>
    admin.json<PublicUser>(
      "POST",
      "/users",
      { name, role, password: PASSWORD, groupIds },
      201,
    );
  const users = {
    admin: signup.user,
    contributor: await createUser("Vera", "contributor", [g1.id]),
    viewer: await createUser("Kid", "viewer", [g1.id]),
    other: await createUser("Dad", "contributor", [g2.id]),
  };
  const browserFor = async (user: PublicUser) => {
    const browser = new Browser(app);
    await browser.login(email, user.id);
    return browser;
  };
  return {
    app,
    email,
    g1,
    g2,
    cash,
    users,
    admin,
    contributor: await browserFor(users.contributor),
    viewer: await browserFor(users.viewer),
    other: await browserFor(users.other),
  };
}

/**
 * The sides of income or an expense at an account's money (everyday money
 * unless `purpose` says): an expense leaves the account, income reaches it.
 */
export function sides(
  kind: "expense" | "income",
  accountId: string,
  purpose: AccountPurpose = "current",
): {
  fromAccountId: string | null;
  fromPurpose: AccountPurpose | null;
  toAccountId: string | null;
  toPurpose: AccountPurpose | null;
} {
  return kind === "expense"
    ? {
        fromAccountId: accountId,
        fromPurpose: purpose,
        toAccountId: null,
        toPurpose: null,
      }
    : {
        fromAccountId: null,
        fromPurpose: null,
        toAccountId: accountId,
        toPurpose: purpose,
      };
}
