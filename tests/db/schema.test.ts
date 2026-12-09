import { describe, expect, test } from "bun:test";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as schema from "@/db/schema";

const tables: PgTable[] = Object.values(schema).flatMap((value) =>
  value instanceof PgTable ? [value] : [],
);

/** `table.column -> table.column` for every foreign key. */
function foreignKeys(): string[] {
  return tables.flatMap((table) => {
    const config = getTableConfig(table);
    return config.foreignKeys.map((fk) => {
      const { columns, foreignTable, foreignColumns } = fk.reference();
      return `${config.name}.${columns[0]!.name} -> ${getTableConfig(foreignTable).name}.${foreignColumns[0]!.name} (${fk.onDelete})`;
    });
  });
}

describe("schema", () => {
  test("every record belongs to a workspace, and records outlive their user", () => {
    expect(foreignKeys().toSorted()).toEqual([
      "account_icons.accountId -> accounts.id (cascade)",
      "accounts.workspaceId -> workspaces.id (cascade)",
      "crypto_transactions.groupId -> groups.id (restrict)",
      "crypto_transactions.transferId -> transactions.id (set null)",
      "crypto_transactions.userId -> users.id (set null)",
      "crypto_transactions.workspaceId -> workspaces.id (cascade)",
      "deposit_rates.userId -> users.id (set null)",
      "deposit_rates.workspaceId -> workspaces.id (cascade)",
      "etf_allocations.etfId -> etfs.id (restrict)",
      "etf_allocations.transferId -> transactions.id (cascade)",
      "etfs.workspaceId -> workspaces.id (cascade)",
      "expense_categories.workspaceId -> workspaces.id (cascade)",
      "groups.workspaceId -> workspaces.id (cascade)",
      "places.workspaceId -> workspaces.id (cascade)",
      "planned_payment_amounts.plannedPaymentId -> planned_payments.id (cascade)",
      "planned_payments.fromAccountId -> accounts.id (restrict)",
      "planned_payments.groupId -> groups.id (restrict)",
      "planned_payments.placeId -> places.id (set null)",
      "planned_payments.toAccountId -> accounts.id (restrict)",
      "planned_payments.userId -> users.id (set null)",
      "planned_payments.workspaceId -> workspaces.id (cascade)",
      "savings_goals.groupId -> groups.id (cascade)",
      "savings_goals.userId -> users.id (set null)",
      "savings_goals.workspaceId -> workspaces.id (cascade)",
      "sessions.userId -> users.id (set null)",
      "sessions.workspaceId -> workspaces.id (cascade)",
      "transactions.fromAccountId -> accounts.id (restrict)",
      "transactions.groupId -> groups.id (restrict)",
      "transactions.placeId -> places.id (set null)",
      "transactions.plannedPaymentId -> planned_payments.id (set null)",
      "transactions.toAccountId -> accounts.id (restrict)",
      "transactions.userId -> users.id (set null)",
      "transactions.workspaceId -> workspaces.id (cascade)",
      "user_avatars.userId -> users.id (cascade)",
      "user_groups.groupId -> groups.id (cascade)",
      "user_groups.userId -> users.id (cascade)",
      "users.workspaceId -> workspaces.id (cascade)",
    ]);
  });
});
