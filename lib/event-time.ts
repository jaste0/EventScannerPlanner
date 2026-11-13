export function validCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [, y, m, d] = match; const year = Number(y), month = Number(m), day = Number(d);
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export const validClock = (value: string) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

export function eventTimeProblem(event: { date: string; endDate: string; allDay?: boolean; startTime: string; endTime: string }): string | undefined {
  if (!validCalendarDate(event.date) || !validCalendarDate(event.endDate)) return "Enter valid start and end dates.";
  if (event.endDate < event.date) return "The end date cannot be before the start date.";
  if (!event.allDay && (!validClock(event.startTime) || !validClock(event.endTime))) return "Enter valid start and end times.";
  if (!event.allDay && event.endDate === event.date && event.endTime <= event.startTime) return "The end time must be after the start time. For an overnight event, choose the next day as the end date.";
}

export function addCalendarDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const result = new Date(Date.UTC(year, month - 1, day + days));
  return `${result.getUTCFullYear()}-${String(result.getUTCMonth() + 1).padStart(2, "0")}-${String(result.getUTCDate()).padStart(2, "0")}`;
}

export function estimatedEnd(date: string, time: string) {
  const [hour, minute] = time.split(":").map(Number);
  return { endDate: hour === 23 ? addCalendarDays(date, 1) : date, endTime: `${String((hour + 1) % 24).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
}

// Keep the opposite edge valid after a deliberate edit, but leave incomplete
// inputs alone while the browser is still letting the user type.
export function adjustEventRange<T extends { date: string; endDate: string; startTime: string; endTime: string; allDay?: boolean }>(event: T, field: "date" | "endDate" | "startTime" | "endTime"): T {
  if (!validCalendarDate(event.date) || !validCalendarDate(event.endDate)) return event;
  const forward = field === "date" || field === "startTime";
  let next = { ...event };
  if (next.endDate < next.date) next = forward ? { ...next, endDate: next.date } : { ...next, date: next.endDate };
  if (next.allDay || !validClock(next.startTime) || !validClock(next.endTime) || next.date !== next.endDate || next.endTime > next.startTime) return next;
  if (forward) {
    const end = estimatedEnd(next.date, next.startTime);
    return validCalendarDate(end.endDate) ? { ...next, ...end } : next;
  }
  const [hour, minute] = next.endTime.split(":").map(Number);
  const date = hour === 0 ? addCalendarDays(next.endDate, -1) : next.endDate;
  return validCalendarDate(date) ? { ...next, date, startTime: `${String((hour + 23) % 24).padStart(2, "0")}:${String(minute).padStart(2, "0")}` } : next;
}

// Structured timestamps with an explicit offset describe an instant, so show
// them in the browser's time zone instead of copying the source's clock time.
export function isoInTimeZone(raw: string, timeZone?: string): { date: string; time: string; allDay: false } | null {
  if (!timeZone || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return null;
  const instant = new Date(raw);
  if (Number.isNaN(instant.getTime())) return null;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(instant).map((part) => [part.type, part.value]));
    const date = `${parts.year}-${parts.month}-${parts.day}`; const time = `${parts.hour}:${parts.minute}`;
    return validCalendarDate(date) && validClock(time) ? { date, time, allDay: false } : null;
  } catch { return null; }
}

export type TimeZoneInterpretation = { date: string; endDate: string; startTime: string; endTime: string };
export type TimeZoneOptions = { sourceLabel: string; localLabel: string; source: TimeZoneInterpretation; local: TimeZoneInterpretation; utcStart?: string; utcEnd?: string };

// Require offsets on all supplied timestamps. Never infer a zone from a venue,
// page-wide label, or an abbreviation belonging to another event.
export function timeZoneOptions(start: string, end: string, timeZone?: string): TimeZoneOptions | undefined {
  if (!timeZone) return;
  const sourceStart = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(start);
  const sourceEnd = end && /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(end);
  const localStart = isoInTimeZone(start, timeZone); const localEnd = end ? isoInTimeZone(end, timeZone) : null;
  if (!sourceStart || (end && !sourceEnd) || !localStart || (end && !localEnd) || !validCalendarDate(sourceStart[1]) || !validClock(sourceStart[2]) || (sourceEnd && (!validCalendarDate(sourceEnd[1]) || !validClock(sourceEnd[2])))) return;
  const sourceEstimated = estimatedEnd(sourceStart[1], sourceStart[2]);
  const localHourLater = isoInTimeZone(new Date(new Date(start).getTime() + 3600_000).toISOString(), timeZone);
  const localEstimated = localHourLater ? { endDate: localHourLater.date, endTime: localHourLater.time } : estimatedEnd(localStart.date, localStart.time);
  const formatZone = (value: string) => value.toUpperCase() === "Z" ? "UTC" : `UTC${value}`;
  return {
    sourceLabel: `Source time (${formatZone(sourceStart[3])}${sourceEnd && sourceEnd[3] !== sourceStart[3] ? ` to ${formatZone(sourceEnd[3])}` : ""})`,
    localLabel: `Browser time (${timeZone.replaceAll("_", " ")})`,
    utcStart: new Date(start).toISOString(),
    utcEnd: (end ? new Date(end) : new Date(new Date(start).getTime() + 3600_000)).toISOString(),
    source: { date: sourceStart[1], startTime: sourceStart[2], endDate: sourceEnd ? sourceEnd[1] : sourceEstimated.endDate, endTime: sourceEnd ? sourceEnd[2] : sourceEstimated.endTime },
    local: { date: localStart.date, startTime: localStart.time, endDate: localEnd ? localEnd.date : localEstimated.endDate, endTime: localEnd ? localEnd.time : localEstimated.endTime },
  };
}
