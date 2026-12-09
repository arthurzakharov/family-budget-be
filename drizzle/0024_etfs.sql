CREATE TABLE "etf_allocations" (
	"transfer_id" uuid NOT NULL,
	"etf_id" uuid NOT NULL,
	"amount_cents" integer NOT NULL,
	CONSTRAINT "etf_allocations_transfer_id_etf_id_pk" PRIMARY KEY("transfer_id","etf_id"),
	CONSTRAINT "etf_allocations_amount_cents_positive" CHECK ("etf_allocations"."amount_cents" > 0)
);
--> statement-breakpoint
CREATE TABLE "etfs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"isin" varchar(12) NOT NULL,
	"name" varchar(100) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "etf_allocations" ADD CONSTRAINT "etf_allocations_transfer_id_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transfers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "etf_allocations" ADD CONSTRAINT "etf_allocations_etf_id_etfs_id_fk" FOREIGN KEY ("etf_id") REFERENCES "public"."etfs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "etfs" ADD CONSTRAINT "etfs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "etf_allocations_etf_id_idx" ON "etf_allocations" USING btree ("etf_id");--> statement-breakpoint
CREATE UNIQUE INDEX "etfs_workspace_id_isin_idx" ON "etfs" USING btree ("workspace_id","isin");