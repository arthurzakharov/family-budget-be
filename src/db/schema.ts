/**
 * Database tables. Property names are camelCase in code and snake_case in
 * Postgres (`casing: "snake_case"` in `drizzle.config.ts` and `src/db/client.ts`).
 * After changing this file, run `bun run db:generate` to create a migration.
 *
 * Every record belongs to a workspace (one household). Money amounts are
 * positive integers in cents of the record's `currency` (12.34 € = 1234),
 * never floats. Crypto
 * amounts and prices are `numeric`, since they need fractions of a coin and of
 * a cent.
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import type { CurrencyCode } from "@/types/responses";

const createdAt = () =>
  timestamp({ withTimezone: true }).notNull().defaultNow();
/** An ISO 4217 code, one of the currencies the admin can turn on. */
const currency = () => varchar({ length: 3 }).$type<CurrencyCode>().notNull();

const updatedAt = () =>
  timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

/** admin: the workspace's creator and only admin; contributor: adds and changes records; viewer: only looks. */
export const role = pgEnum("role", ["admin", "contributor", "viewer"]);

/**
 * buy / sell: coins traded for euros. receive / send: coins moved in from or
 * out to another wallet. reward: coins earned for free (learn & earn, staking).
 */
export const cryptoTransactionType = pgEnum("crypto_transaction_type", [
  "buy",
  "sell",
  "receive",
  "send",
  "reward",
]);

/** Whether a category's entries bring money in or take it out. */
export const categoryKind = pgEnum("category_kind", ["expense", "income"]);

/** Where an entry's money came from or went to, and the kind of an account. */
export const moneySource = pgEnum("money_source", ["bank", "cash"]);

/**
 * What an account's money is for: everyday money (its balance), the
 * interest-bearing deposit, ETF savings or crypto trading (money moved to the
 * account's exchange, e.g. Revolut X). Each transfer side is an account and
 * one of its purposes.
 */
export const accountPurpose = pgEnum("account_purpose", [
  "current",
  "deposit",
  "etf",
  "crypto",
]);

/** One household. Logging in finds the workspace by its (unique) email. */
export const workspaces = pgTable("workspaces", {
  id: uuid().primaryKey().defaultRandom(),
  email: varchar({ length: 254 }).notNull().unique(),
  passwordHash: text().notNull(),
  /** Coins the workspace trades; `null` until the admin picks, meaning the defaults. */
  enabledCoins: text().array(),
  /** Last fetched price of each coin in `coinPricesCurrency`, keyed by symbol; `null` until first fetched. */
  coinPrices: jsonb().$type<Record<string, number>>(),
  /** The currency of `coinPrices`: the default currency when they were fetched. */
  coinPricesCurrency: varchar({ length: 3 }).$type<CurrencyCode>(),
  /** When `coinPrices` were fetched. */
  coinPricesFetchedAt: timestamp({ withTimezone: true }),
  /** Currencies the admin turned on; none at first. */
  enabledCurrencies: text()
    .array()
    .$type<CurrencyCode[]>()
    .notNull()
    .default(sql`'{}'::text[]`),
  /**
   * The currency totals and crypto prices are in: one of `enabledCurrencies`,
   * `null` exactly while none is turned on.
   */
  defaultCurrency: varchar({ length: 3 }).$type<CurrencyCode>(),
  /** Last fetched exchange rates: units of each currency one bitcoin is worth, keyed by code. */
  exchangeRates: jsonb().$type<Record<string, number>>(),
  /** When `exchangeRates` were fetched. */
  exchangeRatesFetchedAt: timestamp({ withTimezone: true }),
  /** Category ids (built-in or custom) that cannot be picked for new entries. */
  hiddenCategories: text()
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  createdAt: createdAt(),
});

/** A person in a workspace; names are unique per workspace (case-insensitive). */
export const users = pgTable(
  "users",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: varchar({ length: 100 }).notNull(),
    role: role().notNull(),
    passwordHash: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [index("users_workspace_id_idx").on(table.workspaceId)],
);

/**
 * A user's avatar, shown instead of their initials; at most one per user.
 * Stored base64-encoded, as account icons are (see `lib/icons.ts`).
 */
