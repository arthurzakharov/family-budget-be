const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;

/**
 * An ISIN (a fund's or share's id, e.g. `IE00B4L5Y983`) without spaces, in
 * upper case, or `null` when `text` is not one: wrong shape or check digit
 * (ISO 6166: letters count as 10–35, then the Luhn sum).
 */
export function toIsin(text: string): string | null {
  const isin = text.replace(/\s+/g, "").toUpperCase();
  if (!ISIN.test(isin)) return null;
  const digits = isin.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let sum = 0;
  // From the right, every second digit is doubled (its digits summed).
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0 ? isin : null;
}
