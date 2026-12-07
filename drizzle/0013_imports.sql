-- Entries keep their direction themselves, so an imported one can wait for its category.
ALTER TABLE "expense_entries" ADD COLUMN "kind" "category_kind";--> statement-breakpoint
-- Existing entries take their category's kind: custom categories say it, built-in income ones are listed.
UPDATE "expense_entries" SET "kind" = CASE
  WHEN "category_id" IN ('salary', 'bonus', 'freelance', 'investments', 'rentalIncome', 'benefits', 'giftsReceived', 'refunds', 'otherIncome') THEN 'income'::"category_kind"
  ELSE COALESCE(
    (SELECT "kind" FROM "expense_categories" WHERE "expense_categories"."id"::text = "expense_entries"."category_id"),
    'expense'::"category_kind"
  )
END;--> statement-breakpoint
ALTER TABLE "expense_entries" ALTER COLUMN "kind" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_entries" ALTER COLUMN "category_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "import_key" varchar(64);--> statement-breakpoint
CREATE UNIQUE INDEX "expense_entries_account_id_import_key_idx" ON "expense_entries" USING btree ("account_id","import_key");
