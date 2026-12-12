export type PublicCommitInfo = {
  shortHash: string;
  date: string;
};

export type ValidationIssue = {
  path: string;
  message: string;
};

export type ErrorResponse = {
  /** HTTP status text, e.g. `Not Found`. */
  error: string;
  /**
   * Translation key for the frontend (e.g. `errors.groupNotFound`); set on
   * expected failures and on validation errors (the first issue's message).
   */
  code?: string;
  requestId: string;
  issues?: ValidationIssue[];
};

export type HealthResponse = {
  status: "ok";
  commit: PublicCommitInfo | null;
};

/**
 * admin: the workspace's creator, its only admin. Manages users, groups,
 *        coins and categories and fixes records, but never belongs to a group
 *        or has records under their own name.
 * contributor: adds and changes records.
 * viewer: can only look.
 */
export type Role = "admin" | "contributor" | "viewer";

/** A user as the frontend sees it: never includes the password hash. */
export type PublicUser = {
  id: string;
  name: string;
  role: Role;
  groupIds: string[];
  /**
   * Changes whenever their avatar does; `null` without one (then their
   * initials stand in). The avatar is at `GET /users/:id/avatar?v=<this>`.
   */
  avatarVersion: string | null;
};

/** What every logged-in user may know about the others. */
export type Member = Pick<
  PublicUser,
  "id" | "name" | "role" | "groupIds" | "avatarVersion"
>;

/** The workspace the family logs in to (step 1 of logging in). */
export type Workspace = {
  email: string;
};

/** Logging in happens in two steps: unlock the workspace, then pick a user. */
export type AuthStatus =
  /** Nobody is logged in. */
  | { stage: "none" }
  /** The workspace is unlocked; a user still has to be picked. */
  | { stage: "workspace"; users: Pick<PublicUser, "id" | "name">[] }
  | {
      stage: "user";
      user: PublicUser;
      /**
       * The admin's password was entered on this device: switching to another
       * user (`POST /auth/switch`) needs no password.
       */
      adminVerified: boolean;
    };

/** Who money belongs to, e.g. "Family" or "Father". */
export type Group = {
  id: string;
  name: string;
};

/** A currency the admin can turn on, by ISO 4217 code. */
export type CurrencyCode =
  | "EUR"
  | "USD"
  | "UAH"
  | "RUB"
  | "GBP"
  | "CHF"
  | "PLN"
  | "CZK"
  | "HUF"
  | "RON"
  | "BGN"
  | "SEK"
  | "NOK"
  | "DKK"
  | "TRY"
  | "CAD"
  | "AUD"
  | "JPY"
  | "CNY";

/** The currencies the workspace has, and which one is its default. */
export type CurrencySettings = {
  /** The currencies turned on, in list order; none at first. */
  enabled: CurrencyCode[];
  /** The currency totals and crypto prices are in; `null` exactly while none is turned on. */
  default: CurrencyCode | null;
  /** Currencies some account or record is in; they cannot be turned off. */
  inUse: CurrencyCode[];
};

/**
 * Exchange rates: units of each currency one bitcoin is worth, so one unit of
 * `a` is `rates[b] / rates[a]` units of `b`.
 */
export type ExchangeRates = {
  rates: Partial<Record<CurrencyCode, number>>;
  /** When they were fetched (ISO 8601); `null` if never. */
  fetchedAt: string | null;
};

/** Fields every group record has. */
type GroupRecord = {
  id: string;
  /** The user it was added under; `null` once that user is deleted. */
  userId: string | null;
  /** The group the money belongs to. */
  groupId: string;
  /** `YYYY-MM-DD` */
  date: string;
};

export type SavingsTransactionType = "deposit" | "withdrawal";

/**
 * Money put into or taken out of savings (the deposit, ETFs or crypto): a
 * transaction to or from an account's purpose, seen from the savings' side.
 * It is changed and deleted as that transaction.
 */
export type SavingsTransaction = GroupRecord & {
  /** The transaction it is a side of (its `id` is unique: a transfer between two savings is two of these). */
  transferId: string;
  type: SavingsTransactionType;
  /** Positive, in cents of `currency`. */
  amountCents: number;
  currency: CurrencyCode;
  /** The account holding the savings. */
  accountId: string;
  /** The account the money came from or went to; `null`: outside the household (`placeId`). */
  otherAccountId: string | null;
  otherPurpose: AccountPurpose | null;
  /** Without `otherAccountId`: the place the money came from or went to, if given. */
  placeId: string | null;
  /** Without `otherAccountId`: its category, if picked. */
  categoryId: string | null;
  note: string;
  /** Its transaction was imported before the bank completed it (see `Transaction.pending`). */
  pending: boolean;
};

