CREATE TABLE "planned_payment_amounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"planned_payment_id" uuid NOT NULL,
	"from_date" date NOT NULL,
	"amount_cents" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "planned_payment_amounts_amount_cents_positive" CHECK ("planned_payment_amounts"."amount_cents" > 0)
);
--> statement-breakpoint
ALTER TABLE "planned_payments" DROP CONSTRAINT "planned_payments_end_after_start";--> statement-breakpoint
ALTER TABLE "planned_payments" ALTER COLUMN "start_date" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD COLUMN "anchor_date" date NOT NULL;--> statement-breakpoint
ALTER TABLE "planned_payment_amounts" ADD CONSTRAINT "planned_payment_amounts_planned_payment_id_planned_payments_id_fk" FOREIGN KEY ("planned_payment_id") REFERENCES "public"."planned_payments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "planned_payment_amounts_payment_from_idx" ON "planned_payment_amounts" USING btree ("planned_payment_id","from_date");--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_end_after_start" CHECK ("planned_payments"."end_date" is null or "planned_payments"."start_date" is null or "planned_payments"."end_date" >= "planned_payments"."start_date");