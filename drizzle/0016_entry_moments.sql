ALTER TABLE "expense_entries" ADD COLUMN "has_time" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Entries with a moment came from a statement that gave times; a missing one is taken from the other.
UPDATE "expense_entries" SET "has_time" = true WHERE "started_at" IS NOT NULL OR "completed_at" IS NOT NULL;--> statement-breakpoint
UPDATE "expense_entries" SET
  "started_at" = coalesce("started_at", "completed_at", "date" + time '12:00'),
  "completed_at" = coalesce("completed_at", "started_at", "date" + time '12:00')
WHERE "started_at" IS NULL OR "completed_at" IS NULL;--> statement-breakpoint
ALTER TABLE "expense_entries" ALTER COLUMN "started_at" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_entries" ALTER COLUMN "completed_at" SET NOT NULL;
