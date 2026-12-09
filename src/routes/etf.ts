import { Hono } from "hono";
import { and, asc, eq, exists, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { QuoteSource } from "@/api/yahoo";
import { getRequestLog } from "@/contexts/request";
import type { Db } from "@/db/client";
import { etfAllocations, etfs, transfers } from "@/db/schema";
import { ApiError } from "@/errors";
import { recordId } from "@/lib/access";
import { visibleRecord, visibleTo } from "@/lib/records";
import { savingsTransactions } from "@/lib/savings";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type { Etf, EtfAllocation, SavingsTransaction } from "@/types/responses";

const fundSchema = z.object({
  isin: Schemas.isin,
  name: Schemas.name,
  /** The listing to price it by; left out or empty, it is found by ISIN. */
  symbol: z
    .string({ error: "errors.etfSymbol" })
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9.^=-]{0,20}$/, { error: "errors.etfSymbol" })
    .optional()
    .transform((value) => value || null),
});

const splitSchema = z.object({
  /** The transfer's parts, one per fund; an empty list clears the split. */
  parts: z.array(
    z.object({
      etfId: z.uuid({ error: "errors.etf" }),
      amountCents: Schemas.amountCents,
      units: z
        .number({ error: "errors.etfUnits" })
        .positive({ error: "errors.etfUnits" })
        .max(1e15, { error: "errors.etfUnits" })
        .nullable()
        .optional()
        .transform((value) => value ?? null),
      /** The share it was typed as, so it opens as a share again; leave out for an amount. */
      percent: z
        .number({ error: "errors.etfPercent" })
        .positive({ error: "errors.etfPercent" })
        .max(100, { error: "errors.etfPercent" })
        .nullable()
        .optional()
        .transform((value) => value ?? null),
    }),
    { error: "errors.etf" },
  ),
});

const NOT_FOUND = "errors.etfNotFound";

/**
 * Prices fetched less than this long ago are returned as they are instead of
 * asking the price source again, so repeated clicks stay within its limits.
 */
export const ETF_PRICES_FRESH_MS = 60_000;

type EtfRoutesParams = {
  db: Db;
  /** Where fund prices come from (Yahoo Finance in production). */
  quotes: QuoteSource;
  /** The current time; injectable for tests. */
  now: () => Date;
};
const TRANSFER_NOT_FOUND = "errors.recordNotFound";

/** Whether a transfer moves money into or out of ETF savings. */
const touchesEtf = or(
  eq(transfers.fromPurpose, "etf"),
  eq(transfers.toPurpose, "etf"),
)!;

/**
 * ETF savings: money put in and taken out, as transfers to and from
 * accounts' `etf` purpose (changed as transfers). The admin lists the funds
 * (ISIN and name) the workspace saves in; a transfer can be split among them
 * (how much went into or came out of each), at most its amount. Everyone
 * reads it, within their groups; splitting is for non-viewers. Current fund
 * prices are fetched only on request (anyone may ask) and kept on the funds,
 * so everyone sees the same prices.
 */