/** An ETF (or other fund) the workspace saves in, as the admin lists it. */
export type Etf = {
  id: string;
  /** Its id on the exchanges, e.g. `IE00B4L5Y983`. */
  isin: string;
  name: string;
  /** Whether some transfer's split names it; then it cannot be deleted. */
  inUse: boolean;
  /** The listing prices come from (Yahoo Finance symbol, e.g. `EUNL.DE`); `null` until set or found. */
  symbol: string | null;
  /** The listing's last fetched price per unit, in `priceCurrency`; `null` until fetched. */
  price: number | null;
  priceCurrency: CurrencyCode | null;
  /** When `price` was fetched (ISO timestamp); `null` until then. */
  priceFetchedAt: string | null;
};

/** How much of a transfer to or from ETF savings went into (or came out of) one fund. */
export type EtfAllocation = {
  transferId: string;
  etfId: string;
  /** Positive, in cents of the transfer's currency. */
  amountCents: number;
  /**
   * The share of the transfer it was typed as, in percent (above 0, at most
   * 100), so it opens as a share again; `null` when typed as an amount.
   * `amountCents` is what counts.
   */
  percent: number | null;
};

export type DepositTransactionType = SavingsTransactionType;

/** Money put into or taken out of the deposit. */
export type DepositTransaction = SavingsTransaction;

/** The deposit's yearly interest rate over a period. */
export type DepositRate = {
  id: string;
  userId: string | null;
  /** Percent per year, 0–100 (e.g. `2.25`). */
  ratePercent: number;
  /** `null` means "from the beginning". */
  from: string | null;
  /** `null` means "till now". */
  till: string | null;
};

/** Amounts in euro cents, keyed by group id. */
export type PerGroup = Record<string, number>;

/** Interest paid out on the 1st of a month. All amounts in euro cents. */
export type Payout = {
  date: string;
  gross: number;
  tax: number;
  net: number;
  grossByGroup: PerGroup;
  taxByGroup: PerGroup;
  netByGroup: PerGroup;
  /** Balance right after the payout, in total and per group. */
  balance: number;
  balanceByGroup: PerGroup;
};

/** One group's share of the deposit. All amounts in euro cents. */
export type GroupInterestSummary = {
  /** Deposits minus withdrawals. */
  added: number;
  gross: number;
  tax: number;
  net: number;
  /** Added money plus interest paid out (after tax). */
  balance: number;
  /** Interest earned but not paid out yet, before tax. */
  pending: number;
};

/** The deposit's balance and interest. All amounts in euro cents. */
export type InterestSummary = {
  /** Deposits minus withdrawals plus interest paid out (after tax). */
  balance: number;
  payouts: Payout[];
  gross: number;
  tax: number;
  net: number;
  /** Interest earned since the last payout, before tax, paid on the next 1st. */
  pending: number;
  byGroup: Record<string, GroupInterestSummary>;
};

/** The coins the admin can choose from (see `COINS` in the backend). */
export type CoinSymbol =
  | "BTC"
  | "ETH"
  | "USDT"
  | "XRP"
  | "BNB"
  | "SOL"
  | "USDC"
  | "DOGE"
  | "TRX"
  | "ADA"
  | "LINK"
  | "XLM"
  | "SUI"
  | "BCH"
  | "AVAX"
  | "HBAR"
  | "LTC"
  | "TON"
  | "SHIB"
  | "DOT"
  | "PYTH";

/** The workspace's last fetched coin prices. */
export type CoinPrices = {
  /** Price of one coin in `currency`, for the coins that have one. */
  prices: Partial<Record<CoinSymbol, number>>;
  /** The default currency when they were fetched; `null` if never fetched. */
  currency: CurrencyCode | null;
  /** When they were fetched (ISO 8601); `null` if never. */
  fetchedAt: string | null;
};

/**
 * buy / sell: coins traded for euros. receive / send: coins moved in from or
 * out to another wallet. reward: coins earned for free (learn & earn, staking).
 */
export type CryptoTransactionType =
  "buy" | "sell" | "receive" | "send" | "reward";

