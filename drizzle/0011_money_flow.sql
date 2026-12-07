-- Accounts and transfers lose the "bank" of the days when only banks had accounts.
ALTER TABLE "bank_accounts" RENAME TO "accounts";--> statement-breakpoint
ALTER TABLE "accounts" RENAME CONSTRAINT "bank_accounts_pkey" TO "accounts_pkey";--> statement-breakpoint
ALTER TABLE "accounts" RENAME CONSTRAINT "bank_accounts_workspace_id_workspaces_id_fk" TO "accounts_workspace_id_workspaces_id_fk";--> statement-breakpoint
ALTER INDEX "bank_accounts_workspace_id_idx" RENAME TO "accounts_workspace_id_idx";--> statement-breakpoint
ALTER TABLE "bank_transfers" RENAME TO "transfers";--> statement-breakpoint
ALTER TABLE "transfers" RENAME CONSTRAINT "bank_transfers_pkey" TO "transfers_pkey";--> statement-breakpoint
ALTER TABLE "transfers" RENAME CONSTRAINT "bank_transfers_from_account_id_bank_accounts_id_fk" TO "transfers_from_account_id_accounts_id_fk";--> statement-breakpoint
ALTER TABLE "transfers" RENAME CONSTRAINT "bank_transfers_to_account_id_bank_accounts_id_fk" TO "transfers_to_account_id_accounts_id_fk";--> statement-breakpoint
ALTER TABLE "transfers" RENAME CONSTRAINT "bank_transfers_group_id_groups_id_fk" TO "transfers_group_id_groups_id_fk";--> statement-breakpoint
ALTER TABLE "transfers" RENAME CONSTRAINT "bank_transfers_user_id_users_id_fk" TO "transfers_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "transfers" RENAME CONSTRAINT "bank_transfers_workspace_id_workspaces_id_fk" TO "transfers_workspace_id_workspaces_id_fk";--> statement-breakpoint
ALTER TABLE "transfers" RENAME CONSTRAINT "bank_transfers_amount_cents_positive" TO "transfers_amount_cents_positive";--> statement-breakpoint
ALTER TABLE "transfers" RENAME CONSTRAINT "bank_transfers_different_sides" TO "transfers_different_sides";--> statement-breakpoint
ALTER TABLE "transfers" RENAME CONSTRAINT "bank_transfers_from_account" TO "transfers_from_account";--> statement-breakpoint
ALTER TABLE "transfers" RENAME CONSTRAINT "bank_transfers_to_account" TO "transfers_to_account";--> statement-breakpoint
ALTER INDEX "bank_transfers_workspace_id_date_idx" RENAME TO "transfers_workspace_id_date_idx";--> statement-breakpoint
ALTER TABLE "expense_entries" RENAME COLUMN "bank_account_id" TO "account_id";--> statement-breakpoint
ALTER TABLE "expense_entries" RENAME CONSTRAINT "expense_entries_bank_account_id_bank_accounts_id_fk" TO "expense_entries_account_id_accounts_id_fk";--> statement-breakpoint
ALTER TABLE "planned_payments" RENAME COLUMN "bank_account_id" TO "account_id";--> statement-breakpoint
ALTER TABLE "planned_payments" RENAME CONSTRAINT "planned_payments_bank_account_id_bank_accounts_id_fk" TO "planned_payments_account_id_accounts_id_fk";--> statement-breakpoint
-- Every record says its currency; nothing is in euros by default any more.
ALTER TABLE "accounts" ALTER COLUMN "currency" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "transfers" ALTER COLUMN "currency" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "expense_entries" ALTER COLUMN "currency" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "planned_payments" ALTER COLUMN "currency" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "crypto_transactions" ALTER COLUMN "currency" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "deposit_transactions" ALTER COLUMN "currency" DROP DEFAULT;--> statement-breakpoint
-- The default currency is the admin's to pick. Workspaces so far had the euro always on, as
-- their default, and fetched coin prices in euros. Currencies in use stay on.
ALTER TABLE "workspaces" ADD COLUMN "default_currency" varchar(3);--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "coin_prices_currency" varchar(3);--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "exchange_rates" jsonb;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "exchange_rates_fetched_at" timestamp with time zone;--> statement-breakpoint
UPDATE "workspaces" AS "w" SET
	"enabled_currencies" = ARRAY(
		SELECT unnest(coalesce("w"."enabled_currencies", '{}'::text[]) || '{EUR}'::text[])
		UNION SELECT "currency" FROM "accounts" WHERE "workspace_id" = "w"."id"
		UNION SELECT "currency" FROM "transfers" WHERE "workspace_id" = "w"."id"
		UNION SELECT "currency" FROM "expense_entries" WHERE "workspace_id" = "w"."id"
		UNION SELECT "currency" FROM "planned_payments" WHERE "workspace_id" = "w"."id"
		UNION SELECT "currency" FROM "crypto_transactions" WHERE "workspace_id" = "w"."id"
		UNION SELECT "currency" FROM "deposit_transactions" WHERE "workspace_id" = "w"."id"
	),
	"default_currency" = 'EUR',
	"coin_prices_currency" = CASE WHEN "coin_prices" IS NULL THEN NULL ELSE 'EUR' END;--> statement-breakpoint
ALTER TABLE "workspaces" ALTER COLUMN "enabled_currencies" SET DEFAULT '{}'::text[];--> statement-breakpoint
ALTER TABLE "workspaces" ALTER COLUMN "enabled_currencies" SET NOT NULL;
