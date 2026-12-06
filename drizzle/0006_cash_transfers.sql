ALTER TABLE "bank_transfers" DROP CONSTRAINT "bank_transfers_different_accounts";--> statement-breakpoint
ALTER TABLE "bank_transfers" ALTER COLUMN "from_account_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "bank_transfers" ALTER COLUMN "to_account_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "bank_transfers" ADD CONSTRAINT "bank_transfers_different_accounts" CHECK ("bank_transfers"."from_account_id" is distinct from "bank_transfers"."to_account_id");