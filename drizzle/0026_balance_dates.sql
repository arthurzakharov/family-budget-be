ALTER TABLE "accounts" ADD COLUMN "debit_iban" varchar(34);--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "balance_date" date;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "from_balance_date" date;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "to_balance_date" date;--> statement-breakpoint
-- Pending records already there keep counting on their day: a pending record without a balance day has not moved its balance yet.
UPDATE "expense_entries" SET "balance_date" = "date" WHERE "pending";--> statement-breakpoint
UPDATE "transfers" SET "from_balance_date" = "date", "to_balance_date" = "date" WHERE "pending";
