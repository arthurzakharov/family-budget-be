-- Accounts get a kind; the ones there are so far are banks.
ALTER TABLE "bank_accounts" ADD COLUMN "kind" "money_source" DEFAULT 'bank' NOT NULL;--> statement-breakpoint
ALTER TABLE "bank_accounts" ALTER COLUMN "kind" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "bank_transfers" DROP CONSTRAINT "bank_transfers_from_account";--> statement-breakpoint
ALTER TABLE "bank_transfers" DROP CONSTRAINT "bank_transfers_to_account";--> statement-breakpoint
ALTER TABLE "expense_entries" DROP CONSTRAINT "expense_entries_bank_account";--> statement-breakpoint
ALTER TABLE "planned_payments" DROP CONSTRAINT "planned_payments_bank_account";--> statement-breakpoint
-- A cash account in euros for every workspace, and one for each other currency cash records use.
INSERT INTO "bank_accounts" ("workspace_id", "kind", "name", "currency")
SELECT "workspace_id", 'cash', CASE WHEN "currency" = 'EUR' THEN 'Наличные' ELSE 'Наличные ' || "currency" END, "currency"
FROM (
	SELECT "id" AS "workspace_id", 'EUR' AS "currency" FROM "workspaces"
	UNION SELECT "workspace_id", "currency" FROM "expense_entries" WHERE "source" = 'cash'
	UNION SELECT "workspace_id", "currency" FROM "planned_payments" WHERE "source" = 'cash'
	UNION SELECT "workspace_id", "currency" FROM "bank_transfers" WHERE "from_side" = 'cash' OR "to_side" = 'cash'
) AS "needed";--> statement-breakpoint
UPDATE "expense_entries" AS "r" SET "bank_account_id" = "a"."id"
FROM "bank_accounts" AS "a"
WHERE "r"."source" = 'cash' AND "a"."kind" = 'cash' AND "a"."workspace_id" = "r"."workspace_id" AND "a"."currency" = "r"."currency";--> statement-breakpoint
UPDATE "planned_payments" AS "r" SET "bank_account_id" = "a"."id"
FROM "bank_accounts" AS "a"
WHERE "r"."source" = 'cash' AND "a"."kind" = 'cash' AND "a"."workspace_id" = "r"."workspace_id" AND "a"."currency" = "r"."currency";--> statement-breakpoint
UPDATE "bank_transfers" AS "r" SET "from_account_id" = "a"."id"
FROM "bank_accounts" AS "a"
WHERE "r"."from_side" = 'cash' AND "a"."kind" = 'cash' AND "a"."workspace_id" = "r"."workspace_id" AND "a"."currency" = "r"."currency";--> statement-breakpoint
UPDATE "bank_transfers" AS "r" SET "to_account_id" = "a"."id"
FROM "bank_accounts" AS "a"
WHERE "r"."to_side" = 'cash' AND "a"."kind" = 'cash' AND "a"."workspace_id" = "r"."workspace_id" AND "a"."currency" = "r"."currency";--> statement-breakpoint
ALTER TABLE "expense_entries" ALTER COLUMN "bank_account_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "planned_payments" ALTER COLUMN "bank_account_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "bank_transfers" ADD CONSTRAINT "bank_transfers_from_account" CHECK (("bank_transfers"."from_side" in ('bank', 'cash')) = ("bank_transfers"."from_account_id" is not null));--> statement-breakpoint
ALTER TABLE "bank_transfers" ADD CONSTRAINT "bank_transfers_to_account" CHECK (("bank_transfers"."to_side" in ('bank', 'cash')) = ("bank_transfers"."to_account_id" is not null));