/** Coins coming in (buy, receive, reward) or going out (sell, send). */
export type CryptoTransaction = GroupRecord & {
  coin: CoinSymbol;
  type: CryptoTransactionType;
  /** How many coins came in or went out. */
  amount: number;
  /** What one coin was worth at that moment, in euros. */
  price: number;
  /** What the exchange charged, in euros; 0 when there was none. */
  fee: number;
  /** The currency of `price` and `fee`; for now always EUR. */
  currency: CurrencyCode;
  /**
   * The transfer that paid for a buy (money into an account's crypto) or took
   * in a sell's money (out of it); `null`: not linked.
   */
  transferId: string | null;
};

/**
 * A trade that looks paid by a transfer: a buy and a transfer into crypto (or
 * a sell and one out of it) on the same day, for the same money (the trade's
 * coins times price, plus the fee for a buy, less it for a sell). Neither is
 * linked yet; the user confirms by linking them.
 */
export type CryptoMatch = {
  cryptoTransactionId: string;
  transferId: string;
};

export type CategoryKind = "expense" | "income";

/** An expense or income category, built-in or created by the admin. */
/** A custom category's name in each language the app speaks; `null` where none is given (at least one is). */
export type CategoryNames = { en: string | null; ru: string | null };

export type Category = {
  id: string;
  kind: CategoryKind;
  /**
   * A custom category's names, as the admin gave them: a language without
   * one shows another's. `null` for built-in categories, whose name is a
   * translation (`category.<id>`).
   */
  names: CategoryNames | null;
  /** Hidden categories cannot be picked for new entries; old entries keep them. */
  hidden: boolean;
  /** How many transactions have it, of those the user may see. */
  count: number;
  /** How many planned payments have it, of those the user may see. */
  plannedCount: number;
};

/**
 * Where money was spent or came from, e.g. "Rewe" or an employer. Entries
 * name it by typing; an unknown name becomes a new place.
 */
export type Place = {
  id: string;
  /** Unique in the workspace, case-insensitive. */
  name: string;
  /** The expense category the entry form picks for this place's expenses; `null` for none. */
  expenseCategoryId: string | null;
  /** The income category the entry form picks for this place's income; `null` for none. */
  incomeCategoryId: string | null;
  /** How many entries name this place (in all groups). */
  entryCount: number;
  /** How many of them are expenses. */
  expenseCount: number;
  /** How many of them are income. */
  incomeCount: number;
  /** How many of them have no category yet; giving the place one fills them in. */
  uncategorizedCount: number;
};

/** A bank statement layout the backend can read, e.g. Revolut's CSV export. */
export type ImportFormat = "revolut" | "sparkasse";

/** What a statement holds, before it is imported into its account. */
export type ImportPreview = {
  /** The layout its columns match; `null` when none does (nothing can be imported). */
  format: ImportFormat | null;
  /** The statement's column names, as in its first line. */
  columns: string[];
  /** Rows that never become transactions (e.g. declined, or zero). */
  skipped: number;
  /** Rows imported before (into any account of the workspace): left out. */
  duplicates: number;
  /**
   * The purposes of the account the rows may be of (its crypto aside, which
   * only Revolut X rows reach). More than one: each row needs one picked
   * (`ImportDecision.ownPurpose`).
   */
  ownPurposes: AccountPurpose[];
  /** The rest of the rows, oldest first. */
  rows: ImportRow[];
  /** The currencies of the rows; an account in another one cannot take them. */
  currencies: CurrencyCode[];
  /** First and last day of the rows, `YYYY-MM-DD`; `null` without rows. */
  from: string | null;
  till: string | null;
};

/** What a row still needs decided before it can be imported (see `ImportRow.needs`). */
export type ImportNeed = "otherAccount" | "otherPurpose" | "ownPurpose";

/**
 * A new statement row, as it would be imported with the decisions sent so
 * far: income or an expense at its place, or a transfer with another
 * account of the household.
 */
