-- Entries and transfers become transactions, keeping their ids, so ETF
-- splits, crypto trades and dismissed notifications still point at them.
-- An entry's account is its everyday money: an expense leaves it, income
-- reaches it. A transfer side outside the books becomes the outside world.
INSERT INTO "transactions" (
	"id", "workspace_id", "user_id", "group_id", "date", "created_at", "updated_at",
	"from_account_id", "from_purpose", "to_account_id", "to_purpose",
	"amount_cents", "currency", "note", "category_id", "place_id",
	"planned_payment_id", "needs_confirmation", "import_key",
	"started_at", "completed_at", "has_time", "pending",
	"from_balance_date", "to_balance_date"
)
SELECT
	"id", "workspace_id", "user_id", "group_id", "date", "created_at", "updated_at",
	CASE WHEN "kind" = 'expense' THEN "account_id" END,
	CASE WHEN "kind" = 'expense' THEN 'current'::account_purpose END,
	CASE WHEN "kind" = 'income' THEN "account_id" END,
	CASE WHEN "kind" = 'income' THEN 'current'::account_purpose END,
	"amount_cents", "currency", "note", "category_id", "place_id",
	"planned_payment_id", "needs_confirmation", "import_key",
	"started_at", "completed_at", "has_time", "pending",
	CASE WHEN "kind" = 'expense' THEN "balance_date" END,
	CASE WHEN "kind" = 'income' THEN "balance_date" END
FROM "expense_entries"
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "transactions" (
	"id", "workspace_id", "user_id", "group_id", "date", "created_at", "updated_at",
	"from_account_id", "from_purpose", "to_account_id", "to_purpose",
	"amount_cents", "currency", "note", "import_key",
	"started_at", "completed_at", "pending",
	"from_balance_date", "to_balance_date"
)
SELECT
	"id", "workspace_id", "user_id", "group_id", "date", "created_at", "updated_at",
	"from_account_id", "from_purpose", "to_account_id", "to_purpose",
	"amount_cents", "currency", "note", "import_key",
	"date" + time '12:00', "date" + time '12:00', "pending",
	"from_balance_date", "to_balance_date"
FROM "transfers"
ON CONFLICT DO NOTHING;--> statement-breakpoint
UPDATE "dismissed_notifications" SET "transaction_id" = "entry_id";
