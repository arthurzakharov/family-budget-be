import { Hono } from "hono";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { accountPurpose, accounts, transactions } from "@/db/schema";
import { ApiError, ValidationError } from "@/errors";
import { decodeText } from "@/lib/csv";
import {
  findLikeEntries,
  findLikeTransfers,
  findPendingEntries,
  findPendingTransfers,
} from "@/lib/lookalikes";
import { fillUncategorized, placeIdFor } from "@/lib/places";
import {
  adoptMandates,
  followAmounts,
  planMatcher,
} from "@/lib/planned-payments";
import * as Schemas from "@/lib/schemas";
import { listWorkspaceUsers, type CurrentUser } from "@/lib/sessions";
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
  ImportMatch,
  ImportNeed,
  ImportPreview,
  ImportResult,
  ImportRow,
  MoneySource,
  ValidationIssue,
} from "@/types/responses";

/** Statements are small; this keeps a wrong file from filling the memory. */
export const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;

const file = z
  .instanceof(File, { error: "errors.importFile" })
  .refine((f) => f.size > 0 && f.size <= MAX_STATEMENT_BYTES, {
    error: "errors.importFile",
  });

const purpose = z.enum(accountPurpose.enumValues, {
  error: "errors.accountPurpose",
});

/** What the user decided about one row (see `ImportDecision`). */
const decisionSchema = z.object({
  userId: z.uuid({ error: "errors.user" }).optional(),
  groupId: z.uuid({ error: "errors.group" }).optional(),
  otherAccountId: z.uuid({ error: "errors.account" }).nullable().optional(),
  otherPurpose: purpose.optional(),
  ownPurpose: purpose.optional(),
  keep: z.boolean({ error: "errors.importKeep" }).optional(),
});

type Decision = z.output<typeof decisionSchema>;

/** The decisions per row key, as JSON: `{"<key>": {"groupId": "…"}}`. */
const decisions = z
  .string({ error: "errors.importRows" })
  .optional()
  .transform((text, ctx): Map<string, Decision> => {
    if (text === undefined || text === "") return new Map();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const read = z
      .record(z.string(), decisionSchema, { error: "errors.importRows" })
      .safeParse(parsed);
    if (!read.success) {
      const [issue] = read.error.issues;
      ctx.addIssue({
        code: "custom",
        message: issue!.message,
        path: issue!.path.map(String),
      });
      return new Map();
    }
    return new Map(Object.entries(read.data));
  });

