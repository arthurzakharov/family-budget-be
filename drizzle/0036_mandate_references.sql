ALTER TABLE "planned_payments" ADD COLUMN "mandate_reference" varchar(35);--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "mandate_reference" varchar(35);