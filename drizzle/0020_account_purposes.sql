CREATE TYPE "public"."account_purpose" AS ENUM('current', 'deposit', 'etf');--> statement-breakpoint
ALTER TABLE "deposit_transactions" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "deposit_transactions" CASCADE;--> statement-breakpoint
ALTER TABLE "transfers" DROP CONSTRAINT "transfers_from_account";--> statement-breakpoint
ALTER TABLE "transfers" DROP CONSTRAINT "transfers_to_account";--> statement-breakpoint
ALTER TABLE "transfers" DROP CONSTRAINT "transfers_different_sides";--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "purposes" "account_purpose"[] DEFAULT '{current}'::account_purpose[] NOT NULL;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "from_purpose" "account_purpose";--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "to_purpose" "account_purpose";--> statement-breakpoint
-- Accounts so far held everyday money; crypto and the deposit had no account and become outside the books.
UPDATE "transfers" SET "from_purpose" = 'current' WHERE "from_account_id" IS NOT NULL;--> statement-breakpoint
UPDATE "transfers" SET "to_purpose" = 'current' WHERE "to_account_id" IS NOT NULL;--> statement-breakpoint
DELETE FROM "transfers" WHERE "from_account_id" IS NULL AND "to_account_id" IS NULL;--> statement-breakpoint
ALTER TABLE "transfers" DROP COLUMN "from_side";--> statement-breakpoint
ALTER TABLE "transfers" DROP COLUMN "to_side";--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_purposes_not_empty" CHECK (cardinality("accounts"."purposes") > 0);--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_from_purpose" CHECK (("transfers"."from_account_id" is null) = ("transfers"."from_purpose" is null));--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_to_purpose" CHECK (("transfers"."to_account_id" is null) = ("transfers"."to_purpose" is null));--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_some_account" CHECK ("transfers"."from_account_id" is not null or "transfers"."to_account_id" is not null);--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_different_sides" CHECK (not ("transfers"."from_account_id" is not distinct from "transfers"."to_account_id" and "transfers"."from_purpose" is not distinct from "transfers"."to_purpose"));--> statement-breakpoint
DROP TYPE "public"."deposit_transaction_type";--> statement-breakpoint
DROP TYPE "public"."transfer_side";