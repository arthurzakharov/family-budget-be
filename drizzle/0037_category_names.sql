-- A custom category's name per language: the one typed so far goes to the language its script is in.
ALTER TABLE "expense_categories" ADD COLUMN "name_en" varchar(100);--> statement-breakpoint
ALTER TABLE "expense_categories" ADD COLUMN "name_ru" varchar(100);--> statement-breakpoint
UPDATE "expense_categories" SET "name_ru" = "name" WHERE "name" ~ '[А-Яа-яЁё]';--> statement-breakpoint
UPDATE "expense_categories" SET "name_en" = "name" WHERE "name_ru" IS NULL;--> statement-breakpoint
ALTER TABLE "expense_categories" DROP COLUMN "name";--> statement-breakpoint
ALTER TABLE "expense_categories" ADD CONSTRAINT "expense_categories_some_name" CHECK ("expense_categories"."name_en" is not null or "expense_categories"."name_ru" is not null);
