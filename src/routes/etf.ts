import { Hono } from "hono";
import type { Db } from "@/db/client";
import { transfers } from "@/db/schema";
import { visibleTo } from "@/lib/records";
import { savingsTransactions } from "@/lib/savings";
import { requireUser } from "@/middleware/auth";
import type { AppEnv } from "@/types/app-env";
import type { SavingsTransaction } from "@/types/responses";

/**
 * ETF savings: money put in and taken out, as transfers to and from
 * accounts' `etf` purpose (changed as transfers). Which funds it buys is not
 * followed. Everyone reads it, within their groups.
 */
export function createEtfRoutes(db: Db) {
  const reader = requireUser(db);
  return new Hono<AppEnv>().get("/etf/transactions", reader, async (c) =>
    c.json<SavingsTransaction[]>(
      await savingsTransactions(db, "etf", visibleTo(transfers, c.var.user)),
    ),
  );
}
