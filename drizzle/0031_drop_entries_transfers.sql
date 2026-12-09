ALTER TABLE "crypto_transactions" DROP CONSTRAINT "crypto_transactions_transfer_id_transfers_id_fk";--> statement-breakpoint
ALTER TABLE "dismissed_notifications" DROP CONSTRAINT "dismissed_notifications_entry_id_expense_entries_id_fk";--> statement-breakpoint
ALTER TABLE "etf_allocations" DROP CONSTRAINT "etf_allocations_transfer_id_transfers_id_fk";--> statement-breakpoint
DROP TABLE "expense_entries" CASCADE;--> statement-breakpoint
DROP TABLE "transfers" CASCADE;--> statement-breakpoint
ALTER TABLE "dismissed_notifications" DROP CONSTRAINT "dismissed_notifications_user_id_entry_id_pk";--> statement-breakpoint
ALTER TABLE "dismissed_notifications" ALTER COLUMN "transaction_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "dismissed_notifications" ADD CONSTRAINT "dismissed_notifications_user_id_transaction_id_pk" PRIMARY KEY("user_id","transaction_id");--> statement-breakpoint
ALTER TABLE "crypto_transactions" ADD CONSTRAINT "crypto_transactions_transfer_id_transactions_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "etf_allocations" ADD CONSTRAINT "etf_allocations_transfer_id_transactions_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transactions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dismissed_notifications" DROP COLUMN "entry_id";
