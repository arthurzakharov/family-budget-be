/**
 * Where money moves, as transactions and planned payments both say it: each
 * side is an account and one of its purposes, or (account left out) the
 * outside world. At least one side is an account, and the two differ. Income
 * and expenses (one side outside) need a category of their kind and may name
 * a place; a transfer (both sides accounts) has neither.
 */
import { z } from "zod";
import type { Db } from "@/db/client";
import { accountPurpose } from "@/db/schema";
import { assertUsableGroup } from "@/lib/access";
import { assertUsableCategory, type WorkspaceCategory } from "@/lib/categories";
import { recordCurrency } from "@/lib/currencies";
import { placeIdFor, rememberCategory } from "@/lib/places";
import type { CurrentUser } from "@/lib/sessions";
import type {
  AccountPurpose,
  CurrencyCode,
  TransactionKind,
} from "@/types/responses";

/** A side's purpose; `null` without its account (the outside world). */
export const sidePurpose = z
  .enum(accountPurpose.enumValues, { error: "errors.accountPurpose" })
  .nullish()
  .transform((value) => value ?? null);

/** Checks one side: an account needs its purpose (400 `errors.accountPurpose` at `path`); the outside world has none. */
function withPurpose(
  accountId: string | null,
  purpose: AccountPurpose | null,
  ctx: z.RefinementCtx<unknown>,
  path: string,
): AccountPurpose | null {
  if (accountId === null) return null;
  if (purpose === null) {
    ctx.addIssue({
      code: "custom",
      message: "errors.accountPurpose",
      path: [path],
    });
  }
  return purpose;
}

/** The sides as a body gives them. */
type SidesInput = {
  fromAccountId: string | null;
  fromPurpose: AccountPurpose | null;
  toAccountId: string | null;
  toPurpose: AccountPurpose | null;
  categoryId: string | null;
};

/**
 * Checks a body's sides (see the module), for a schema's `transform`, and
 * answers with it, its purposes cleared on the outside world's side, and its
 * kind.
 */
export function checkSides<T extends SidesInput>(
  t: T,
  ctx: z.RefinementCtx<unknown>,
): T & { kind: TransactionKind } {
  const fromPurpose = withPurpose(
    t.fromAccountId,
    t.fromPurpose,
    ctx,
    "fromPurpose",
  );
  const toPurpose = withPurpose(t.toAccountId, t.toPurpose, ctx, "toPurpose");
  if (t.fromAccountId === null && t.toAccountId === null) {
    ctx.addIssue({
      code: "custom",
      message: "errors.account",
      path: ["toAccountId"],
    });
  } else if (t.fromAccountId === t.toAccountId && fromPurpose === toPurpose) {
    ctx.addIssue({
      code: "custom",
      message: "errors.sameTransferSide",
      path: ["toAccountId"],
    });
  }
  const kind: TransactionKind =
    t.fromAccountId === null
      ? "income"
      : t.toAccountId === null
        ? "expense"
        : "transfer";
  if (kind !== "transfer" && t.categoryId === null) {
    ctx.addIssue({
      code: "custom",
      message: "errors.category",
      path: ["categoryId"],
    });
  }
  return { ...t, fromPurpose, toPurpose, kind };
}

/** A checked body (see `checkSides`) with its group and asked-for currency. */
type MoneyBody = SidesInput & {
  groupId: string;
  kind: TransactionKind;
  currency?: CurrencyCode | undefined;
};

/**
 * Throws unless the group, the sides' accounts and purposes and (for income
 * and expenses) the category are usable. When editing, the record's own
 * category stays allowed even if the admin has hidden it since. Answers with
 * the currency and category (`null` for a transfer).
 */
export async function resolveMoney(
  db: Db,
  user: CurrentUser,
  body: MoneyBody,
  existing?: { categoryId: string | null },
): Promise<{ currency: CurrencyCode; category: WorkspaceCategory | null }> {
  await assertUsableGroup(db, user, body.groupId);
  // Without rates yet, money cannot change currency on the way.
  const currency = await recordCurrency(db, {
    workspaceId: user.workspaceId,
    sides: [
      { accountId: body.fromAccountId, purpose: body.fromPurpose ?? "" },
      { accountId: body.toAccountId, purpose: body.toPurpose ?? "" },
    ],
    requested: body.currency,
  });
  if (body.kind === "transfer") return { currency, category: null };
  const category = await assertUsableCategory(
    db,
    user.workspaceId,
    body.categoryId!,
    existing?.categoryId,
    body.kind,
  );
  return { currency, category };
}

/**
 * The id of the place named `place`, made when new; `null` for none and for a
 * transfer (no category). A place without a category of the kind takes this one.
 */
export async function resolvePlace(
  db: Db,
  workspaceId: string,
  place: string,
  category: WorkspaceCategory | null,
): Promise<string | null> {
  if (category === null) return null;
  const placeId = await placeIdFor(db, workspaceId, place);
  if (placeId) await rememberCategory(db, placeId, category);
  return placeId;
}
