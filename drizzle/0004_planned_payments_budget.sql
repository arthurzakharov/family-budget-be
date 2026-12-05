CREATE TYPE "public"."money_source" AS ENUM('bank', 'cash');--> statement-breakpoint
CREATE TABLE "dismissed_notifications" (
	"user_id" uuid NOT NULL,
	"entry_id" uuid NOT NULL,
	CONSTRAINT "dismissed_notifications_user_id_entry_id_pk" PRIMARY KEY("user_id","entry_id")
);
--> statement-breakpoint
CREATE TABLE "planned_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid,
	"group_id" uuid NOT NULL,
	"category_id" varchar(64) NOT NULL,
	"amount_cents" integer NOT NULL,
	"fixed_amount" boolean NOT NULL,
	"source" "money_source" NOT NULL,
	"note" varchar(200) DEFAULT '' NOT NULL,
	"start_date" date NOT NULL,
	"interval_months" integer NOT NULL,
	"end_date" date,
	"last_done_date" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "planned_payments_amount_cents_positive" CHECK ("planned_payments"."amount_cents" > 0),
	CONSTRAINT "planned_payments_interval_months" CHECK ("planned_payments"."interval_months" in (1, 3, 4, 6, 12)),
	CONSTRAINT "planned_payments_end_after_start" CHECK ("planned_payments"."end_date" is null or "planned_payments"."end_date" >= "planned_payments"."start_date")
);
--> statement-breakpoint
CREATE TABLE "savings_goals" (
	"workspace_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"month" varchar(7) NOT NULL,
	"amount_cents" integer NOT NULL,
	"user_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "savings_goals_group_id_month_pk" PRIMARY KEY("group_id","month"),
	CONSTRAINT "savings_goals_amount_cents_non_negative" CHECK ("savings_goals"."amount_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "source" "money_source" DEFAULT 'bank' NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "planned_payment_id" uuid;--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "needs_confirmation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "dismissed_notifications" ADD CONSTRAINT "dismissed_notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dismissed_notifications" ADD CONSTRAINT "dismissed_notifications_entry_id_expense_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."expense_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "planned_payments" ADD CONSTRAINT "planned_payments_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD CONSTRAINT "savings_goals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD CONSTRAINT "savings_goals_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_goals" ADD CONSTRAINT "savings_goals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "planned_payments_workspace_id_idx" ON "planned_payments" USING btree ("workspace_id");--> statement-breakpoint
ALTER TABLE "expense_entries" ADD CONSTRAINT "expense_entries_planned_payment_id_planned_payments_id_fk" FOREIGN KEY ("planned_payment_id") REFERENCES "public"."planned_payments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "expense_entries_planned_payment_id_date_idx" ON "expense_entries" USING btree ("planned_payment_id","date");