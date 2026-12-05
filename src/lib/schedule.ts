/**
 * When planned payments come due. A schedule repeats every `intervalMonths`
 * months from `startDate`, on the start's day of the month, or on the month's
 * last day when that month is shorter (a payment on the 31st falls on
 * 30 April and 28 February). Dates are `YYYY-MM-DD` strings.
 */

/** How often a planned payment can repeat, in months. */
export const INTERVAL_MONTHS = [1, 3, 4, 6, 12] as const;

export type Schedule = {
  startDate: string;
  intervalMonths: number;
  /** Last day a payment may fall on; `null` means "for ever". */
  endDate: string | null;
};

const pad = (n: number) => String(n).padStart(2, "0");

/** The `n`-th date of the schedule, counting the start as 0. */
export function occurrence(
  startDate: string,
  intervalMonths: number,
  n: number,
): string {
  const [year, month, day] = startDate.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  const months = year * 12 + (month - 1) + n * intervalMonths;
  const y = Math.floor(months / 12);
  const m = (months % 12) + 1;
  // Day 0 of the next month is the last day of this one.
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${pad(m)}-${pad(Math.min(day, lastDay))}`;
}

/** The schedule's dates from `from` to `to`, both included, in order. */
export function occurrencesBetween(
  schedule: Schedule,
  from: string,
  to: string,
): string[] {
  const last =
    schedule.endDate !== null && schedule.endDate < to ? schedule.endDate : to;
  const dates: string[] = [];
  const nth = (n: number) =>
    occurrence(schedule.startDate, schedule.intervalMonths, n);
  for (let n = 0, date = nth(0); date <= last; date = nth(++n)) {
    if (date >= from) dates.push(date);
  }
  return dates;
}
