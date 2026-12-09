ALTER TABLE "expense_entries" ADD COLUMN "pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "pending" boolean DEFAULT false NOT NULL;