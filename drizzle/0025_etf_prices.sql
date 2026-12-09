ALTER TABLE "etf_allocations" ADD COLUMN "units" numeric(38, 18);--> statement-breakpoint
ALTER TABLE "etfs" ADD COLUMN "symbol" varchar(20);--> statement-breakpoint
ALTER TABLE "etfs" ADD COLUMN "price" numeric(38, 18);--> statement-breakpoint
ALTER TABLE "etfs" ADD COLUMN "price_currency" varchar(3);--> statement-breakpoint
ALTER TABLE "etfs" ADD COLUMN "price_fetched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "etf_allocations" ADD CONSTRAINT "etf_allocations_units_positive" CHECK ("etf_allocations"."units" IS NULL OR "etf_allocations"."units" > 0);