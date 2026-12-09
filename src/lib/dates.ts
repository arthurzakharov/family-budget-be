/**
 * Dates are plain `YYYY-MM-DD` strings everywhere, so they compare and sort
 * as text.
 */

/** The day after `date`. */
export function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** The day `days` before `date`. */
export function daysBefore(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/**
 * A moment as stored for an entry, `YYYY-MM-DD HH:MM:SS`: the day at `time`
 * (`HH:MM`), or at noon when the exact time is not known.
 */
export function momentOf(date: string, time: string | null): string {
  return `${date} ${time ?? "12:00"}:00`;
}

/** The server's local date as `YYYY-MM-DD`. */
export function today(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}
