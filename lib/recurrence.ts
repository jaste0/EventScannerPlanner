import { addCalendarDays, validCalendarDate } from "./event-time";

export const weekdays = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const numberOfDay = (date: string) => Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000);
export function parseRecurrence(raw?: string) {
  if (!raw) return null;
  const entries = raw.toUpperCase().split(";").map((part) => part.split("="));
  if (entries.some((part) => part.length !== 2) || new Set(entries.map((part) => part[0])).size !== entries.length) return null;
  const parts = Object.fromEntries(entries);
  if (Object.keys(parts).some((key) => !["FREQ", "INTERVAL", "BYDAY", "UNTIL"].includes(key)) || !["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(parts.FREQ) || (parts.INTERVAL && !["1", "2"].includes(parts.INTERVAL)) || (parts.INTERVAL === "2" && parts.FREQ !== "WEEKLY") || (parts.BYDAY && (parts.FREQ !== "WEEKLY" || !weekdays.includes(parts.BYDAY)))) return null;
  let until: string | undefined; let untilTime: string | undefined;
  if (parts.UNTIL) {
    const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?$/.exec(parts.UNTIL);
    if (!match) return null;
    until = `${match[1]}-${match[2]}-${match[3]}`;
    if (!validCalendarDate(until) || (match[4] && (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59))) return null;
    if (match[4]) untilTime = `${match[4]}:${match[5]}:${match[6]}`;
  }
  return { freq: parts.FREQ, interval: Number(parts.INTERVAL || 1), byday: parts.BYDAY as string | undefined, until, untilTime };
}

export function setRecurrenceUntil(rule: string, until: string, allDay: boolean) {
  const base = rule.split(";").filter((part) => !part.startsWith("UNTIL=")).join(";");
  return validCalendarDate(until) ? `${base};UNTIL=${until.replaceAll("-", "")}${allDay ? "" : "T235959"}` : base;
}

export function recurrenceProblem(rule: string | undefined, date: string, endDate?: string): string | undefined {
  if (!rule) return;
  const recurrence = parseRecurrence(rule);
  if (!recurrence) return "This repeat pattern is not supported.";
  if (recurrence.until && recurrence.until < date) return "The repeat end date cannot be before the event start date.";
  if (endDate && validCalendarDate(date) && validCalendarDate(endDate) && numberOfDay(endDate) - numberOfDay(date) > 364) return "A repeating event cannot last more than 365 days per occurrence.";
}

export function occursOn(start: string, startTime: string, rule: string, day: string): boolean {
  const parsed = parseRecurrence(rule);
  if (!parsed || !validCalendarDate(start) || !validCalendarDate(day) || day < start) return false;
  if (parsed.until && (day > parsed.until || (day === parsed.until && parsed.untilTime && `${startTime}:00` > parsed.untilTime))) return false;
  if (day === start) return true;
  const difference = numberOfDay(day) - numberOfDay(start);
  if (parsed.freq === "DAILY") return difference % parsed.interval === 0;
  if (parsed.freq === "WEEKLY") {
    const startWeekday = new Date(`${start}T00:00:00Z`).getUTCDay();
    const weekday = weekdays.indexOf(parsed.byday || weekdays[startWeekday]);
    const first = addCalendarDays(start, (weekday - startWeekday + 7) % 7);
    const delta = numberOfDay(day) - numberOfDay(first);
    return delta >= 0 && delta % (7 * parsed.interval) === 0;
  }
  const [sy, sm, sd] = start.split("-").map(Number), [y, m, d] = day.split("-").map(Number);
  if (parsed.freq === "MONTHLY") return d === sd && ((y - sy) * 12 + m - sm) % parsed.interval === 0;
  return m === sm && d === sd && (y - sy) % parsed.interval === 0;
}
