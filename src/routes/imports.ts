import { Hono } from "hono";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import {
  accountPurpose,
  accounts,
  expenseEntries,
  transfers,
} from "@/db/schema";
import { ApiError } from "@/errors";
import { assertUsableGroup, chosenUserId } from "@/lib/access";
import { decodeText } from "@/lib/csv";
import {
  findLikeEntries,
  findLikeTransfers,
  findPendingEntries,
  findPendingTransfers,
} from "@/lib/lookalikes";
import { fillUncategorized, placeIdFor } from "@/lib/places";
import * as Schemas from "@/lib/schemas";
import type { CurrentUser } from "@/lib/sessions";
import {
  readStatement,
  rowMoments,
  type Statement,
  type StatementRow,
} from "@/lib/statements";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import type { AppEnv } from "@/types/app-env";
import type {
  AccountPurpose,
  CurrencyCode,
  ImportChoice,
  ImportMatch,
  ImportPreview,
  ImportResult,
  ImportSuspect,
  MoneySource,
} from "@/types/responses";

/** Statements are small; this keeps a wrong file from filling the memory. */
export const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;

const file = z
  .instanceof(File, { error: "errors.importFile" })
  .refine((f) => f.size > 0 && f.size <= MAX_STATEMENT_BYTES, {
    error: "errors.importFile",
  });

/** The other account of the format's transfer rows (e.g. where top-ups come from). */
const transferAccountId = z
  .uuid({ error: "errors.importTransferAccount" })
  .optional();

const previewSchema = z.object({
  file,
  /** The account it would go into, to find rows that are there already. */
  accountId: Schemas.accountId.optional(),
  /** With `accountId`, also finds transfers that are there already. */
  transferAccountId,
});

/** Row keys and their purposes, as JSON: `{"<key>": "etf"}` (see `ImportPreview.choices`). */
const purposes = z
  .string({ error: "errors.importPurpose" })
  .optional()
  .transform((text, ctx): Map<string, AccountPurpose> => {
    if (text === undefined || text === "") return new Map();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const read = z
      .record(z.string(), z.enum(accountPurpose.enumValues))
      .safeParse(parsed);
    if (!read.success) {
      ctx.addIssue({ code: "custom", message: "errors.importPurpose" });
      return new Map();
    }
    return new Map(Object.entries(read.data));
  });

const importSchema = z.object({
  file,
  accountId: Schemas.accountId,
  /** Needed when there are transfer rows no IBAN tells the account of (top-ups). */
  transferAccountId,
  /** The purpose of each choice's account (see `ImportPreview.choices`). */
  purposes,
  groupId: Schemas.groupId,
  userId: Schemas.recordUserId,
  /** Keys of suspects (see `ImportPreview.suspects`) that are separate payments, to import anyway. */
  keep: z
    .union([z.string(), z.array(z.string())], { error: "errors.importKeep" })
    .optional()
    .transform((keys) => new Set(keys === undefined ? [] : [keys].flat())),
});

type ImportAccount = {
  id: string;
  kind: MoneySource;
  currency: CurrencyCode;
  iban: string | null;
  debitIban: string | null;
  purposes: AccountPurpose[];
};

/**
 * A statement row as it would be imported. A transfer row has the account at
 * its other end; `other` is `null` only for a top-up whose account was not
 * given (then a preview counts it, but cannot compare it).
 */
type RoutedRow = StatementRow & { other: ImportAccount | null };

/**
 * A transfer's end: an account, the purpose there, the day its balance moved
 * (see `transfers.fromBalanceDate`) and whether it is the import's account.
 */
type End = {
  id: string;
  purpose: AccountPurpose;
  balanceDate: string | null;
  own: boolean;
};

/**
 * A transfer row's two ends: money in comes from the other account; money
 * out goes to it. The import's account takes its everyday money, and its
 * balance moved when the statement says; the other account takes its only
 * purpose, or `purpose` when it has several, and its balance moved on the
 * row's day (the statement does not say), unless it is the account itself
 * (its crypto).
 */
function endsOf(
  row: StatementRow,
  account: ImportAccount,
  other: ImportAccount,
  purpose?: AccountPurpose,
): [End, End] {
  const own: End = {
    id: account.id,
    purpose: "current",
    balanceDate: row.balanceDate,
    own: true,
  };
  const far: End = {
    id: other.id,
    purpose:
      purpose ?? (other.purposes.length === 1 ? other.purposes[0]! : "current"),
    balanceDate: other.id === account.id ? row.balanceDate : row.date,
    own: false,
  };
  return row.kind === "income" ? [far, own] : [own, far];
}

