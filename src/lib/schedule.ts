/**
 * When planned payments come due. A schedule repeats every `intervalMonths`
 * months on its anchor's day of the month, or on the month's last day when
 * that month is shorter (a payment on the 31st falls on 30 April and
 * 28 February). Its periods are `intervalMonths` calendar months counted from
 * the anchor's month, before it too; it may be bounded to the periods of a
 * start and an end day. Dates are `YYYY-MM-DD` strings.
 */

/** How often a planned payment can repeat, in months. */
export const INTERVAL_MONTHS = [1, 3, 4, 6, 12] as const;

export type Schedule = {
  anchorDate: string;
  intervalMonths: number;
  /** Its first period is this day's; `null`: no start. */
  startDate: string | null;
  /** Its last period is this day's; `null` means "for ever". */
  endDate: string | null;
};

const pad = (n: number) => String(n).padStart(2, "0");

/** Months since year 0 of a `YYYY-MM-DD` date. */
const monthIndex = (date: string) =>
  Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;

/** The period `date` falls in: 0 for the anchor's, negative before it. */
export const periodOf = (
  schedule: Pick<Schedule, "anchorDate" | "intervalMonths">,
  date: string,
): number =>
  Math.floor(
    (monthIndex(date) - monthIndex(schedule.anchorDate)) /
      schedule.intervalMonths,
  );

/** Whether `date`'s period is one of the schedule's: from its start's to its end's. */
export const covers = (schedule: Schedule, date: string): boolean => {
  const period = periodOf(schedule, date);
  return (
    (schedule.startDate === null ||
      period >= periodOf(schedule, schedule.startDate)) &&
    (schedule.endDate === null ||
      period <= periodOf(schedule, schedule.endDate))
  );
};

/** The `n`-th date of the schedule, counting the anchor as 0 (negative before it). */
export function occurrence(
  anchorDate: string,
  intervalMonths: number,
  n: number,
): string {
  const [year, month, day] = anchorDate.split("-").map(Number) as [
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
  const dates: string[] = [];
  const nth = (n: number) =>
    occurrence(schedule.anchorDate, schedule.intervalMonths, n);
  for (
    let n = periodOf(schedule, from), date = nth(n);
    date <= to;
    date = nth(++n)
  ) {
    if (date >= from && covers(schedule, date)) dates.push(date);
  }
  return dates;
}
