CREATE TYPE "public"."transfer_side" AS ENUM('bank', 'cash', 'crypto');--> statement-breakpoint
ALTER TABLE "bank_transfers" DROP CONSTRAINT "bank_transfers_different_accounts";--> statement-breakpoint
ALTER TABLE "bank_transfers" ADD COLUMN "from_side" "transfer_side";--> statement-breakpoint
ALTER TABLE "bank_transfers" ADD COLUMN "to_side" "transfer_side";--> statement-breakpoint
-- Until now a side without a bank account was cash.
UPDATE "bank_transfers" SET
  "from_side" = CASE WHEN "from_account_id" IS NULL THEN 'cash'::"transfer_side" ELSE 'bank'::"transfer_side" END,
  "to_side" = CASE WHEN "to_account_id" IS NULL THEN 'cash'::"transfer_side" ELSE 'bank'::"transfer_side" END;--> statement-breakpoint
ALTER TABLE "bank_transfers" ALTER COLUMN "from_side" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "bank_transfers" ALTER COLUMN "to_side" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "bank_transfers" ADD CONSTRAINT "bank_transfers_from_account" CHECK (("bank_transfers"."from_side" = 'bank') = ("bank_transfers"."from_account_id" is not null));--> statement-breakpoint
ALTER TABLE "bank_transfers" ADD CONSTRAINT "bank_transfers_to_account" CHECK (("bank_transfers"."to_side" = 'bank') = ("bank_transfers"."to_account_id" is not null));--> statement-breakpoint
ALTER TABLE "bank_transfers" ADD CONSTRAINT "bank_transfers_different_sides" CHECK (not ("bank_transfers"."from_side" = "bank_transfers"."to_side" and "bank_transfers"."from_account_id" is not distinct from "bank_transfers"."to_account_id"));