export type ImportRow = {
  /** The row's fingerprint: the key of its decision (`ImportDecision`). */
  key: string;
  date: string;
  /** income: money came into the account; expense: it left. */
  kind: CategoryKind;
  amountCents: number;
  currency: CurrencyCode;
  /** "" when the row does not say. */
  place: string;
  /** The statement's own text about the row (e.g. the payment reference); "" when none. */
  details: string;
  /** Not completed at the bank yet: imported as pending, a later statement fills it in. */
  pending: boolean;
  /**
   * The other account the statement names, so the row is a transfer with
   * it, with no choice: one of the workspace's accounts by its IBAN (or debit
   * IBAN), or the account's own crypto (Revolut X). `null` when it names none.
   */
  toldAccountId: string | null;
  /**
   * Whether the statement says the money moved between the household's own
   * accounts without saying which (a top-up): its other account needs
   * picking, or `null` to make it income or an expense after all.
   */
  topUp: boolean;
  /** The other account as told or decided; `null`: none (income or an expense), or not picked yet. */
  otherAccountId: string | null;
  /** The purposes of the other account to pick from (`otherPurpose`); empty without one. */
  otherPurposes: AccountPurpose[];
  /** What still needs deciding; empty when the row can be imported as it is. */
  needs: ImportNeed[];
  /**
   * Records already there it looks like (added by hand, or by another
   * statement): for income and expenses the same day, kind, place and amount,
   * for transfers the same day, amount and accounts (any account on a side
   * not picked yet). Unless kept (`ImportDecision.keep`), the row is left out
   * and fills in what it knows into one of them; then it needs no decisions.
   */
  matches: ImportMatch[];
};

/**
 * What the user decided about one row, sent per row key as JSON in the
 * import's (and preview's) `rows` field. Everything is optional; a row
 * imported without what it needs answers 400 with an issue at
 * `rows.<key>.<field>`.
 */
export type ImportDecision = {
  /** Admins: the non-admin user the row goes under (required). Ignored for everyone else. */
  userId?: string;
  /** The group the money belongs to; may be left out when its user has one group. */
  groupId?: string;
  /**
   * The other account of a row the statement names none for: one of the
   * workspace's accounts makes it a transfer with it; `null` makes it income
   * or an expense. Required for top-ups; ignored when the statement names one.
   */
  otherAccountId?: string | null;
  /** The other account's purpose, when it has several. */
  otherPurpose?: AccountPurpose;
  /** The import's account's purpose, when it has several (`ImportPreview.ownPurposes`). */
  ownPurpose?: AccountPurpose;
  /** Import the row even though it looks like a record already there. */
  keep?: boolean;
};

/** An existing record an imported row looks like. */
export type ImportMatch = {
  id: string;
  /** Who it is of; `null` once that user is deleted. */
  userId: string | null;
  note: string;
  /**
   * Imported from a row that was not completed yet: leaving the suspect out
   * of the import fills this record in from it (its day, times and
   * fingerprint) instead of adding another.
   */
  pending: boolean;
};

/**
 * A kind of record the admin can delete in bulk (`POST /records/delete`):
 * money flow (transactions of everyday money), the deposit's, ETFs' or
 * crypto's.
 */
export type RecordKind = "moneyFlow" | "deposit" | "etf" | "crypto";

/**
 * A part of the household's wealth: everyday money in the accounts (money
 * flow), the deposit, ETFs or crypto.
 */
export type WealthPart = RecordKind;

/** What total wealth adds up unless a user picks otherwise; the admin sets it. */
export type WealthSettings = {
  /** In this order: moneyFlow, deposit, etf, crypto. */
  parts: WealthPart[];
};

/** The money pages a user can lay out, reorder and hide. */
export type LayoutPage = "moneyFlow" | "budget" | "deposit" | "etf" | "crypto";

/** How one money page lays out its foldable sections. */
export type PageLayout = {
  /** Section ids, first to last; the frontend knows which sections a page has. */
  order: string[];
  /** Several sections open at once, or opening one folds the other. */
  multiple: boolean;
  /** Whether the first section is open when the page opens. */
  firstOpen: boolean;
  /** Section ids the user hid; missing in layouts saved before sections could be hidden. */
  hidden?: string[];
};

/** The order of the money pages (in the menu and on the home page), and which ones are hidden. */
export type PagesLayout = {
  /** Pages first to last; pages left out go after them, in the default order. */
  order: LayoutPage[];
  hidden: LayoutPage[];
};

/**
 * A user's own page layouts, on every device they use: each page's sections,
 * and under `pages` the pages themselves. What they never changed is left out
 * and gets the frontend's defaults.
 */
export type PageLayouts = Partial<Record<LayoutPage, PageLayout>> & {
  pages?: PagesLayout;
};

/** How many records a bulk delete took away. */
export type RecordsDeleted = {
  transactions: number;
  cryptoTransactions: number;
};