export function createEtfRoutes({ db, quotes, now }: EtfRoutesParams) {
  const reader = requireUser(db);
  const editor = requireUser(db, { edit: true });
  const admin = requireUser(db, { admin: true });

  // Built on use: the app's routes are made before any database is at hand in some tests.
  const fundColumns = () => ({
    id: etfs.id,
    isin: etfs.isin,
    name: etfs.name,
    inUse: exists(
      db
        .select({ one: etfAllocations.etfId })
        .from(etfAllocations)
        .where(eq(etfAllocations.etfId, etfs.id)),
    ).mapWith(Boolean),
    symbol: etfs.symbol,
    price: etfs.price,
    priceCurrency: etfs.priceCurrency,
    priceFetchedAt: etfs.priceFetchedAt,
  });

  const toFund = ({
    priceFetchedAt,
    ...fund
  }: Omit<Etf, "priceFetchedAt"> & { priceFetchedAt: Date | null }): Etf => ({
    ...fund,
    priceFetchedAt: priceFetchedAt?.toISOString() ?? null,
  });

  const listFunds = async (workspaceId: string): Promise<Etf[]> =>
    (
      await db
        .select(fundColumns())
        .from(etfs)
        .where(eq(etfs.workspaceId, workspaceId))
        .orderBy(asc(sql`lower(${etfs.name})`))
    ).map(toFund);

  /**
   * Fetches the price of a fund whose stored one is stale, finding its
   * listing by ISIN first when it has none. A failed lookup keeps what was
   * stored, so the next request tries again.
   */
  async function refreshPrice(fund: Etf, at: Date) {
    const age =
      fund.priceFetchedAt === null
        ? Infinity
        : at.getTime() - new Date(fund.priceFetchedAt).getTime();
    if (age < ETF_PRICES_FRESH_MS) return;
    try {
      const symbol = fund.symbol ?? (await quotes.findSymbol(fund.isin));
      if (symbol === null) return;
      const found = await quotes.price(symbol);
      await db
        .update(etfs)
        .set({
          symbol,
          ...(found && {
            price: found.price,
            priceCurrency: found.currency,
            priceFetchedAt: at,
          }),
        })
        .where(eq(etfs.id, fund.id));
    } catch (err) {
      getRequestLog().warn(
        { err, etfId: fund.id },
        "fetching an ETF price failed",
      );
    }
  }

  async function findFund(workspaceId: string, id: string): Promise<Etf> {
    const [found] = await db
      .select(fundColumns())
      .from(etfs)
      .where(
        and(
          eq(etfs.id, recordId(id, NOT_FOUND)),
          eq(etfs.workspaceId, workspaceId),
        ),
      );
    if (!found) throw new ApiError(404, NOT_FOUND);
    return toFund(found);
  }

  /** Throws 400 `errors.etfIsinTaken` when another of the workspace's funds has the ISIN. */
  async function assertFreeIsin(
    workspaceId: string,
    isin: string,
    id?: string,
  ) {
    const [taken] = await db
      .select({ id: etfs.id })
      .from(etfs)
      .where(and(eq(etfs.workspaceId, workspaceId), eq(etfs.isin, isin)));
    if (taken && taken.id !== id) {
      throw new ApiError(400, "errors.etfIsinTaken");
    }
  }

  /** A transfer to or from ETF savings the user can see, or 404 `errors.recordNotFound`. */
  async function findEtfTransfer(user: CurrentUser, id: string) {
    const [found] = await db
      .select({ id: transfers.id, amountCents: transfers.amountCents })
      .from(transfers)
      .where(
        and(
          visibleRecord(transfers, user, recordId(id, TRANSFER_NOT_FOUND)),
          touchesEtf,
        ),
      );
    if (!found) throw new ApiError(404, TRANSFER_NOT_FOUND);
    return found;
  }

  const allocationColumns = {
    transferId: etfAllocations.transferId,
    etfId: etfAllocations.etfId,
    amountCents: etfAllocations.amountCents,
    units: etfAllocations.units,
    percent: etfAllocations.percent,
  };

  return (
    new Hono<AppEnv>()
      .get("/etf/transactions", reader, async (c) =>
        c.json<SavingsTransaction[]>(
          await savingsTransactions(
            db,
            "etf",
            visibleTo(transfers, c.var.user),
          ),
        ),
      )
      .get("/etf/funds", reader, async (c) =>
        c.json<Etf[]>(await listFunds(c.var.user.workspaceId)),
      )
      .post("/etf/funds", admin, validate("json", fundSchema), async (c) => {
        const body = c.req.valid("json");
        const { workspaceId } = c.var.user;
        await assertFreeIsin(workspaceId, body.isin);
        const [created] = await db
          .insert(etfs)
          .values({ ...body, workspaceId })
          .returning({ id: etfs.id });
        return c.json<Etf>(await findFund(workspaceId, created!.id), 201);
      })
      .put("/etf/funds/:id", admin, validate("json", fundSchema), async (c) => {
        const body = c.req.valid("json");
        const { workspaceId } = c.var.user;
        const found = await findFund(workspaceId, c.req.param("id"));
        await assertFreeIsin(workspaceId, body.isin, found.id);
        // Another fund or listing: the stored price is not its price.
        const relisted =
          body.isin !== found.isin || body.symbol !== found.symbol;
        await db
          .update(etfs)
          .set({
            ...body,
            ...(relisted && {
              price: null,
              priceCurrency: null,
              priceFetchedAt: null,
            }),
          })
          .where(eq(etfs.id, found.id));
        return c.json<Etf>(await findFund(workspaceId, found.id));
      })
      .delete("/etf/funds/:id", admin, async (c) => {
        const found = await findFund(c.var.user.workspaceId, c.req.param("id"));
        if (found.inUse) throw new ApiError(400, "errors.etfInUse");
        await db.delete(etfs).where(eq(etfs.id, found.id));
        return c.body(null, 204);
      })
      // Current prices, fetched for the funds whose stored ones are stale.
      .post("/etf/prices", reader, async (c) => {
        const { workspaceId } = c.var.user;
        const at = now();
        const funds = await listFunds(workspaceId);
        await Promise.all(funds.map((fund) => refreshPrice(fund, at)));
        return c.json<Etf[]>(await listFunds(workspaceId));
      })
      // The splits of the transfers the user can see.
      .get("/etf/allocations", reader, async (c) =>
        c.json<EtfAllocation[]>(
          await db
            .select(allocationColumns)
            .from(etfAllocations)
            .innerJoin(transfers, eq(transfers.id, etfAllocations.transferId))
            .where(visibleTo(transfers, c.var.user)),
        ),
      )
      /**
       * Replaces a transfer's split: 400 `errors.etf` for a fund that is not
       * the workspace's or named twice, `errors.etfSplitExceeds` when the parts
       * add up to more than the transfer.
       */
      .put(
        "/etf/transactions/:transferId/allocations",
        editor,
        validate("json", splitSchema),
        async (c) => {
          const user = c.var.user;
          const transfer = await findEtfTransfer(
            user,
            c.req.param("transferId"),
          );
          const { parts } = c.req.valid("json");
          const ids = parts.map((p) => p.etfId);
          const known =
            ids.length === 0
              ? []
              : await db
                  .select({ id: etfs.id })
                  .from(etfs)
                  .where(
                    and(
                      eq(etfs.workspaceId, user.workspaceId),
                      inArray(etfs.id, ids),
                    ),
                  );
          if (new Set(ids).size !== ids.length || known.length !== ids.length) {
            throw new ApiError(400, "errors.etf");
          }
          const total = parts.reduce((sum, p) => sum + p.amountCents, 0);
          if (total > transfer.amountCents) {
            throw new ApiError(400, "errors.etfSplitExceeds");
          }
          await db.transaction(async (tx) => {
            await tx
              .delete(etfAllocations)
              .where(eq(etfAllocations.transferId, transfer.id));
            if (parts.length > 0) {
              await tx
                .insert(etfAllocations)
                .values(parts.map((p) => ({ ...p, transferId: transfer.id })));
            }
          });
          return c.json<EtfAllocation[]>(
            await db
              .select(allocationColumns)
              .from(etfAllocations)
              .where(eq(etfAllocations.transferId, transfer.id)),
          );
        },
      )
  );
}
