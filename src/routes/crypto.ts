import { Hono } from "hono";
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { z } from "zod";
import type { PriceSource } from "@/api/coingecko";
import type { Db } from "@/db/client";
import {
  cryptoTransactionType,
  cryptoTransactions,
  transactions,
  workspaces,
} from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, chosenUserId, recordId } from "@/lib/access";
import { COINS, enabledCoins } from "@/lib/coins";
import { defaultCurrency, PRICE_CURRENCIES } from "@/lib/currencies";
import { freshRates } from "@/lib/rates";
import { visibleRecord, visibleTo } from "@/lib/records";
import { savingsTransactions } from "@/lib/savings";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type {
  CoinPrices,
  CoinSymbol,
  CryptoMatch,
  CryptoTransaction,
  CryptoTransactionType,
  CurrencyCode,
  SavingsTransaction,
} from "@/types/responses";

const coin = z.enum(COINS, { error: "errors.coin" });

const coinsSchema = z.object({
  enabled: z.array(coin, { error: "errors.coin" }),
});

const transactionSchema = z.object({
  groupId: Schemas.groupId,
  coin,
  type: z.enum(cryptoTransactionType.enumValues, {
    error: "errors.cryptoType",
  }),
  date: Schemas.date(),
  amount: Schemas.positiveDecimal("errors.amount"),
  price: Schemas.positiveDecimal("errors.cryptoRate"),
  /** Optional; a transaction without a fee is saved with 0. */
  fee: Schemas.nonNegativeDecimal("errors.cryptoFee").default(0),
  userId: Schemas.recordUserId,
});

const linkSchema = z.object({
  /** The transfer to link; `null` unlinks. */
  transferId: z.uuid({ error: "errors.recordNotFound" }).nullable(),
});

/** Trades paid with money: only buys and sells can be linked to a transfer. */
const TRADES: CryptoTransactionType[] = ["buy", "sell"];

/**
 * A trade's money in cents: its coins times the price, plus the fee for a buy
 * (what it cost), less it for a sell (what came in).
 */
export const tradeCents = (t: {
  type: CryptoTransactionType;
  amount: number;
  price: number;
  fee: number;
}): number =>
  Math.round((t.amount * t.price + (t.type === "buy" ? t.fee : -t.fee)) * 100);

/** Whether a transfer goes the trade's way: a buy is paid into crypto, a sell's money comes out of it. */
const fitsTrade = (
  type: CryptoTransactionType,
  t: { fromPurpose: string | null; toPurpose: string | null },
): boolean =>
  type === "buy" ? t.toPurpose === "crypto" : t.fromPurpose === "crypto";

const columns = {
  id: cryptoTransactions.id,
  userId: cryptoTransactions.userId,
  groupId: cryptoTransactions.groupId,
  date: cryptoTransactions.date,
  coin: cryptoTransactions.coin,
  type: cryptoTransactions.type,
  amount: cryptoTransactions.amount,
  price: cryptoTransactions.price,
  fee: cryptoTransactions.fee,
  currency: cryptoTransactions.currency,
  transferId: cryptoTransactions.transferId,
};

const NOT_FOUND = "errors.transactionNotFound";

/**
 * Prices fetched less than this long ago are returned as they are instead of
 * asking CoinGecko again, so repeated clicks (or several family members at
 * once) stay within its rate limits.
 */
export const PRICES_FRESH_MS = 60_000;

type CryptoRoutesParams = {
  db: Db;
  /** Where current coin prices come from (CoinGecko in production). */
  prices: PriceSource;
  /** The current time; injectable for tests. */
  now: () => Date;
};

/** Rows hold any text in `coin`; the API only ever writes `CoinSymbol`s. */
const toTransaction = (
  row: { coin: string } & Omit<CryptoTransaction, "coin">,
) => row as CryptoTransaction;