/** What an import did. */
export type ImportResult = {
  format: ImportFormat;
  /** New income and expenses. */
  added: number;
  /** New transfers. */
  transfers: number;
  /** Pending records completed from rows left out as their duplicates. */
  updated: number;
  /**
   * Rows left out as duplicates: imported before, or looking like a record
   * already there and not kept.
   */
  duplicates: number;
  /** Rows that never become transactions. */
  skipped: number;
  /** Of `added`, those whose place suggests no category yet. */
  uncategorized: number;
  /** New transactions that are a planned payment's occurrence (of `added` and `transfers`). */
  planned: number;
};

/** Where money came from or went to: a bank account or cash. */
export type MoneySource = "bank" | "cash";

/** An account money moves through: a bank account, e.g. "Sparkasse", or cash, e.g. "Cash EUR". */
export type Account = {
  id: string;
  /** Set when the account is made; never changes. */
  kind: MoneySource;
  name: string;
  /** Set when the account is made; never changes. */
  currency: CurrencyCode;
  /** Its IBAN (no spaces, upper case); `null` when not given. Statement rows to or from it become transfers. */
  iban: string | null;
  /**
   * Another IBAN statement rows reach it through, e.g. the one a broker
   * collects savings plans from by direct debit; same form, `null` when not
   * given. Rows to or from it become transfers too.
   */
  debitIban: string | null;
  /** What it is used for, at least one, in this order: current, deposit, etf. Cash is only `current`. */
  purposes: AccountPurpose[];
  /** What it held at the end of `openingDate` (e.g. read from the banking app), in cents; may be negative. */
  openingBalanceCents: number;
  /** The day of `openingBalanceCents`, `YYYY-MM-DD`; `null`: before every record. */
  openingDate: string | null;
  /**
   * What it holds today as everyday (`current`) money: the opening balance
   * plus the income, expenses and transfers that moved it after the opening
   * day (on the day its bank says, see `accountBalances`), of every group (an
   * account's money is the same whoever looks).
   */
  balanceCents: number;
  /**
   * Changes whenever its icon does; `null` without one (then its first
   * letter stands in). The icon is at `GET /expenses/accounts/:id/icon?v=<this>`.
   */
  iconVersion: string | null;
  /** Whether any entry, planned payment or transfer uses it; then it cannot be deleted. */
  inUse: boolean;
};

/**
 * What an account's money is for: everyday money (`current`, its balance and
 * entries), the interest-bearing deposit or ETF savings.
 */
export type AccountPurpose = "current" | "deposit" | "etf" | "crypto";

/** What a transaction is, by its sides (see `Transaction`). */
export type TransactionKind = "expense" | "income" | "transfer";

/**
 * Money moving from one side to another. A side is one of the household's
 * accounts and one of its purposes, or (account `null`) the world outside:
 * the place the money was spent at or came from. At least one side is an
 * account, and the two differ. `kind` follows from the sides: into an
 * account from outside is income, out of one an expense, between two
 * accounts (or two purposes of one) a transfer.
 */
export type Transaction = GroupRecord & {
  kind: TransactionKind;
  /** The account it left; `null`: it came from outside (`placeId`). */
  fromAccountId: string | null;
  /** The purpose of `fromAccountId` it left, `null` with it. */
  fromPurpose: AccountPurpose | null;
  /** The account it reached; `null`: it went outside (`placeId`). */
  toAccountId: string | null;
  /** The purpose of `toAccountId` it reached, `null` with it. */
  toPurpose: AccountPurpose | null;
  /** Positive, in cents of `currency`. */
  amountCents: number;
  /** Accounts on either side are in this currency. */
  currency: CurrencyCode;
  /** Free text, e.g. "Dentist"; empty when not given. */
  note: string;
  /**
   * Income and expenses: a category of their kind; `null` while they have
   * none (imported at a place without one). Always `null` for transfers.
   */
  categoryId: string | null;
  /**
   * Income and expenses: where the money was spent or came from (see
   * `Place`); `null` when not given. Always `null` for transfers.
   */
  placeId: string | null;
  /** The planned payment it is an occurrence of (see `PlannedPayment`); `null` for others. */
  plannedPaymentId: string | null;
  /**
   * The SEPA direct debit mandate (Mandatsreferenz) its bank statement row
   * names: one per contract with the payee; `null` without one (e.g. added
   * by hand).
   */
  mandateReference: string | null;
  /**
   * When the payment started and when it was completed, `YYYY-MM-DD HH:MM:SS`
   * in local time (a bank may take the money later than it was spent).
   * Transactions added by hand or made by planned payments have the same
   * moment for both. Without an exact time (`hasTime` false) the moments are
   * noon of `date`, and only their day means anything.
   */
  startedAt: string;
  completedAt: string;
  /** Whether `startedAt` and `completedAt` have exact times: given by hand, or by the bank statement. */
  hasTime: boolean;
  /** Imported from a statement row not completed at the bank yet; a later statement fills it in. */
  pending: boolean;
};

