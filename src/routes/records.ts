import { Hono } from "hono";
import { and, eq, gte, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { Db } from "@/db/client";
import { cryptoTransactions, transactions } from "@/db/schema";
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

/** The savings purposes a transaction's side can have; any other side (everyday money, the outside world) is money flow. */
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
 * - `moneyFlow`: transactions of everyday money only: income, expenses and
 *   transfers between accounts' everyday money;
 * - `deposit`, `etf`: transactions to or from that purpose (an ETF
 *   transaction's split goes with it);
 * - `crypto`: crypto transactions, and transactions to or from accounts'
 *   crypto.
 * A transfer between two kinds goes with either of them. Only records dated
 * within `from`–`till` go. Lists (accounts, places, categories, funds),
 * deposit rates and planned payments stay; a planned payment does not make its
 * deleted transactions again.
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

      // Transactions of the picked kinds: touching a picked savings purpose,
      // or (money flow) touching none.
      const savings = SAVINGS.filter((k) => picked.has(k));
      const transferKinds: SQL[] = [
        ...(savings.length > 0
          ? [
              or(
                inArray(transactions.fromPurpose, savings),
                inArray(transactions.toPurpose, savings),
              )!,
            ]
          : []),
        ...(picked.has("moneyFlow")
          ? [
              sql`coalesce(${transactions.fromPurpose}, 'current') = 'current' and coalesce(${transactions.toPurpose}, 'current') = 'current'`,
            ]
          : []),
      ];

      const deleted = await db.transaction(async (tx) => {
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
          .delete(transactions)
          .where(
            and(
              eq(transactions.workspaceId, workspaceId),
              ...within(transactions.date),
              or(...transferKinds),
            ),
          )
          .returning({ id: transactions.id });
        return {
          transactions: moves.length,
          cryptoTransactions: trades.length,
        };
      });
      c.var.log.info({ kinds, from, till, ...deleted }, "records deleted");
      return c.json<RecordsDeleted>(deleted);
    },
  );
}
