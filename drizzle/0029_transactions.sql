CREATE TYPE "public"."transaction_kind" AS ENUM('expense', 'income', 'transfer');--> statement-breakpoint
CREATE TABLE "transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid,
	"group_id" uuid NOT NULL,
	"date" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" "transaction_kind" GENERATED ALWAYS AS (case when from_account_id is null then 'income'::transaction_kind when to_account_id is null then 'expense'::transaction_kind else 'transfer'::transaction_kind end) STORED NOT NULL,
	"from_account_id" uuid,
	"from_purpose" "account_purpose",
	"to_account_id" uuid,
	"to_purpose" "account_purpose",
	"amount_cents" integer NOT NULL,
	"currency" varchar(3) NOT NULL,
	"note" varchar(200) DEFAULT '' NOT NULL,
	"category_id" varchar(64),
	"place_id" uuid,
	"planned_payment_id" uuid,
	"needs_confirmation" boolean DEFAULT false NOT NULL,
	"import_key" varchar(64),
	"started_at" timestamp NOT NULL,
	"completed_at" timestamp NOT NULL,
	"has_time" boolean DEFAULT false NOT NULL,
	"pending" boolean DEFAULT false NOT NULL,
	"from_balance_date" date,
	"to_balance_date" date,
	CONSTRAINT "transactions_amount_cents_positive" CHECK ("transactions"."amount_cents" > 0),
	CONSTRAINT "transactions_from_purpose" CHECK (("transactions"."from_account_id" is null) = ("transactions"."from_purpose" is null)),
	CONSTRAINT "transactions_to_purpose" CHECK (("transactions"."to_account_id" is null) = ("transactions"."to_purpose" is null)),
	CONSTRAINT "transactions_some_account" CHECK ("transactions"."from_account_id" is not null or "transactions"."to_account_id" is not null),
	CONSTRAINT "transactions_different_sides" CHECK (not ("transactions"."from_account_id" is not distinct from "transactions"."to_account_id" and "transactions"."from_purpose" is not distinct from "transactions"."to_purpose")),
	CONSTRAINT "transactions_transfer_without_place" CHECK ("transactions"."from_account_id" is null or "transactions"."to_account_id" is null or ("transactions"."category_id" is null and "transactions"."place_id" is null))
);
--> statement-breakpoint
ALTER TABLE "dismissed_notifications" ADD COLUMN "transaction_id" uuid;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_from_account_id_accounts_id_fk" FOREIGN KEY ("from_account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_to_account_id_accounts_id_fk" FOREIGN KEY ("to_account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_place_id_places_id_fk" FOREIGN KEY ("place_id") REFERENCES "public"."places"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_planned_payment_id_planned_payments_id_fk" FOREIGN KEY ("planned_payment_id") REFERENCES "public"."planned_payments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "transactions_workspace_id_date_idx" ON "transactions" USING btree ("workspace_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "transactions_planned_payment_id_date_idx" ON "transactions" USING btree ("planned_payment_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "transactions_workspace_id_import_key_idx" ON "transactions" USING btree ("workspace_id","import_key");--> statement-breakpoint
ALTER TABLE "dismissed_notifications" ADD CONSTRAINT "dismissed_notifications_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE cascade ON UPDATE no action;