/** A statement, the account it is of (picked first) and what was decided about its rows. */
const importSchema = z.object({
  file,
  accountId: Schemas.accountId,
  rows: decisions,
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
 * A statement row as it would be imported with the decisions made. `other`
 * is the account at the other end of a transfer: the one the statement
 * names (`told`) or the one picked; `null` for income or an expense;
 * `undefined` for a top-up whose account nobody picked yet. A purpose is
 * `undefined` while it still needs picking.
 */
type PlannedRow = StatementRow & {
  told: ImportAccount | null;
  other: ImportAccount | null | undefined;
  otherPurpose: AccountPurpose | undefined;
  ownPurpose: AccountPurpose | undefined;
  decision: Decision;
};

/** The purposes of an account a statement row may be of: its own crypto only Revolut X rows reach. */
const ownPurposesOf = (account: ImportAccount): AccountPurpose[] =>
  account.purposes.filter((p) => p !== "crypto");

/** Where a row's issues go: `form.rows.<key>.<field>`. */
const pathOf = (row: StatementRow, field: string) =>
  `form.rows.${row.key}.${field}`;

/** What a row still needs decided (see `ImportRow.needs`). */
function needsOf(row: PlannedRow): ImportNeed[] {
  const needs: ImportNeed[] = [];
  if (row.other === undefined) needs.push("otherAccount");
  if (row.other && row.otherPurpose === undefined) needs.push("otherPurpose");
  if (row.ownPurpose === undefined) needs.push("ownPurpose");
  return needs;
}

/** The field a need is decided in, and the error a row imported without it gets. */
const NEED_FIELDS: Record<ImportNeed, [string, string]> = {
  otherAccount: ["otherAccountId", "errors.importAccount"],
  otherPurpose: ["otherPurpose", "errors.importPurpose"],
  ownPurpose: ["ownPurpose", "errors.importPurpose"],
};

/**
 * The day the account's balance moved, on its side: an expense (or money
 * sent) leaves it, income (or money received) reaches it.
 */
const balanceDateOf = (row: StatementRow) =>
  row.kind === "expense"
    ? { fromBalanceDate: row.balanceDate }
    : { toBalanceDate: row.balanceDate };

/**
 * The sides of a row to import, with the days their balances moved. The
 * import's account is the row's side: money out leaves it, money in reaches
 * it. Its balance moved when the statement says; the other account's on the
 * row's day (its statement may say otherwise later), unless it is the
 * account itself (its crypto).
 */
function sidesOf(row: PlannedRow, account: ImportAccount) {
  const own = {
    id: account.id,
    purpose: row.ownPurpose!,
    balanceDate: row.balanceDate,
  };
  if (row.other === null) {
    return row.kind === "expense"
      ? {
          fromAccountId: own.id,
          fromPurpose: own.purpose,
          fromBalanceDate: own.balanceDate,
        }
      : {
          toAccountId: own.id,
          toPurpose: own.purpose,
          toBalanceDate: own.balanceDate,
        };
  }
  const other = row.other!;
  const far = {
    id: other.id,
    purpose: row.otherPurpose!,
    balanceDate: other.id === account.id ? row.balanceDate : row.date,
  };
  const [from, to] = row.kind === "expense" ? [own, far] : [far, own];
  return {
    fromAccountId: from.id,
    fromPurpose: from.purpose,
    fromBalanceDate: from.balanceDate,
    toAccountId: to.id,
    toPurpose: to.purpose,
    toBalanceDate: to.balanceDate,
  };
}

/**
 * Bank statements turned into transactions of the account they are of
 * (picked first). A preview reads a statement and lists its new rows with
 * what each still needs decided; an import adds them with the decisions per
 * row (`rows`, see `ImportDecision`): its user and group (the group may be
 * left out when the user has one), and its other side. A row to or from the
 * IBAN (or debit IBAN) of another of the workspace's accounts is a transfer
 * with it, and a Revolut X row one with the account's own crypto: no
 * choice. A top-up (money between the household's accounts, the statement
 * does not say which) needs its other account picked, or `null` to make it
 * income or an expense after all; any other row is income or an expense at
 * its place, unless another account is picked for it. An account with
 * several purposes on a side needs one picked per row. Rows imported before
 * (into any account) are left out, so importing a statement twice (or two
 * that overlap) adds every row once. Rows that look like a record already
 * there (added by hand, or from the other account's statement) are left out
 * unless kept, and fill in what they know into it. Income and expenses take
 * the category their place suggests for their kind, or none, waiting for
 * the admin to give the place one. Both are for non-viewers; rows only go
 * into the user's groups.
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

  /**
   * The workspace's account the statement is of, or 400 `errors.account`;
   * `errors.accountPurpose` when it holds nothing but crypto.
   */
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
    if (ownPurposesOf(found).length === 0) {
      throw new ApiError(400, "errors.accountPurpose");
    }
    return found;
  }

  /**
   * The statement's rows as they would go into `account` with the decisions
   * made (see `PlannedRow`). An account the statement names must be in the
   * account's currency (else 400 `errors.importCurrency`); Revolut X rows
   * need the account to be used for crypto (else 400 `errors.importCrypto`).
   * A decision that cannot be (an unknown account or purpose, an account in
   * another currency, a transfer to its own side) answers 400 with an issue
   * at its row.
   */
  async function route(
    user: CurrentUser,
    statement: Statement,
    account: ImportAccount,
    decided: Map<string, Decision>,
  ): Promise<PlannedRow[]> {
    if (
      !account.purposes.includes("crypto") &&
      statement.rows.some((r) => r.crypto)
    ) {
      throw new ApiError(400, "errors.importCrypto");
    }
    const all = await db
      .select(accountColumns)
      .from(accounts)
      .where(eq(accounts.workspaceId, user.workspaceId));
    const byId = new Map(all.map((a) => [a.id, a]));
    const byIban = new Map<string, ImportAccount>();
    for (const a of all) {
      if (a.debitIban) byIban.set(a.debitIban, a);
    }
    // An account's own IBAN wins over another's debit IBAN.
    for (const a of all) {
      if (a.iban) byIban.set(a.iban, a);
    }
    const ownPurposes = ownPurposesOf(account);
    const issues: ValidationIssue[] = [];
    /** The picked purpose, if one of `allowed`; one alone needs no pick. */
    const pick = (
      row: StatementRow,
      field: string,
      value: AccountPurpose | undefined,
      allowed: AccountPurpose[],
    ): AccountPurpose | undefined => {
      if (allowed.length === 1) return allowed[0];
      if (value !== undefined && !allowed.includes(value)) {
        issues.push({
          path: pathOf(row, field),
          message: "errors.accountPurpose",
        });
      }
      return value;
    };

    const rows = statement.rows.map((row): PlannedRow => {
      const decision = decided.get(row.key) ?? {};
      const named = row.counterpartIban
        ? byIban.get(row.counterpartIban)
        : undefined;
      const told: ImportAccount | null = row.crypto
        ? { ...account, purposes: ["crypto"] }
        : named && named.id !== account.id
          ? named
          : null;
      if (told && told.currency !== account.currency) {
        throw new ApiError(400, "errors.importCurrency");
      }
      let other: ImportAccount | null | undefined;
      if (told) {
        other = told;
      } else if (decision.otherAccountId === null) {
        other = null;
      } else if (decision.otherAccountId !== undefined) {
        other = byId.get(decision.otherAccountId);
        const error = !other
          ? "errors.account"
          : other.currency !== account.currency
            ? "errors.importCurrency"
            : null;
        if (error) {
          issues.push({ path: pathOf(row, "otherAccountId"), message: error });
          other = undefined;
        }
      } else {
        other = row.transfer ? undefined : null;
      }
      const ownPurpose = pick(
        row,
        "ownPurpose",
        decision.ownPurpose,
        ownPurposes,
      );
      const otherPurpose = other
        ? pick(row, "otherPurpose", decision.otherPurpose, other.purposes)
        : undefined;
      if (
        other?.id === account.id &&
        ownPurpose !== undefined &&
        otherPurpose === ownPurpose
      ) {
        issues.push({
          path: pathOf(row, "otherAccountId"),
          message: "errors.sameTransferSide",
        });
      }
      return { ...row, told, other, otherPurpose, ownPurpose, decision };
    });
    if (issues.length > 0) throw new ValidationError(issues);
    return rows;
  }

  /** Keys of the rows imported before, into any account of the workspace. */
  async function importedBefore(
    user: CurrentUser,
    rows: StatementRow[],
  ): Promise<Set<string | null>> {
    const keys = rows.map((r) => r.key);
    if (keys.length === 0) return new Set();
    const found = await db
      .select({ key: transactions.importKey })
      .from(transactions)
      .where(
        and(
          eq(transactions.workspaceId, user.workspaceId),
          inArray(transactions.importKey, keys),
        ),
      );
    return new Set(found.map((r) => r.key));
  }

  /**
   * The rows not imported before, how many were, and the records each new
   * one looks like (see `ImportRow.matches`).
   */
  async function plan(
    user: CurrentUser,
    rows: PlannedRow[],
    account: ImportAccount,
  ) {
    const before = await importedBefore(user, rows);
    const fresh = rows.filter((r) => !before.has(r.key));
    const entryRows = fresh.filter((r) => r.other === null);
    const transferRows = fresh.filter((r) => r.other !== null);
    const transferLooks = transferRows.map((r) => {
      const far = r.other?.id ?? null;
      return {
        date: r.date,
        amountCents: r.amountCents,
        currency: r.currency,
        fromAccountId: r.kind === "expense" ? account.id : far,
        toAccountId: r.kind === "expense" ? far : account.id,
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
    const matches = new Map<string, ImportMatch[]>([
      ...entryRows.map(
        (r, i) => [r.key, both(entryMatches[i]!, entryPending[i]!)] as const,
      ),
      ...transferRows.map(
        (r, i) =>
          [r.key, both(transferMatches[i]!, transferPending[i]!)] as const,
      ),
    ]);
    return { fresh, duplicates: rows.length - fresh.length, matches };
  }

  const currenciesOf = (statement: Statement): CurrencyCode[] => [
    ...new Set(statement.rows.map((r) => r.currency)),
  ];

  const editor = requireUser(db, { edit: true });

  return new Hono<AppEnv>()
    .post(
      "/imports/preview",
      editor,
      validate("form", importSchema),
      async (c) => {
        const { file: f, accountId, rows: decided } = c.req.valid("form");
        const user = c.var.user;
        const statement = await read(f);
        const account = await findAccount(user, accountId);
        const routed = await route(user, statement, account, decided);
        const { fresh, duplicates, matches } = await plan(
          user,
          routed,
          account,
        );
        const dates = statement.rows.map((r) => r.date).toSorted();
        return c.json<ImportPreview>({
          format: statement.format,
          columns: statement.columns,
          skipped: statement.skipped,
          duplicates,
          ownPurposes: ownPurposesOf(account),
          rows: fresh
            .map((r): ImportRow => ({
              key: r.key,
              date: r.date,
              kind: r.kind,
              amountCents: r.amountCents,
              currency: r.currency,
              place: r.place,
              details: r.details,
              pending: r.pending,
              toldAccountId: r.told?.id ?? null,
              topUp: r.transfer && !r.told,
              otherAccountId: r.other?.id ?? null,
              otherPurposes: r.other?.purposes ?? [],
              needs: needsOf(r),
              matches: matches.get(r.key)!,
            }))
            .toSorted((a, b) => a.date.localeCompare(b.date)),
          currencies: currenciesOf(statement),
          from: dates[0] ?? null,
          till: dates.at(-1) ?? null,
        });
      },
    )
    .post("/imports", editor, validate("form", importSchema), async (c) => {
      const { file: f, accountId, rows: decided } = c.req.valid("form");
      const user = c.var.user;
      const statement = await read(f);
      if (!statement.format) throw new ApiError(400, "errors.importFormat");
      const account = await findAccount(user, accountId);
      if (statement.rows.some((r) => r.currency !== account.currency)) {
        throw new ApiError(400, "errors.importCurrency");
      }
      const routed = await route(user, statement, account, decided);
      const { fresh, matches } = await plan(user, routed, account);
      // Rows like a record already there are left out, unless kept.
      const dropped = fresh.filter(
        (r) => matches.get(r.key)!.length > 0 && !r.decision.keep,
      );
      const rows = fresh.filter((r) => !dropped.includes(r));

      // Every row to import needs what it lacks, a user and a group.
      const issues: ValidationIssue[] = [];
      const users =
        user.role === "admin"
          ? await listWorkspaceUsers(db, user.workspaceId)
          : [];
      const owned = rows.flatMap((r) => {
        for (const need of needsOf(r)) {
          const [field, message] = NEED_FIELDS[need];
          issues.push({ path: pathOf(r, field), message });
        }
        // Admins never add records under their own name.
        const owner =
          user.role === "admin"
            ? users.find(
                (u) => u.id === r.decision.userId && u.role !== "admin",
              )
            : user;
        if (!owner) {
          issues.push({ path: pathOf(r, "userId"), message: "errors.user" });
          return [];
        }
        const groupId =
          r.decision.groupId ??
          (owner.groupIds.length === 1 ? owner.groupIds[0] : undefined);
        if (groupId === undefined) {
          issues.push({
            path: pathOf(r, "groupId"),
            message: "errors.importGroup",
          });
          return [];
        }
        if (!owner.groupIds.includes(groupId)) {
          issues.push({ path: pathOf(r, "groupId"), message: "errors.group" });
          return [];
        }
        return [{ row: r, userId: owner.id, groupId }];
      });
      if (issues.length > 0) throw new ValidationError(issues);

      // One place per name; new names make new places.
      const placeIds = new Map<string, string | null>();
      for (const { place } of rows.filter((r) => r.other === null)) {
        const name = place.toLowerCase();
        if (!placeIds.has(name)) {
          placeIds.set(name, await placeIdFor(db, user.workspaceId, place));
        }
      }

      // Rows imported before learn their mandate (kept since migration 0036),
      // and planned payments made from them take it up.
      for (const r of statement.rows) {
        if (r.mandate === null) continue;
        await db
          .update(transactions)
          .set({ mandateReference: r.mandate })
          .where(
            and(
              eq(transactions.workspaceId, user.workspaceId),
              eq(transactions.importKey, r.key),
              isNull(transactions.mandateReference),
            ),
          );
      }
      await adoptMandates(db, user.workspaceId);

      // Rows that are a planned payment's occurrence (see `PlannedPayment`) link to it.
      const planOf = await planMatcher(db, user.workspaceId);
      const { added, completed } = await db.transaction(async (tx) => {
        // A left-out row is a record already there, and fills in what it
        // knows. One that completes a pending record gives it its day,
        // times, fingerprint (so the row counts as imported) and the day the
        // account's balance moved; a transfer the other account's statement
        // (or a hand) added learns that day too.
        const completed = new Set<string>();
        const filled = new Set<string>();
        for (const r of dropped) {
          const found = matches.get(r.key)!;
          const match =
            found.find((m) => m.pending && !filled.has(m.id)) ??
            (r.other === null
              ? undefined
              : found.find((m) => !filled.has(m.id)));
          if (!match) continue;
          filled.add(match.id);
          if (match.pending) completed.add(match.id);
          await tx
            .update(transactions)
            .set({
              ...(match.pending && {
                date: r.date,
                importKey: r.key,
                pending: r.pending,
                ...rowMoments(r),
              }),
              ...balanceDateOf(r),
              ...(r.mandate !== null && { mandateReference: r.mandate }),
            })
            .where(eq(transactions.id, match.id));
        }
        const added =
          owned.length === 0
            ? []
            : await tx
                .insert(transactions)
                .values(
                  owned.map(({ row: r, userId, groupId }) => {
                    const sides = sidesOf(r, account);
                    const placeId =
                      r.other === null
                        ? placeIds.get(r.place.toLowerCase())!
                        : null;
                    const money = {
                      placeId,
                      amountCents: r.amountCents,
                      currency: account.currency,
                    };
                    return {
                      workspaceId: user.workspaceId,
                      userId,
                      groupId,
                      date: r.date,
                      ...sides,
                      ...money,
                      categoryId: null,
                      plannedPaymentId: planOf({
                        fromAccountId: sides.fromAccountId ?? null,
                        fromPurpose: sides.fromPurpose ?? null,
                        toAccountId: sides.toAccountId ?? null,
                        toPurpose: sides.toPurpose ?? null,
                        ...money,
                        date: r.date,
                        mandateReference: r.mandate,
                      }),
                      importKey: r.key,
                      mandateReference: r.mandate,
                      pending: r.pending,
                      ...rowMoments(r),
                    };
                  }),
                )
                .onConflictDoNothing()
                .returning({
                  id: transactions.id,
                  kind: transactions.kind,
                  plannedPaymentId: transactions.plannedPaymentId,
                });
        return { added, completed };
      });

      // Plans newly linked to a mandate take it up; a contract's new price is followed.
      const linked = [
        ...new Set(
          added.flatMap((t) =>
            t.plannedPaymentId === null ? [] : [t.plannedPaymentId],
          ),
        ),
      ];
      if (linked.length > 0) {
        await adoptMandates(db, user.workspaceId);
        await followAmounts(db, user.workspaceId, linked);
      }

      // The new income and expenses take their places' categories.
      const ids = added.filter((t) => t.kind !== "transfer").map((t) => t.id);
      await fillUncategorized(
        db,
        [...placeIds.values()].filter((id) => id !== null),
      );
      const uncategorized =
        ids.length === 0
          ? []
          : await db
              .select({ id: transactions.id })
              .from(transactions)
              .where(
                and(
                  inArray(transactions.id, ids),
                  isNull(transactions.categoryId),
                ),
              );

      return c.json<ImportResult>(
        {
          format: statement.format,
          added: ids.length,
          transfers: added.length - ids.length,
          updated: completed.size,
          duplicates: statement.rows.length - added.length - completed.size,
          skipped: statement.skipped,
          uncategorized: uncategorized.length,
          planned: added.filter((t) => t.plannedPaymentId !== null).length,
        },
        201,
      );
    });
}
