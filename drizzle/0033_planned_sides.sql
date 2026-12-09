ALTER TABLE "planned_payments" ALTER COLUMN "category_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD COLUMN "from_account_id" uuid;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD COLUMN "from_purpose" "account_purpose";--> statement-breakpoint
ALTER TABLE "planned_payments" ADD COLUMN "to_account_id" uuid;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD COLUMN "to_purpose" "account_purpose";--> statement-breakpoint
ALTER TABLE "planned_payments" ADD COLUMN "place_id" uuid;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD COLUMN "kind" "transaction_kind" GENERATED ALWAYS AS (case when from_account_id is null then 'income'::transaction_kind when to_account_id is null then 'expense'::transaction_kind else 'transfer'::transaction_kind end) STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_from_account_id_accounts_id_fk" FOREIGN KEY ("from_account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_to_account_id_accounts_id_fk" FOREIGN KEY ("to_account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_place_id_places_id_fk" FOREIGN KEY ("place_id") REFERENCES "public"."places"("id") ON DELETE set null ON UPDATE no action;