/**
 * Crypto transactions (buys, sells, transfers and rewards). Everyone reads the coins the workspace trades, only
 * the admin changes them. Reading transactions is for everyone, changes need
 * a non-viewer; both only within the user's groups. Current prices are fetched
 * only on request (anyone may ask) and kept on the workspace, so everyone
 * sees the same prices without further calls to the price API.
 */
export function createCryptoRoutes({ db, prices, now }: CryptoRoutesParams) {
  async function storedPrices(workspaceId: string) {
    const [workspace] = await db
      .select({
        enabledCoins: workspaces.enabledCoins,
        coinPrices: workspaces.coinPrices,
        coinPricesCurrency: workspaces.coinPricesCurrency,
        coinPricesFetchedAt: workspaces.coinPricesFetchedAt,
      })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    return workspace!;
  }

  const toCoinPrices = (
    coinPrices: Record<string, number> | null,
    currency: CurrencyCode | null,
    fetchedAt: Date | null,
  ): CoinPrices => ({
    prices: coinPrices ?? {},
    currency,
    fetchedAt: fetchedAt?.toISOString() ?? null,
  });

  /**
   * Current prices in `currency`. The price API quotes coins in most
   * currencies; in the others, prices in euros are turned into it at the
   * current exchange rate (coins without one are left out).
   */
  async function fetchPrices(
    workspaceId: string,
    coins: CoinSymbol[],
    currency: CurrencyCode,
  ) {
    if (PRICE_CURRENCIES.includes(currency)) {
      return prices.prices(coins, currency);
    }
    const [inEuros, { rates }] = await Promise.all([
      prices.prices(coins, "EUR"),
      freshRates(db, prices, workspaceId, now()),
    ]);
    const to = rates[currency];
    const from = rates.EUR;
    if (to === undefined || from === undefined) return {};
    return Object.fromEntries(
      Object.entries(inEuros).map(([coin, price]) => [
        coin,
        (price * to) / from,
      ]),
    );
  }

  async function coinsOf(workspaceId: string): Promise<CoinSymbol[]> {
    const [workspace] = await db
      .select({ enabledCoins: workspaces.enabledCoins })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    return enabledCoins(workspace!.enabledCoins);
  }

  /**
   * Throws unless the coin is traded and the group usable. When editing, the
   * record's own coin stays allowed even if the admin has turned it off since.
   */
  async function assertValid(
    user: CurrentUser,
    body: { coin: CoinSymbol; groupId: string },
    existingCoin?: string,
  ) {
    const coins = await coinsOf(user.workspaceId);
    if (!coins.includes(body.coin) && body.coin !== existingCoin) {
      throw new ApiError(400, "errors.coin");
    }
    await assertUsableGroup(db, user, body.groupId);
  }

  async function findTransaction(user: CurrentUser, id: string) {
    const [found] = await db
      .select(columns)
      .from(cryptoTransactions)
      .where(visibleRecord(cryptoTransactions, user, recordId(id, NOT_FOUND)));
    if (!found) throw new ApiError(404, NOT_FOUND);
    return found;
  }

  /**
   * Throws unless a trade of `type` can be linked to the transfer: 400
   * `errors.cryptoLinkType` for a trade that is not a buy or sell,
   * `errors.recordNotFound` for a transfer the user cannot see and
   * `errors.cryptoLinkTransfer` for one that does not go the trade's way.
   */
  async function assertLinkable(
    user: CurrentUser,
    type: CryptoTransactionType,
    transferId: string,
  ) {
    if (!TRADES.includes(type)) {
      throw new ApiError(400, "errors.cryptoLinkType");
    }
    const [found] = await db
      .select({
        fromPurpose: transactions.fromPurpose,
        toPurpose: transactions.toPurpose,
      })
      .from(transactions)
      .where(visibleRecord(transactions, user, transferId));
    if (!found) throw new ApiError(400, "errors.recordNotFound");
    if (!fitsTrade(type, found)) {
      throw new ApiError(400, "errors.cryptoLinkTransfer");
    }
  }

  const reader = requireUser(db);
  const editor = requireUser(db, { edit: true });

  return (
    new Hono<AppEnv>()
      .get("/crypto/coins", reader, async (c) =>
        c.json<CoinSymbol[]>(await coinsOf(c.var.user.workspaceId)),
      )
      // Coins some record is of, for the admin's coin list; turning one off
      // leaves its records as they are.
      .get(
        "/crypto/coins/in-use",
        requireUser(db, { admin: true }),
        async (c) => {
          const used = await db
            .selectDistinct({ coin: cryptoTransactions.coin })
            .from(cryptoTransactions)
            .where(eq(cryptoTransactions.workspaceId, c.var.user.workspaceId));
          const coins = new Set(used.map((row) => row.coin));
          return c.json<CoinSymbol[]>(COINS.filter((coin) => coins.has(coin)));
        },
      )
      .put(
        "/crypto/coins",
        requireUser(db, { admin: true }),
        validate("json", coinsSchema),
        async (c) => {
          const enabled = [...new Set(c.req.valid("json").enabled)];
          await db
            .update(workspaces)
            .set({ enabledCoins: enabled })
            .where(eq(workspaces.id, c.var.user.workspaceId));
          return c.json<CoinSymbol[]>(enabled);
        },
      )
      .get("/crypto/prices", reader, async (c) => {
        const stored = await storedPrices(c.var.user.workspaceId);
        return c.json<CoinPrices>(
          toCoinPrices(
            stored.coinPrices,
            stored.coinPricesCurrency,
            stored.coinPricesFetchedAt,
          ),
        );
      })
      .post("/crypto/prices", reader, async (c) => {
        const workspaceId = c.var.user.workspaceId;
        const [stored, currency] = await Promise.all([
          storedPrices(workspaceId),
          defaultCurrency(db, workspaceId),
        ]);
        const coins = enabledCoins(stored.enabledCoins);
        const fetchedAt = stored.coinPricesFetchedAt;
        // Prices in another currency (the default has changed since) are of no use.
        const kept =
          stored.coinPricesCurrency === currency ? stored.coinPrices : {};
        // Recently fetched in this currency and covering every traded coin: nothing to ask for.
        const fresh =
          stored.coinPricesCurrency === currency &&
          fetchedAt !== null &&
          now().getTime() - fetchedAt.getTime() < PRICES_FRESH_MS &&
          coins.every((coin) => stored.coinPrices?.[coin] !== undefined);
        if (fresh) {
          return c.json<CoinPrices>(
            toCoinPrices(stored.coinPrices, currency, fetchedAt),
          );
        }
        // Coins turned off keep their last price, so old holdings still have one.
        const merged = {
          ...kept,
          ...(await fetchPrices(workspaceId, coins, currency)),
        };
        const at = now();
        await db
          .update(workspaces)
          .set({
            coinPrices: merged,
            coinPricesCurrency: currency,
            coinPricesFetchedAt: at,
          })
          .where(eq(workspaces.id, workspaceId));
        return c.json<CoinPrices>(toCoinPrices(merged, currency, at));
      })
      .get("/crypto/transactions", reader, async (c) =>
        c.json<CryptoTransaction[]>(
          (
            await db
              .select(columns)
              .from(cryptoTransactions)
              .where(visibleTo(cryptoTransactions, c.var.user))
              .orderBy(cryptoTransactions.date, cryptoTransactions.createdAt)
          ).map(toTransaction),
        ),
      )
      // Money moved to and from accounts' crypto (e.g. to Revolut X), as savings transactions.
      .get("/crypto/transfers", reader, async (c) =>
        c.json<SavingsTransaction[]>(
          await savingsTransactions(
            db,
            "crypto",
            visibleTo(transactions, c.var.user),
          ),
        ),
      )
      .get("/crypto/matches", reader, async (c) => {
        const user = c.var.user;
        const [trades, moves, linked] = await Promise.all([
          db
            .select(columns)
            .from(cryptoTransactions)
            .where(
              and(
                visibleTo(cryptoTransactions, user),
                isNull(cryptoTransactions.transferId),
                inArray(cryptoTransactions.type, TRADES),
              ),
            ),
          db
            .select({
              id: transactions.id,
              date: transactions.date,
              amountCents: transactions.amountCents,
              currency: transactions.currency,
              fromPurpose: transactions.fromPurpose,
              toPurpose: transactions.toPurpose,
            })
            .from(transactions)
            .where(
              and(
                visibleTo(transactions, user),
                or(
                  eq(transactions.toPurpose, "crypto"),
                  eq(transactions.fromPurpose, "crypto"),
                ),
              ),
            ),
          // A transfer some trade is linked to already is taken.
          db
            .selectDistinct({ id: cryptoTransactions.transferId })
            .from(cryptoTransactions)
            .where(
              and(
                eq(cryptoTransactions.workspaceId, user.workspaceId),
                isNotNull(cryptoTransactions.transferId),
              ),
            ),
        ]);
        const taken = new Set(linked.map((l) => l.id));
        // A cent apart still matches: the exchange rounds the trade's money its own way.
        return c.json<CryptoMatch[]>(
          moves
            .filter((m) => !taken.has(m.id))
            .flatMap((m) =>
              trades
                .filter(
                  (t) =>
                    t.date === m.date &&
                    t.currency === m.currency &&
                    fitsTrade(t.type, m) &&
                    Math.abs(tradeCents(t) - m.amountCents) <= 1,
                )
                .map((t) => ({ cryptoTransactionId: t.id, transferId: m.id })),
            ),
        );
      })
      .put(
        "/crypto/transactions/:id/transfer",
        editor,
        validate("json", linkSchema),
        async (c) => {
          const user = c.var.user;
          const existing = await findTransaction(user, c.req.param("id"));
          const { transferId } = c.req.valid("json");
          if (transferId !== null) {
            await assertLinkable(user, existing.type, transferId);
          }
          const [updated] = await db
            .update(cryptoTransactions)
            .set({ transferId })
            .where(eq(cryptoTransactions.id, existing.id))
            .returning(columns);
          return c.json<CryptoTransaction>(toTransaction(updated!));
        },
      )
      .post(
        "/crypto/transactions",
        editor,
        validate("json", transactionSchema),
        async (c) => {
          const { userId, ...body } = c.req.valid("json");
          const user = c.var.user;
          await assertValid(user, body);
          // Prices and fees are in the default currency; edits keep the transaction's.
          const currency = await defaultCurrency(db, user.workspaceId);
          const owner =
            (await chosenUserId(db, user, userId, body.groupId)) ?? user.id;
          const [created] = await db
            .insert(cryptoTransactions)
            .values({
              ...body,
              currency,
              workspaceId: user.workspaceId,
              userId: owner,
            })
            .returning(columns);
          return c.json<CryptoTransaction>(toTransaction(created!), 201);
        },
      )
      .put(
        "/crypto/transactions/:id",
        editor,
        validate("json", transactionSchema),
        async (c) => {
          const { userId, ...body } = c.req.valid("json");
          const user = c.var.user;
          const existing = await findTransaction(user, c.req.param("id"));
          await assertValid(user, body, existing.coin);
          // Keeps the user unless the admin picked another one.
          const owner = await chosenUserId(db, user, userId, body.groupId);
          // A trade of another type no longer fits its transfer.
          const unlink = body.type !== existing.type && { transferId: null };
          const [updated] = await db
            .update(cryptoTransactions)
            .set({ ...body, ...(owner && { userId: owner }), ...unlink })
            .where(eq(cryptoTransactions.id, existing.id))
            .returning(columns);
          return c.json<CryptoTransaction>(toTransaction(updated!));
        },
      )
      .delete("/crypto/transactions/:id", editor, async (c) => {
        const existing = await findTransaction(c.var.user, c.req.param("id"));
        await db
          .delete(cryptoTransactions)
          .where(eq(cryptoTransactions.id, existing.id));
        return c.body(null, 204);
      })
  );
}