/** Whether a transfer row has to be told which of its other account's purposes it is of. */
const needsPurpose = (row: RoutedRow): boolean =>
  row.other !== null && row.other.purposes.length > 1;

/** The rows that need their purpose picked, as the preview lists them. */
const choicesOf = (rows: RoutedRow[]): ImportChoice[] =>
  rows
    .filter(needsPurpose)
    .map((r) => ({
      key: r.key,
      date: r.date,
      kind: r.kind,
      amountCents: r.amountCents,
      currency: r.currency,
      place: r.place,
      details: r.details,
      accountId: r.other!.id,
      purposes: r.other!.purposes,
    }))
    .toSorted((a, b) => a.date.localeCompare(b.date));

/** A top-up whose other account is not known yet: no IBAN tells it. */
const isOpenTopUp = (r: RoutedRow) =>
  r.transfer && !r.crypto && r.other === null;

/** Whether some transfer rows (top-ups) need their other account picked. */
const needsTopUps = (rows: RoutedRow[]) => rows.some(isOpenTopUp);

/** The rows with `topUps` as the other account of the transfers without one. */
const withTopUps = (rows: RoutedRow[], topUps: ImportAccount): RoutedRow[] =>
  rows.map((r) => (isOpenTopUp(r) ? { ...r, other: topUps } : r));

/**
 * Bank statements turned into entries. A preview reads a statement and says
 * what it holds; an import adds its rows as entries of one group, user and
 * account. Rows imported before are left out, so importing a statement twice
 * (or two that overlap) adds every row once. Rows that look like a record
 * already there (one added by hand, say) are suspects: the preview lists
 * them, and the import leaves them out unless the user keeps them. Each row's description becomes
 * its place, and the entry takes the category the place suggests for its
 * kind, or none, waiting for the admin to give the place one. Rows that move
 * money between the household's own accounts become transfers instead: rows
 * to or from the IBAN of another of the workspace's accounts, with it; the
 * format's transfer rows (top-ups), with `transferAccountId`. A transfer
 * row to an account with several purposes (the deposit and ETFs, say) is of
 * the one the user picks for it (`purposes`).
 * Both are for non-viewers, within their groups.
 */