export const userAvatars = pgTable("user_avatars", {
  userId: uuid()
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /** One of `ICON_TYPES`, e.g. `image/png`. */
  contentType: varchar({ length: 32 }).notNull(),
  data: text().notNull(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** Who money belongs to, e.g. "Family" or "Father"; names are unique per workspace. */
export const groups = pgTable(
  "groups",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: varchar({ length: 100 }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [index("groups_workspace_id_idx").on(table.workspaceId)],
);

/** Group membership. The admin never belongs to a group; everyone else to at least one. */
export const userGroups = pgTable(
  "user_groups",
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    groupId: uuid()
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.userId, table.groupId] })],
);

/** A login. `userId` is null until a user is picked in the second login step. */
export const sessions = pgTable(
  "sessions",
  {
    token: text().primaryKey(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid().references(() => users.id, { onDelete: "set null" }),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [index("sessions_expires_at_idx").on(table.expiresAt)],
);

/**
 * Columns every group record has: the workspace, the user it was added under
 * (records stay when that user is deleted) and the group the money belongs to.
 */
const recordColumns = () => ({
  id: uuid().primaryKey().defaultRandom(),
  workspaceId: uuid()
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  userId: uuid().references(() => users.id, { onDelete: "set null" }),
  groupId: uuid()
    .notNull()
    .references(() => groups.id, { onDelete: "restrict" }),
  /** Day the money moved, as `YYYY-MM-DD`. */
  date: date({ mode: "string" }).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** The deposit's yearly interest rate (percent) over a period; periods never overlap. */
export const depositRates = pgTable(
  "deposit_rates",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid().references(() => users.id, { onDelete: "set null" }),
    ratePercent: numeric({ precision: 7, scale: 4, mode: "number" }).notNull(),
    /** `null` means "from the beginning". */
    from: date({ mode: "string" }),
    /** `null` means "till now" (the rate is still current). */
    till: date({ mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      "deposit_rates_rate_percent_range",
      sql`${table.ratePercent} >= 0 and ${table.ratePercent} <= 100`,
    ),
    index("deposit_rates_workspace_id_idx").on(table.workspaceId),
  ],
);

/** Coins coming in or going out; `price` is what one coin was worth in euros that day. */
export const cryptoTransactions = pgTable(
  "crypto_transactions",
  {
    ...recordColumns(),
    coin: varchar({ length: 10 }).notNull(),
    type: cryptoTransactionType().notNull(),
    amount: numeric({ precision: 38, scale: 18, mode: "number" }).notNull(),
    price: numeric({ precision: 38, scale: 18, mode: "number" }).notNull(),
    /** What the exchange charged, in euros; 0 when there was none. */
    fee: numeric({ precision: 38, scale: 18, mode: "number" })
      .notNull()
      .default(0),
    /** The currency of `price` and `fee`: the default currency when the transaction was added. */
    currency: currency(),
    /**
     * The transfer that paid for a buy (money into an account's crypto) or
     * took in a sell's money (out of it); `null`: not linked. Several trades
     * may share one transfer.
     */
    transferId: uuid().references((): AnyPgColumn => transfers.id, {
      onDelete: "set null",
    }),
  },
  (table) => [
    check("crypto_transactions_amount_positive", sql`${table.amount} > 0`),
    check("crypto_transactions_price_positive", sql`${table.price} > 0`),
    check("crypto_transactions_fee_non_negative", sql`${table.fee} >= 0`),
    index("crypto_transactions_workspace_id_date_idx").on(
      table.workspaceId,
      table.date,
    ),
    index("crypto_transactions_transfer_id_idx").on(table.transferId),
  ],
);

/** A category the admin created, next to the built-in ones (which live in code). */
export const expenseCategories = pgTable(
  "expense_categories",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: categoryKind().notNull(),
    name: varchar({ length: 100 }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("expense_categories_workspace_id_idx").on(table.workspaceId),
  ],
);

/**
 * An account money moves through: a bank account, e.g. "Sparkasse", or cash,
 * e.g. "Cash EUR". Names are unique per workspace. Its kind and currency are
 * set when it is made and never change. A bank account may keep its IBAN
 * (unique per workspace), so statement rows to or from it become transfers.
 * Its balance starts from an opening balance on a day (see `openingDate`).
 */
export const accounts = pgTable(
  "accounts",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: moneySource().notNull(),
    name: varchar({ length: 100 }).notNull(),
    currency: currency(),
    /** In its electronic form (no spaces, upper case); `null` when not given. */
    iban: varchar({ length: 34 }),
    /**
     * Another IBAN statement rows reach the account through, when it differs
     * from `iban`: e.g. the one a broker collects savings plans from by direct
     * debit. Same form; `null` when not given.
     */
    debitIban: varchar({ length: 34 }),
    /**
     * What the account held at the end of `openingDate` (e.g. read from the
     * banking app), in cents of `currency`; may be negative. Its balance is
     * this plus the records dated after that day. 0 by default.
     */
    openingBalanceCents: integer().notNull().default(0),
    /** The day `openingBalanceCents` is of; `null`: before every record. */
    openingDate: date({ mode: "string" }),
    /**
     * What the account is used for, at least one; cash is only ever
     * `current`. Entries and the balance are of `current` money only.
     */
    purposes: accountPurpose()
      .array()
      .notNull()
      .default(sql`'{current}'::account_purpose[]`),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "accounts_purposes_not_empty",
      sql`cardinality(${table.purposes}) > 0`,
    ),
    index("accounts_workspace_id_idx").on(table.workspaceId),
    uniqueIndex("accounts_workspace_id_iban_idx").on(
      table.workspaceId,
      table.iban,
    ),
  ],
);

/**
 * An account's icon (e.g. the bank's logo), shown before its name; at most
 * one per account. Kept apart from `accounts` so listing them stays light.
 * The image is stored base64-encoded; see `lib/icons.ts` for what is taken.
 */
export const accountIcons = pgTable("account_icons", {
  accountId: uuid()
    .primaryKey()
    .references(() => accounts.id, { onDelete: "cascade" }),
  /** One of `ICON_TYPES`, e.g. `image/png`. */
  contentType: varchar({ length: 32 }).notNull(),
  data: text().notNull(),
  /** Changes with every upload, so the image's URL changes too (see `Account.iconVersion`). */
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/**
 * Where money was spent or came from, e.g. "Rewe" or an employer. Entries
 * name one by typing it; an unknown name becomes a new place. Names are
 * unique per workspace (case-insensitive). Each place may suggest a category
 * per kind, which the entry form picks for it (custom categories are uuids,
 * built-in ones are ids, so there is no foreign key, as in entries).
 */
export const places = pgTable(
  "places",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: varchar({ length: 100 }).notNull(),
    /** An expense category suggested for this place's expenses; `null` for none. */
    expenseCategoryId: varchar({ length: 64 }),
    /** An income category suggested for this place's income; `null` for none. */
    incomeCategoryId: varchar({ length: 64 }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("places_workspace_id_name_idx").on(
      table.workspaceId,
      sql`lower(${table.name})`,
    ),
  ],
);

/** The account of a record's bank or cash money; records keep their account from being deleted. */
const accountId = () =>
  uuid().references(() => accounts.id, {
    onDelete: "restrict",
  });

/**
 * A payment that repeats every `intervalMonths` months from `startDate` (on
 * that day of the month, or the month's last day when it is shorter) until
 * `endDate`. Each one that comes due becomes an expense entry; `categoryId`
 * works as in entries. Without `fixedAmount` the amount is only an estimate,
 * and the entries it makes wait for someone to confirm their amount.
 */
export const plannedPayments = pgTable(
  "planned_payments",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid().references(() => users.id, { onDelete: "set null" }),
    groupId: uuid()
      .notNull()
      .references(() => groups.id, { onDelete: "restrict" }),
    categoryId: varchar({ length: 64 }).notNull(),
    amountCents: integer().notNull(),
    /** The account's currency. */
    currency: currency(),
    fixedAmount: boolean().notNull(),
    source: moneySource().notNull(),
    /** An account of the `source` kind. */
    accountId: accountId().notNull(),
    note: varchar({ length: 200 }).notNull().default(""),
    startDate: date({ mode: "string" }).notNull(),
    intervalMonths: integer().notNull(),
    /** Last day an entry may be made on; `null` means "for ever". */
    endDate: date({ mode: "string" }),
    /** Date of the latest entry made; `null` until the first comes due. */
    lastDoneDate: date({ mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      "planned_payments_amount_cents_positive",
      sql`${table.amountCents} > 0`,
    ),
    check(
      "planned_payments_interval_months",
      sql`${table.intervalMonths} in (1, 3, 4, 6, 12)`,
    ),
    check(
      "planned_payments_end_after_start",
      sql`${table.endDate} is null or ${table.endDate} >= ${table.startDate}`,
    ),
    index("planned_payments_workspace_id_idx").on(table.workspaceId),
  ],
);

/**
 * One expense or income; `kind` gives the direction. `categoryId` is a
 * built-in category id (e.g. `groceries`) or a custom category's uuid, so it
 * has no foreign key; it is of the entry's kind, or `null` while nobody has
 * picked one (imported entries at places without a category). `placeId` is
 * where the money was spent or came from. Imported entries keep `importKey`,
 * a fingerprint of their bank statement row, so importing the same statement
 * into the same account again adds nothing. Entries a planned payment made
 * keep its id (one entry per payment and day); `needsConfirmation` marks
 * those whose estimated amount nobody has confirmed yet.
 */
export const expenseEntries = pgTable(
  "expense_entries",
  {
    ...recordColumns(),
    kind: categoryKind().notNull(),
    categoryId: varchar({ length: 64 }),
    amountCents: integer().notNull(),
    /** The account's currency. */
    currency: currency(),
    source: moneySource().notNull().default("bank"),
    /** An account of the `source` kind. */
    accountId: accountId().notNull(),
    note: varchar({ length: 200 }).notNull().default(""),
    /** Where the money was spent or came from; `null` when not given or once the place is deleted. */
    placeId: uuid().references(() => places.id, { onDelete: "set null" }),
    plannedPaymentId: uuid().references(() => plannedPayments.id, {
      onDelete: "set null",
    }),
    needsConfirmation: boolean().notNull().default(false),
    /** A fingerprint of the statement row an imported entry came from; `null` for others. */
    importKey: varchar({ length: 64 }),
    /**
     * When the payment started and when it was completed (local time; a bank
     * may take the money later). Entries added by hand and made by planned
     * payments have one moment for both; without an exact time it is noon of
     * `date` and `hasTime` is false.
     */
    startedAt: timestamp({ mode: "string" }).notNull(),
    completedAt: timestamp({ mode: "string" }).notNull(),
    /** Whether `startedAt` and `completedAt` have exact times (given by hand or by the statement). */
    hasTime: boolean().notNull().default(false),
    /**
     * Imported from a statement row that was not completed yet (pending at
     * the bank): a later statement's completed row fills it in.
     */
    pending: boolean().notNull().default(false),
    /**
     * The day the account's balance moved, as its statement says, when that
     * is not `date`: Revolut takes a card payment when it starts, Sparkasse
     * books a transfer days after it was sent. `null`: `date`; for a pending
     * entry, not moved yet (see `accountBalances`).
     */
    balanceDate: date({ mode: "string" }),
  },
  (table) => [
    check(
      "expense_entries_amount_cents_positive",
      sql`${table.amountCents} > 0`,
    ),
    index("expense_entries_workspace_id_date_idx").on(
      table.workspaceId,
      table.date,
    ),
    uniqueIndex("expense_entries_planned_payment_id_date_idx").on(
      table.plannedPaymentId,
      table.date,
    ),
    uniqueIndex("expense_entries_account_id_import_key_idx").on(
      table.accountId,
      table.importKey,
    ),
  ],
);

/**
 * Money moved between the workspace's bank accounts, cash, crypto and the
 * deposit: from one account to another, a cash withdrawal, money sent to
 * crypto or put into the deposit... A bank or cash side names its account. It
 * is neither income nor expense, so the cash flow totals leave it out.
 */
export const transfers = pgTable(
  "transfers",
  {
    ...recordColumns(),
    /** Where the money left; `null` (with `fromPurpose`): from outside the books. */
    fromAccountId: accountId(),
    /** One of the `fromAccountId` account's purposes. */
    fromPurpose: accountPurpose(),
    /** Where the money arrived; `null` (with `toPurpose`): out of the books. */
    toAccountId: accountId(),
    /** One of the `toAccountId` account's purposes. */
    toPurpose: accountPurpose(),
    amountCents: integer().notNull(),
    /** Both sides' currency; accounts must be in it. */
    currency: currency(),
    note: varchar({ length: 200 }).notNull().default(""),
    /** A fingerprint of the statement row an imported transfer came from (see `expenseEntries.importKey`); `null` for others. */
    importKey: varchar({ length: 64 }),
    /** Imported from a row that was not completed yet (see `expenseEntries.pending`). */
    pending: boolean().notNull().default(false),
    /** The day each side's balance moved (see `expenseEntries.balanceDate`). */
    fromBalanceDate: date({ mode: "string" }),
    toBalanceDate: date({ mode: "string" }),
  },
  (table) => [
    check("transfers_amount_cents_positive", sql`${table.amountCents} > 0`),
    uniqueIndex("transfers_workspace_id_import_key_idx").on(
      table.workspaceId,
      table.importKey,
    ),
    check(
      "transfers_from_purpose",
      sql`(${table.fromAccountId} is null) = (${table.fromPurpose} is null)`,
    ),
    check(
      "transfers_to_purpose",
      sql`(${table.toAccountId} is null) = (${table.toPurpose} is null)`,
    ),
    check(
      "transfers_some_account",
      sql`${table.fromAccountId} is not null or ${table.toAccountId} is not null`,
    ),
    check(
      "transfers_different_sides",
      sql`not (${table.fromAccountId} is not distinct from ${table.toAccountId} and ${table.fromPurpose} is not distinct from ${table.toPurpose})`,
    ),
    index("transfers_workspace_id_date_idx").on(table.workspaceId, table.date),
  ],
);

/**
 * An ETF (or other fund) the workspace saves in, as the admin lists it: its
 * ISIN and a name. Money put into ETF savings can be split among them.
 */
export const etfs = pgTable(
  "etfs",
  {
    id: uuid().primaryKey().defaultRandom(),
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    isin: varchar({ length: 12 }).notNull(),
    name: varchar({ length: 100 }).notNull(),
    /**
     * The listing prices come from (Yahoo Finance symbol, e.g. `EUNL.DE`):
     * set by the admin, or found by ISIN on the first price fetch.
     */
    symbol: varchar({ length: 20 }),
    /** The listing's last fetched price, per unit, in `priceCurrency`. */
    price: numeric({ precision: 38, scale: 18, mode: "number" }),
    priceCurrency: varchar({ length: 3 }).$type<CurrencyCode>(),
    priceFetchedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("etfs_workspace_id_isin_idx").on(table.workspaceId, table.isin),
  ],
);

/**
 * How much of a transfer to or from ETF savings went into (or came out of)
 * one fund. A transfer's parts add up to at most its amount; the rest is not
 * split yet. A fund with parts cannot be deleted.
 */
export const etfAllocations = pgTable(
  "etf_allocations",
  {
    transferId: uuid()
      .notNull()
      .references(() => transfers.id, { onDelete: "cascade" }),
    etfId: uuid()
      .notNull()
      .references(() => etfs.id, { onDelete: "restrict" }),
    /** Positive, in cents of the transfer's currency. */
    amountCents: integer().notNull(),
    /** Fund units bought or sold, positive; `null` when not entered (the part is then not valued). */
    units: numeric({ precision: 38, scale: 18, mode: "number" }),
    /**
     * The share of the transfer the part was typed as, in percent (above 0, at
     * most 100); `null` when typed as an amount. `amountCents` is what counts.
     */
    percent: numeric({ precision: 12, scale: 9, mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.transferId, table.etfId] }),
    check(
      "etf_allocations_units_positive",
      sql`${table.units} IS NULL OR ${table.units} > 0`,
    ),
    check(
      "etf_allocations_amount_cents_positive",
      sql`${table.amountCents} > 0`,
    ),
    check(
      "etf_allocations_percent_range",
      sql`${table.percent} IS NULL OR (${table.percent} > 0 AND ${table.percent} <= 100)`,
    ),
    index("etf_allocations_etf_id_idx").on(table.etfId),
  ],
);

/** A planned payment's entry a user has closed in their notifications. */
export const dismissedNotifications = pgTable(
  "dismissed_notifications",
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    entryId: uuid()
      .notNull()
      .references(() => expenseEntries.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.userId, table.entryId] })],
);

/**
 * How much a group wants to save in a month (`YYYY-MM`). A month without its
 * own goal keeps the latest earlier one.
 */
export const savingsGoals = pgTable(
  "savings_goals",
  {
    workspaceId: uuid()
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    groupId: uuid()
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    month: varchar({ length: 7 }).notNull(),
    amountCents: integer().notNull(),
    userId: uuid().references(() => users.id, { onDelete: "set null" }),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.groupId, table.month] }),
    check(
      "savings_goals_amount_cents_non_negative",
      sql`${table.amountCents} >= 0`,
    ),
  ],
);
