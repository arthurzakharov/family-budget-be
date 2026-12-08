ALTER TABLE "accounts" ADD COLUMN "iban" varchar(34);--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_workspace_id_iban_idx" ON "accounts" USING btree ("workspace_id","iban");