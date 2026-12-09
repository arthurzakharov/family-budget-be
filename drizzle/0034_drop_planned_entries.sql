-- Planned payments of the old kind (which made entries) cannot become phantoms with sides; none were in use.
DELETE FROM "planned_payments";--> statement-breakpoint
ALTER TABLE "dismissed_notifications" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "dismissed_notifications" CASCADE;--> statement-breakpoint
ALTER TABLE "planned_payments" DROP CONSTRAINT "planned_payments_account_id_accounts_id_fk";
--> statement-breakpoint
ALTER TABLE "planned_payments" DROP COLUMN "fixed_amount";--> statement-breakpoint
ALTER TABLE "planned_payments" DROP COLUMN "source";--> statement-breakpoint
ALTER TABLE "planned_payments" DROP COLUMN "account_id";--> statement-breakpoint
ALTER TABLE "planned_payments" DROP COLUMN "last_done_date";--> statement-breakpoint
ALTER TABLE "transactions" DROP COLUMN "needs_confirmation";--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_from_purpose" CHECK (("planned_payments"."from_account_id" is null) = ("planned_payments"."from_purpose" is null));--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_to_purpose" CHECK (("planned_payments"."to_account_id" is null) = ("planned_payments"."to_purpose" is null));--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_some_account" CHECK ("planned_payments"."from_account_id" is not null or "planned_payments"."to_account_id" is not null);--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_transfer_without_place" CHECK ("planned_payments"."from_account_id" is null or "planned_payments"."to_account_id" is null or ("planned_payments"."category_id" is null and "planned_payments"."place_id" is null));