/** How often a planned payment repeats, in months. */
export type IntervalMonths = 1 | 3 | 4 | 6 | 12;

/**
 * A transaction that repeats every `intervalMonths` months: a phantom the
 * budget counts on. It is made by marking a transaction as planned, and
 * makes no transactions itself; a real transaction of a period that matches
 * it (same kind, sides, place and currency, and its mandate or else its
 * amount on that day; any day of the period) links to it instead (`Transaction.plannedPaymentId`),
 * whether added by hand, imported or marked. A period is `intervalMonths`
 * calendar months counted from the anchor's month: for a monthly one, each
 * month. Its amount may change over time (`amountChanges`), so earlier
 * months keep what was expected then.
 */
export type PlannedPayment = {
  id: string;
  /** The user it was set up under; `null` once that user is deleted. */
  userId: string | null;
  groupId: string;
  kind: TransactionKind;
  /** The sides, as in `Transaction`. */
  fromAccountId: string | null;
  fromPurpose: AccountPurpose | null;
  toAccountId: string | null;
  toPurpose: AccountPurpose | null;
  /** Income and expenses: the place; `null` without one, and for transfers. */
  placeId: string | null;
  /** Income and expenses: the category (`null` while it has none); `null` for transfers. */
  categoryId: string | null;
  /**
   * The direct debit mandate its occurrences are taken under (see
   * `Transaction.mandateReference`), from the transaction it was made from
   * or the ones linked to it; `null` without one. With one, a transaction of
   * that mandate is its occurrence whatever the amount, and the latest one's
   * amount becomes its own from that day (`amountChanges`): two contracts
   * with one payee stay apart, and each follows its own price.
   */
  mandateReference: string | null;
  /** Positive, in cents of `currency`: the amount until its first change (`amountChanges`). */
  amountCents: number;
  /** Later amounts, by date: from `fromDate` on (until the next change) it is `amountCents`. */
  amountChanges: PlannedAmountChange[];
  currency: CurrencyCode;
  note: string;
  /**
   * The day it repeats on, `YYYY-MM-DD` (the day of the transaction it was made
   * from): it is expected on that day of the month (or the month's last day),
   * once in each period of `intervalMonths` months counted from its month.
   */
  anchorDate: string;
  /** Expected from this day's period on; `null`: since the workspace's first transaction. */
  startDate: string | null;
  intervalMonths: IntervalMonths;
  /**
   * For an expense or transfer repeating less often than monthly: whether the
   * budget sets its part aside every month up to each payment, or counts the
   * payment whole in its own month. Monthly payments and income ignore it.
   */
  spreadMonthly: boolean;
  /** Expected up to this day's period (the last one); `null` means "for ever". */
  endDate: string | null;
  /** The latest transaction linked to it, `YYYY-MM-DD`; `null` when none is. */
  lastDate: string | null;
  /** How many transactions are linked to it. */
  count: number;
};

/** A planned payment's amount from a day on. */
export type PlannedAmountChange = {
  /** `YYYY-MM-DD` */
  fromDate: string;
  /** Positive, in cents of the planned payment's currency. */
  amountCents: number;
};

/**
 * An occurrence of a planned payment that no transaction of its period has
 * fulfilled yet (`amountCents`: the amount on its day): money still expected (even when its day has passed).
 */
export type UpcomingPayment = Pick<
  PlannedPayment,
  | "groupId"
  | "kind"
  | "fromAccountId"
  | "fromPurpose"
  | "toAccountId"
  | "toPurpose"
  | "placeId"
  | "categoryId"
  | "amountCents"
  | "currency"
  | "note"
> & {
  plannedPaymentId: string;
  /** The day it is expected on, `YYYY-MM-DD`. */
  date: string;
};

/** How much a group wants to save in a month. */
export type SavingsGoal = {
  groupId: string;
  /** `YYYY-MM` */
  month: string;
  /** Zero or positive, in euro cents. */
  amountCents: number;
  /** Already moved to savings this month (only ever this month's own goal). */
  saved: boolean;
};
