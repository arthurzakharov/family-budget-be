ALTER TYPE "public"."account_purpose" ADD VALUE 'crypto';--> statement-breakpoint
ALTER TABLE "crypto_transactions" ADD COLUMN "transfer_id" uuid;--> statement-breakpoint
ALTER TABLE "crypto_transactions" ADD CONSTRAINT "crypto_transactions_transfer_id_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transfers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crypto_transactions_transfer_id_idx" ON "crypto_transactions" USING btree ("transfer_id");