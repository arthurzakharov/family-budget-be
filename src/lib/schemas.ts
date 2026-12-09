/**
 * Zod schemas for request bodies. Every message is a translation key the
 * frontend shows; the first issue's message becomes `ErrorResponse.code`.
 */
import { z } from "zod";
import { CURRENCIES } from "@/lib/currencies";
import { toIban } from "@/lib/iban";
import { toIsin } from "@/lib/isin";

export const MIN_PASSWORD_LENGTH = 6;

export const email = z
  .email({ error: "errors.email" })
  .max(254, { error: "errors.email" })
  .transform((value) => value.toLowerCase());

/**
 * An account's IBAN, spaces and case not mattering; `null` or `""` for none.
 * Becomes the electronic form (see `toIban`).
 */
export const iban = z
  .string({ error: "errors.iban" })
  .nullable()
  .transform((value, ctx) => {
    if (value === null || value.trim() === "") return null;
    const valid = toIban(value);
    if (valid === null)
      ctx.addIssue({ code: "custom", message: "errors.iban" });
    return valid;
  });

/** A fund's ISIN, spaces and case not mattering (see `toIsin`). */
export const isin = z
  .string({ error: "errors.isin" })
  .transform((value, ctx) => {
    const valid = toIsin(value);
    if (valid === null) {
      ctx.addIssue({ code: "custom", message: "errors.isin" });
      return z.NEVER;
    }
    return valid;
  });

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

/** A time of day to the minute, `HH:MM` (24 hours). */
export const time = z
  .string({ error: "errors.time" })
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, { error: "errors.time" });

export const groupId = z.uuid({ error: "errors.group" });

/** Whom the admin adds or moves a record to; ignored for everyone else. */
export const recordUserId = z
  .uuid({ error: "errors.user" })
  .nullish()
  .transform((value) => value ?? undefined);

/** Positive whole cents that fit the database's `integer`. */
/** An account's opening balance in cents: a whole number, negative when overdrawn. */
export const balanceCents = z
  .number({ error: "errors.openingBalance" })
  .int({ error: "errors.openingBalance" })
  .min(-2_147_483_648, { error: "errors.openingBalance" })
  .max(2_147_483_647, { error: "errors.openingBalance" });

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

/** The account of an entry's or planned payment's money, bank or cash. */
export const accountId = z.uuid({ error: "errors.account" });

/** An account's id on a transaction side; `null` (left out) is the outside world (a place). */
export const sideAccountId = z
  .uuid({ error: "errors.account" })
  .nullish()
  .transform((value) => value ?? null);

/** A record's currency; left out, it is its account's, or the default without one. */
export const currency = z
  .enum(CURRENCIES, { error: "errors.currency" })
  .optional();

/** Free text on a record; empty unless given. */
export const note = z
  .string({ error: "errors.note" })
  .trim()
  .max(200, { error: "errors.note" })
  .default("");

/** The name of an entry's place (see `places`); empty, meaning none, unless given. */
export const placeName = z
  .string({ error: "errors.place" })
  .trim()
  .max(100, { error: "errors.place" })
  .default("");

/** A month as `YYYY-MM`. */
export const month = z
  .string({ error: "errors.month" })
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, { error: "errors.month" });
