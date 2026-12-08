const IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;

/**
 * An IBAN in its electronic form (no spaces, upper case), or `null` when
 * `text` is not one: wrong shape or check digits (ISO 13616, mod 97).
 */
export function toIban(text: string | null | undefined): string | null {
  const iban = (text ?? "").replace(/\s+/g, "").toUpperCase();
  if (!IBAN.test(iban)) return null;
  // The country and check digits go to the end; letters count as 10–35.
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) =>
    String(c.charCodeAt(0) - 55),
  );
  let rest = 0;
  for (const digit of digits) rest = (rest * 10 + Number(digit)) % 97;
  return rest === 1 ? iban : null;
}
