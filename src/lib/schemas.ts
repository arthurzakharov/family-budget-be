/**
 * Zod schemas for request bodies. Every message is a translation key the
 * frontend shows; the first issue's message becomes `ErrorResponse.code`.
 */
import { z } from "zod";
import { CURRENCIES } from "@/lib/currencies";

export const MIN_PASSWORD_LENGTH = 6;

export const email = z
  .email({ error: "errors.email" })
  .max(254, { error: "errors.email" })
  .transform((value) => value.toLowerCase());

export const password = z
  .string({ error: "errors.password" })
  .min(MIN_PASSWORD_LENGTH, { error: "errors.password" })
  .max(200, { error: "errors.password" });

export const name = z
  .string({ error: "errors.name" })
  .trim()
  .min(1, { error: "errors.name" })
  .max(100, { error: "errors.name" });

/** A day as `YYYY-MM-DD`. */
export const date = (error = "errors.date"): z.ZodISODate =>
  z.iso.date({ error });

export const groupId = z.uuid({ error: "errors.group" });

/** Whom the admin adds or moves a record to; ignored for everyone else. */
export const recordUserId = z
  .uuid({ error: "errors.user" })
  .nullish()
  .transform((value) => value ?? undefined);

/** Positive whole cents that fit the database's `integer`. */
export const amountCents = z
  .number({ error: "errors.amount" })
  .int({ error: "errors.amount" })
  .positive({ error: "errors.amount" })
  .max(2_147_483_647, { error: "errors.amount" });

/** Positive, finite and within what `numeric(38, 18)` stores. */
export const positiveDecimal = (error: string): z.ZodNumber =>
  z.number({ error }).positive({ error }).max(1e19, { error });

/** Zero or positive, finite and within what `numeric(38, 18)` stores. */
export const nonNegativeDecimal = (error: string): z.ZodNumber =>
  z.number({ error }).min(0, { error }).max(1e19, { error });

/** Where money came from or went to; the bank account unless given. */
export const moneySource = z
  .enum(["bank", "cash"], { error: "errors.moneySource" })
  .default("bank");

/** A bank account's id; required for bank money (see `withBankAccount`). */
export const bankAccountId = z
  .uuid({ error: "errors.bankAccount" })
  .nullish()
  .transform((value) => value ?? null);

/**
 * Checks a body's `source` and `bankAccountId` together: bank money needs a
 * bank account (400 `errors.bankAccount` at `path`), any other source never
 * keeps one.
 */
export function withBankAccount<
  T extends { source: string; bankAccountId: string | null },
>(value: T, ctx: z.RefinementCtx<unknown>, path = "bankAccountId"): T {
  if (value.source === "bank" && value.bankAccountId === null) {
    ctx.addIssue({
      code: "custom",
      message: "errors.bankAccount",
      path: [path],
    });
  }
  return value.source === "bank" ? value : { ...value, bankAccountId: null };
}

/** A record's currency; left out, bank money takes its account's and cash the default. */
export const currency = z
  .enum(CURRENCIES, { error: "errors.currency" })
  .optional();

/** Free text on a record; empty unless given. */
export const note = z
  .string({ error: "errors.note" })
  .trim()
  .max(200, { error: "errors.note" })
  .default("");

/** A month as `YYYY-MM`. */
export const month = z
  .string({ error: "errors.month" })
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, { error: "errors.month" });