export function createImportRoutes(db: Db) {
  async function read(f: File): Promise<Statement> {
    return readStatement(decodeText(await f.arrayBuffer()));
  }

  const accountColumns = {
    id: accounts.id,
    kind: accounts.kind,
    currency: accounts.currency,
    iban: accounts.iban,
    debitIban: accounts.debitIban,
    purposes: accounts.purposes,
  };

  /** The workspace's account, or 400 `errors.account`. */
  async function findAccount(
    user: CurrentUser,
    id: string,
  ): Promise<ImportAccount> {
    const [found] = await db
      .select(accountColumns)
      .from(accounts)
      .where(
        and(eq(accounts.id, id), eq(accounts.workspaceId, user.workspaceId)),
      );
    if (!found) throw new ApiError(400, "errors.account");
    return found;
  }

  /**
   * The other account of a statement's transfers, or 400
   * `errors.importTransferAccount` when it is missing or the import's own
   * account, `errors.account` when it is not the workspace's and
   * `errors.importCurrency` when it is in another currency and
   * `errors.accountPurpose` when it holds no everyday money.
   */
  async function findTransferAccount(
    user: CurrentUser,
    account: ImportAccount,
    id: string | undefined,
  ): Promise<ImportAccount> {
    if (id === undefined || id === account.id) {
      throw new ApiError(400, "errors.importTransferAccount");
    }
    const other = await findAccount(user, id);
    if (other.currency !== account.currency) {
      throw new ApiError(400, "errors.importCurrency");
    }
    if (!other.purposes.includes("current")) {
      throw new ApiError(400, "errors.accountPurpose");
    }
    // Top-ups come from its everyday money.
    return { ...other, purposes: ["current"] };
  }

  /**
   * The statement's rows as they would go into `account` (`null`: not picked
   * yet). A row to or from the IBAN (or debit IBAN) of another of the workspace's accounts
   * becomes a transfer with it, which must be in the account's currency
   * (else 400 `errors.importCurrency`); the format's transfer rows (top-ups)
   * stay transfers, without their other account (see `withTopUps`). Crypto
   * rows (to or from Revolut X) are transfers with the account's own crypto,
   * which it must be used for (else 400 `errors.importCrypto`). The rest are
   * entries.
   */
  async function route(
    user: CurrentUser,
    statement: Statement,
    account: ImportAccount | null,
  ): Promise<RoutedRow[]> {
    const ibans = [
      ...new Set(statement.rows.map((r) => r.counterpartIban)),
    ].filter((iban) => iban !== null);
    const named =
      ibans.length === 0
        ? []
        : await db
            .select(accountColumns)
            .from(accounts)
            .where(
              and(
                eq(accounts.workspaceId, user.workspaceId),
                or(
                  inArray(accounts.iban, ibans),
                  inArray(accounts.debitIban, ibans),
                ),
              ),
            );
    const byIban = new Map<string | null, ImportAccount>();
    for (const a of named) {
      if (a.debitIban) byIban.set(a.debitIban, a);
    }
    // An account's own IBAN wins over another's debit IBAN.
    for (const a of named) {
      if (a.iban) byIban.set(a.iban, a);
    }
    if (
      account &&
      !account.purposes.includes("crypto") &&
      statement.rows.some((r) => r.crypto)
    ) {
      throw new ApiError(400, "errors.importCrypto");
    }
    return statement.rows.map((row) => {
      if (row.crypto) {
        const own = account && { ...account, purposes: ["crypto" as const] };
        return { ...row, transfer: true, other: own };
      }
      const other = byIban.get(row.counterpartIban);
      if (other && other.id !== account?.id) {
        if (account && other.currency !== account.currency) {
          throw new ApiError(400, "errors.importCurrency");
        }
        return { ...row, transfer: true, other };
      }
      return { ...row, other: null };
    });
  }

  /**
   * Keys of the rows imported before: entries into the account, transfers
   * into the workspace. Both are looked in, as a row may have become a
   * transfer since (its IBAN given to an account).
   */
  async function importedBefore(
    user: CurrentUser,
    accountId: string,
    rows: RoutedRow[],
  ): Promise<Set<string | null>> {
    const keys = rows.map((r) => r.key);
    if (keys.length === 0) return new Set();
    const [entries, moves] = await Promise.all([
      db
        .select({ key: expenseEntries.importKey })
        .from(expenseEntries)
        .where(
          and(
            eq(expenseEntries.accountId, accountId),
            inArray(expenseEntries.importKey, keys),
          ),
        ),
      db
        .select({ key: transfers.importKey })
        .from(transfers)
        .where(
          and(
            eq(transfers.workspaceId, user.workspaceId),
            inArray(transfers.importKey, keys),
          ),
        ),
    ]);
    return new Set([...entries, ...moves].map((r) => r.key));
  }

  /**
   * What importing the rows into `account` would do: the rows not imported
   * before, how many were, and which of the new ones look like a record
   * already there. Transfer rows without their other account are not compared.
   */
  async function plan(
    user: CurrentUser,
    rows: RoutedRow[],
    account: ImportAccount,
  ) {
    const before = await importedBefore(user, account.id, rows);
    const fresh = rows.filter((r) => !before.has(r.key));
    const entryRows = fresh.filter((r) => !r.transfer);
    const transferRows = fresh.filter((r) => r.other !== null);
    const transferLooks = transferRows.map((r) => {
      const [from, to] = endsOf(r, account, r.other!);
      return {
        date: r.date,
        amountCents: r.amountCents,
        currency: r.currency,
        fromAccountId: from.id,
        toAccountId: to.id,
      };
    });
    const [entryMatches, entryPending, transferMatches, transferPending] =
      await Promise.all([
        findLikeEntries(db, user, entryRows),
        findPendingEntries(db, user, account.id, entryRows),
        findLikeTransfers(db, user, transferLooks),
        findPendingTransfers(db, user, account.id, transferLooks),
      ]);
    // A record both alike and pending is listed once.
    const both = (alike: ImportMatch[], pending: ImportMatch[]) => [
      ...alike,
      ...pending.filter((p) => !alike.some((a) => a.id === p.id)),
    ];
    const suspects: ImportSuspect[] = [
      ...entryRows.map(
        (r, i) => [r, both(entryMatches[i]!, entryPending[i]!)] as const,
      ),
      ...transferRows.map(
        (r, i) => [r, both(transferMatches[i]!, transferPending[i]!)] as const,
      ),
    ]
      .filter(([, matches]) => matches.length > 0)
      .map(([r, matches]) => ({
        key: r.key,
        date: r.date,
        kind: r.kind,
        amountCents: r.amountCents,
        currency: r.currency,
        place: r.place,
        transfer: r.transfer,
        matches,
      }))
      .toSorted((a, b) => a.date.localeCompare(b.date));
    return {
      fresh,
      duplicates: rows.length - fresh.length,
      suspects,
    };
  }

  const currenciesOf = (statement: Statement): CurrencyCode[] => [
    ...new Set(statement.rows.map((r) => r.currency)),
  ];

  const editor = requireUser(db, { edit: true });

  return new Hono<AppEnv>()
    .post(
      "/expenses/imports/preview",
      editor,
      validate("form", previewSchema),
      async (c) => {
        const { file: f, accountId, transferAccountId } = c.req.valid("form");
        const user = c.var.user;
        const statement = await read(f);
        const dates = statement.rows.map((r) => r.date).toSorted();
        const account = accountId ? await findAccount(user, accountId) : null;
        const routed = await route(user, statement, account);
        let rows = routed;
        let found = {
          fresh: routed,
          duplicates: 0,
          suspects: [] as ImportSuspect[],
        };
        if (account) {
          if (transferAccountId && needsTopUps(rows)) {
            rows = withTopUps(
              rows,
              await findTransferAccount(user, account, transferAccountId),
            );
          }
          found = await plan(user, rows, account);
        }
        return c.json<ImportPreview>({
          format: statement.format,
          columns: statement.columns,
          rows: rows.length,
          transfers: rows.filter((r) => r.transfer).length,
          pending: rows.filter((r) => r.pending).length,
          topUps: needsTopUps(routed),
          choices: choicesOf(found.fresh),
          skipped: statement.skipped,
          duplicates: found.duplicates,
          suspects: found.suspects,
          currencies: currenciesOf(statement),
          from: dates[0] ?? null,
          till: dates.at(-1) ?? null,
        });
      },
    )
    .post(
      "/expenses/imports",
      editor,
      validate("form", importSchema),
      async (c) => {
        const {
          file: f,
          accountId,
          transferAccountId,
          purposes: picked,
          groupId,
          userId,
          keep,
        } = c.req.valid("form");
        const user = c.var.user;
        const statement = await read(f);
        if (!statement.format) throw new ApiError(400, "errors.importFormat");
        const account = await findAccount(user, accountId);
        // Statements are of everyday money.
        if (!account.purposes.includes("current")) {
          throw new ApiError(400, "errors.accountPurpose");
        }
        if (statement.rows.some((r) => r.currency !== account.currency)) {
          throw new ApiError(400, "errors.importCurrency");
        }
        // Top-ups need the other account: another one of the workspace, in the same currency.
        let routed = await route(user, statement, account);
        if (needsTopUps(routed)) {
          routed = withTopUps(
            routed,
            await findTransferAccount(user, account, transferAccountId),
          );
        }
        await assertUsableGroup(db, user, groupId);
        const owner =
          (await chosenUserId(db, user, userId, groupId)) ?? user.id;

        // New rows, without the suspects the user did not keep.
        const { fresh, suspects } = await plan(user, routed, account);
        const dropped = new Set(
          suspects.filter((s) => !keep.has(s.key)).map((s) => s.key),
        );
        const rows = fresh.filter((r) => !dropped.has(r.key));

        // A left-out row is a record already there, and fills in what it
        // knows. One that completes a pending record gives it its day, times,
        // fingerprint (so the row counts as imported) and the day the
        // balance moved. A transfer the other account's statement (or a hand)
        // added learns the day this account's balance moved, and this side's
        // account when it did not say (outside the books).
        const completed = new Set<string>();
        const told = new Set<string>();
        for (const s of suspects.filter((s) => dropped.has(s.key))) {
          const match =
            s.matches.find((m) => m.pending && !told.has(m.id)) ??
            (s.transfer ? s.matches.find((m) => !told.has(m.id)) : undefined);
          if (!match) continue;
          told.add(match.id);
          if (match.pending) completed.add(match.id);
          const r = fresh.find((row) => row.key === s.key)!;
          const filled = match.pending
            ? { date: r.date, importKey: r.key, pending: r.pending }
            : {};
          if (s.transfer) {
            const [from, to] = endsOf(r, account, r.other!, picked.get(r.key));
            await db
              .update(transfers)
              .set({
                ...filled,
                ...(from.own
                  ? { fromBalanceDate: from.balanceDate }
                  : { toBalanceDate: to.balanceDate }),
                ...(from.own && {
                  fromAccountId: sql`coalesce(${transfers.fromAccountId}, ${from.id}::uuid)`,
                  fromPurpose: sql`coalesce(${transfers.fromPurpose}, ${from.purpose}::account_purpose)`,
                }),
                ...(to.own && {
                  toAccountId: sql`coalesce(${transfers.toAccountId}, ${to.id}::uuid)`,
                  toPurpose: sql`coalesce(${transfers.toPurpose}, ${to.purpose}::account_purpose)`,
                }),
              })
              .where(eq(transfers.id, match.id));
          } else if (match.pending) {
            await db
              .update(expenseEntries)
              .set({ ...filled, ...rowMoments(r), balanceDate: r.balanceDate })
              .where(eq(expenseEntries.id, match.id));
          }
        }
        const entryRows = rows.filter((r) => !r.transfer);
        const transferRows = rows.filter((r) => r.transfer);
        // Each row to an account with several purposes says which one: one of them.
        for (const r of transferRows.filter(needsPurpose)) {
          const purpose = picked.get(r.key);
          if (purpose === undefined) {
            throw new ApiError(400, "errors.importPurpose");
          }
          if (!r.other!.purposes.includes(purpose)) {
            throw new ApiError(400, "errors.accountPurpose");
          }
        }

        const moved =
          transferRows.length === 0
            ? []
            : await db
                .insert(transfers)
                .values(
                  transferRows.map((r) => {
                    const [from, to] = endsOf(
                      r,
                      account,
                      r.other!,
                      picked.get(r.key),
                    );
                    return {
                      workspaceId: user.workspaceId,
                      userId: owner,
                      groupId,
                      date: r.date,
                      fromAccountId: from.id,
                      fromPurpose: from.purpose,
                      fromBalanceDate: from.balanceDate,
                      toAccountId: to.id,
                      toPurpose: to.purpose,
                      toBalanceDate: to.balanceDate,
                      amountCents: r.amountCents,
                      currency: account.currency,
                      importKey: r.key,
                      pending: r.pending,
                    };
                  }),
                )
                .onConflictDoNothing()
                .returning({ id: transfers.id });

        // One place per name; new names make new places.
        const placeIds = new Map<string, string | null>();
        for (const { place } of entryRows) {
          const name = place.toLowerCase();
          if (!placeIds.has(name)) {
            placeIds.set(name, await placeIdFor(db, user.workspaceId, place));
          }
        }

        const added =
          entryRows.length === 0
            ? []
            : await db
                .insert(expenseEntries)
                .values(
                  entryRows.map((r) => ({
                    workspaceId: user.workspaceId,
                    userId: owner,
                    groupId,
                    date: r.date,
                    kind: r.kind,
                    categoryId: null,
                    amountCents: r.amountCents,
                    currency: account.currency,
                    source: account.kind,
                    accountId: account.id,
                    placeId: placeIds.get(r.place.toLowerCase())!,
                    importKey: r.key,
                    pending: r.pending,
                    balanceDate: r.balanceDate,
                    ...rowMoments(r),
                  })),
                )
                .onConflictDoNothing()
                .returning({ id: expenseEntries.id });

        // The new entries take their places' categories.
        const ids = added.map((e) => e.id);
        const usedPlaces = [...placeIds.values()].filter((id) => id !== null);
        await fillUncategorized(db, usedPlaces);
        const uncategorized =
          ids.length === 0
            ? []
            : await db
                .select({ id: expenseEntries.id })
                .from(expenseEntries)
                .where(
                  and(
                    inArray(expenseEntries.id, ids),
                    isNull(expenseEntries.categoryId),
                  ),
                );

        return c.json<ImportResult>(
          {
            format: statement.format,
            added: ids.length,
            transfers: moved.length,
            updated: completed.size,
            duplicates:
              statement.rows.length -
              ids.length -
              moved.length -
              completed.size,
            skipped: statement.skipped,
            uncategorized: uncategorized.length,
          },
          201,
        );
      },
    );
}
