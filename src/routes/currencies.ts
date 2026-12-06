import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { workspaces } from "@/db/schema";
import {
  CURRENCIES,
  enabledCurrencies,
  workspaceCurrencies,
} from "@/lib/currencies";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { CurrencyCode } from "@/types/responses";

const currenciesSchema = z.object({
  enabled: z.array(z.enum(CURRENCIES, { error: "errors.currency" }), {
    error: "errors.currency",
  }),
});

/**
 * The currencies new bank accounts and cash records can be in. Everyone reads
 * them, only the admin turns them on and off; the euro is always on. Records
 * keep their currency when it is turned off.
 */
export function createCurrencyRoutes(db: Db) {
  return new Hono<AppEnv>()
    .get("/currencies", requireUser(db), async (c) =>
      c.json<CurrencyCode[]>(
        await workspaceCurrencies(db, c.var.user.workspaceId),
      ),
    )
    .put(
      "/currencies",
      requireUser(db, { admin: true }),
      validate("json", currenciesSchema),
      async (c) => {
        const enabled = enabledCurrencies(c.req.valid("json").enabled);
        await db
          .update(workspaces)
          .set({ enabledCurrencies: enabled })
          .where(eq(workspaces.id, c.var.user.workspaceId));
        return c.json<CurrencyCode[]>(enabled);
      },
    );
}
