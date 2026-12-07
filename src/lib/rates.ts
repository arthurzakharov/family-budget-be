import { eq } from "drizzle-orm";
import type { PriceSource } from "@/api/coingecko";
import type { Db } from "@/db/client";
import { workspaces } from "@/db/schema";
import { CURRENCIES } from "@/lib/currencies";
import type { ExchangeRates } from "@/types/responses";

/**
 * Rates fetched less than this long ago are returned as they are instead of
 * asking the price API again; they move slowly, and the API has rate limits.
 */
export const RATES_FRESH_MS = 60 * 60_000;

/** The workspace's last fetched exchange rates. */
export async function storedRates(
  db: Db,
  workspaceId: string,
): Promise<ExchangeRates> {
  const [workspace] = await db
    .select({
      rates: workspaces.exchangeRates,
      fetchedAt: workspaces.exchangeRatesFetchedAt,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return {
    rates: workspace!.rates ?? {},
    fetchedAt: workspace!.fetchedAt?.toISOString() ?? null,
  };
}

/** The workspace's exchange rates, fetched afresh unless the stored ones are recent. */
export async function freshRates(
  db: Db,
  source: PriceSource,
  workspaceId: string,
  now: Date,
): Promise<ExchangeRates> {
  const stored = await storedRates(db, workspaceId);
  const age =
    stored.fetchedAt === null
      ? Infinity
      : now.getTime() - new Date(stored.fetchedAt).getTime();
  if (age < RATES_FRESH_MS) return stored;
  // Currencies the source no longer knows keep their last rate.
  const rates = {
    ...stored.rates,
    ...(await source.exchangeRates(CURRENCIES)),
  };
  await db
    .update(workspaces)
    .set({ exchangeRates: rates, exchangeRatesFetchedAt: now })
    .where(eq(workspaces.id, workspaceId));
  return { rates, fetchedAt: now.toISOString() };
}
