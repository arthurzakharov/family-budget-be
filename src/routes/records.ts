import { Hono } from "hono";
import { and, eq, gte, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { Db } from "@/db/client";
import { cryptoTransactions, expenseEntries, transfers } from "@/db/schema";
import * as Schemas from "@/lib/schemas";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { RecordKind, RecordsDeleted } from "@/types/responses";

const RECORD_KINDS = [
  "moneyFlow",
  "deposit",
  "etf",
  "crypto",
] as const satisfies readonly RecordKind[];

/** The savings purposes a transfer's side can have; any other side (everyday money, outside the books) is money flow. */
const SAVINGS = ["deposit", "etf", "crypto"] as const;

const deleteSchema = z
  .object({
    /** At least one kind of record. */
    kinds: z
      .array(z.enum(RECORD_KINDS, { error: "errors.recordKinds" }), {
        error: "errors.recordKinds",
      })
      .min(1, { error: "errors.recordKinds" }),
    /** The first and last day of the records; `null` or left out: no limit. */
    from: Schemas.date("errors.from").nullish(),
    till: Schemas.date("errors.till").nullish(),
  })
  .refine((r) => !r.from || !r.till || r.from <= r.till, {
    error: "errors.fromAfterTill",
    path: ["till"],
  });

/**
 * Deleting the workspace's records in bulk, e.g. to import statements again.
 * Admin only. Each kind of record goes:
 * - `moneyFlow`: income and expense entries, and transfers between accounts'
 *   everyday money (or from or out of the books);
 * - `deposit`, `etf`: transfers to or from that purpose (an ETF transfer's
 *   split goes with it);
 * - `crypto`: crypto transactions, and transfers to or from accounts' crypto.
 * A transfer between two savings goes with either of them. Only records dated
 * within `from`–`till` go. Lists (accounts, places, categories, funds),
 * deposit rates and planned payments stay; a planned payment does not make its
 * deleted entries again.
 */
export function createRecordRoutes(db: Db) {
  const admin = requireUser(db, { admin: true });

  return new Hono<AppEnv>().post(
    "/records/delete",
    admin,
    validate("json", deleteSchema),
    async (c) => {
      const { kinds, from, till } = c.req.valid("json");
      const { workspaceId } = c.var.user;
      const picked = new Set(kinds);
      const within = (date: PgColumn): SQL[] => [
        ...(from ? [gte(date, from)] : []),
        ...(till ? [lte(date, till)] : []),
      ];

      // Transfers of the picked kinds: touching a picked savings purpose, or
      // (money flow) touching none.
      const savings = SAVINGS.filter((k) => picked.has(k));
      const transferKinds: SQL[] = [
        ...(savings.length > 0
          ? [
              or(
                inArray(transfers.fromPurpose, savings),
                inArray(transfers.toPurpose, savings),
              )!,
            ]
          : []),
        ...(picked.has("moneyFlow")
          ? [
              sql`coalesce(${transfers.fromPurpose}, 'current') = 'current' and coalesce(${transfers.toPurpose}, 'current') = 'current'`,
            ]
          : []),
      ];

      const deleted = await db.transaction(async (tx) => {
        const entries = picked.has("moneyFlow")
          ? await tx
              .delete(expenseEntries)
              .where(
                and(
                  eq(expenseEntries.workspaceId, workspaceId),
                  ...within(expenseEntries.date),
                ),
              )
              .returning({ id: expenseEntries.id })
          : [];
        const trades = picked.has("crypto")
          ? await tx
              .delete(cryptoTransactions)
              .where(
                and(
                  eq(cryptoTransactions.workspaceId, workspaceId),
                  ...within(cryptoTransactions.date),
                ),
              )
              .returning({ id: cryptoTransactions.id })
          : [];
        const moves = await tx
          .delete(transfers)
          .where(
            and(
              eq(transfers.workspaceId, workspaceId),
              ...within(transfers.date),
              or(...transferKinds),
            ),
          )
          .returning({ id: transfers.id });
        return {
          entries: entries.length,
          transfers: moves.length,
          cryptoTransactions: trades.length,
        };
      });
      c.var.log.info({ kinds, from, till, ...deleted }, "records deleted");
      return c.json<RecordsDeleted>(deleted);
    },
  );
}
