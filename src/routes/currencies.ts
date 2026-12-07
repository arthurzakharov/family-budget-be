import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { PriceSource } from "@/api/coingecko";
import type { Db } from "@/db/client";
import { workspaces } from "@/db/schema";
import { ApiError } from "@/errors";
import {
  CURRENCIES,
  currenciesInUse,
  orderedCurrencies,
  workspaceCurrencies,
} from "@/lib/currencies";
import { freshRates, storedRates } from "@/lib/rates";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { CurrencySettings, ExchangeRates } from "@/types/responses";

const code = z.enum(CURRENCIES, { error: "errors.currency" });

const currenciesSchema = z.object({
  enabled: z.array(code, { error: "errors.currency" }),
  /** Left out, the default stays (or becomes the first currency turned on). */
  default: code.optional(),
});

type CurrencyRoutesParams = {
  db: Db;
  /** Where exchange rates come from (CoinGecko in production). */
  prices: PriceSource;
  /** The current time; injectable for tests. */
  now: () => Date;
};

/**
 * The currencies accounts and records can be in, and exchange rates between
 * them. Everyone reads them, only the admin turns currencies on and off and
 * picks the default one: the currency totals and crypto prices are in. None
 * is on at first; the first one turned on becomes the default. A currency in
 * use stays on, and so does the default while others are on. Exchange rates
 * are fetched on request (anyone may ask) and kept on the workspace.
 */
export function createCurrencyRoutes({
  db,
  prices,
  now,
}: CurrencyRoutesParams) {
  async function settings(workspaceId: string): Promise<CurrencySettings> {
    const [current, inUse] = await Promise.all([
      workspaceCurrencies(db, workspaceId),
      currenciesInUse(db, workspaceId),
    ]);
    return { ...current, inUse };
  }

  const reader = requireUser(db);

  return new Hono<AppEnv>()
    .get("/currencies", reader, async (c) =>
      c.json<CurrencySettings>(await settings(c.var.user.workspaceId)),
    )
    .put(
      "/currencies",
      requireUser(db, { admin: true }),
      validate("json", currenciesSchema),
      async (c) => {
        const body = c.req.valid("json");
        const { workspaceId } = c.var.user;
        const before = await settings(workspaceId);
        const enabled = orderedCurrencies(body.enabled);
        if (before.inUse.some((used) => !enabled.includes(used))) {
          throw new ApiError(400, "errors.currencyInUse");
        }
        let chosen: CurrencySettings["default"];
        if (body.default !== undefined) {
          if (!enabled.includes(body.default)) {
            throw new ApiError(400, "errors.currencyDefault");
          }
          chosen = body.default;
        } else if (before.default && enabled.includes(before.default)) {
          chosen = before.default;
        } else if (before.default && enabled.length > 0) {
          // The admin picks another default before turning this one off.
          throw new ApiError(400, "errors.currencyIsDefault");
        } else {
          chosen = enabled[0] ?? null;
        }
        await db
          .update(workspaces)
          .set({ enabledCurrencies: enabled, defaultCurrency: chosen })
          .where(eq(workspaces.id, workspaceId));
        return c.json<CurrencySettings>({
          enabled,
          default: chosen,
          inUse: before.inUse,
        });
      },
    )
    .get("/currencies/rates", reader, async (c) =>
      c.json<ExchangeRates>(await storedRates(db, c.var.user.workspaceId)),
    )
    .post("/currencies/rates", reader, async (c) =>
      c.json<ExchangeRates>(
        await freshRates(db, prices, c.var.user.workspaceId, now()),
      ),
    );
}
