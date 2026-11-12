import type { CalendarEvent } from "./types";
import { addCalendarDays, validCalendarDate } from "./event-time";

const weekdayCodes = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const dayNumber = (date: string) => Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000);
function shift(date: string, time: string, minutes: number) {
  const [hour, minute] = time.split(":").map(Number);
  const total = hour * 60 + minute + minutes;
  const delta = Math.floor(total / 1440);
  const clock = ((total % 1440) + 1440) % 1440;
  return { date: addCalendarDays(date, delta), time: `${String(Math.floor(clock / 60)).padStart(2, "0")}:${String(clock % 60).padStart(2, "0")}` };
}

// This is a temporary wall-clock offset, not a time-zone conversion. Keep the
// original event untouched so editing and export always use the saved values.
export function displayOccurrence(event: CalendarEvent, startDate: string, minutes: number): CalendarEvent {
  if (event.allDay) return { ...event, date: startDate, endDate: addCalendarDays(startDate, dayNumber(event.endDate || event.date) - dayNumber(event.date)) };
  const endDate = addCalendarDays(startDate, dayNumber(event.endDate || event.date) - dayNumber(event.date));
  const start = shift(startDate, event.startTime, minutes); const end = shift(endDate, event.endTime, minutes);
  return { ...event, date: start.date, startTime: start.time, endDate: end.date, endTime: end.time };
}

export function displayEventsForDay(events: CalendarEvent[], day: string, minutes: number): CalendarEvent[] {
  if (!validCalendarDate(day)) return [];
  const result: CalendarEvent[] = [];
  for (const event of events) {
    if (!validCalendarDate(event.date) || !validCalendarDate(event.endDate || event.date)) continue;
    const possibleStarts = [event.date];
    const weekday = event.recurrenceRule?.match(/(?:^|;)BYDAY=(SU|MO|TU|WE|TH|FR|SA)(?:;|$)/i)?.[1]?.toUpperCase();
    if (weekday && /(?:^|;)FREQ=WEEKLY(?:;|$)/i.test(event.recurrenceRule || "")) {
      const durationDays = Math.max(0, dayNumber(event.endDate || event.date) - dayNumber(event.date));
      // Display offsets are bounded to 28 hours. Look behind for multi-day
      // occurrences and forward for an occurrence shifted to the prior day.
      for (let delta = -Math.min(durationDays + 2, 366); delta <= 2; delta++) {
        const candidate = addCalendarDays(day, delta);
        if (validCalendarDate(candidate) && candidate > event.date && weekdayCodes[new Date(`${candidate}T00:00:00Z`).getUTCDay()] === weekday) possibleStarts.push(candidate);
      }
    }
    for (const start of possibleStarts) {
      const displayed = displayOccurrence(event, start, minutes);
      if (displayed.date <= day && displayed.endDate >= day && !(!displayed.allDay && displayed.date < day && displayed.endDate === day && displayed.endTime === "00:00")) result.push({ ...displayed, date: day });
    }
  }
  return result;
}

// Return the next occurrence of each event, including an occurrence already
// spanning today. Calculate weekly dates directly rather than scanning years.
export function upcomingEvents(events: CalendarEvent[], today: string, minutes: number, limit = 3): CalendarEvent[] {
  if (!validCalendarDate(today)) return [];
  const results: CalendarEvent[] = [];
  for (const event of events) {
    if (!validCalendarDate(event.date) || !validCalendarDate(event.endDate || event.date)) continue;
    const starts = [event.date];
    const weekday = event.recurrenceRule?.match(/(?:^|;)BYDAY=(SU|MO|TU|WE|TH|FR|SA)(?:;|$)/i)?.[1]?.toUpperCase();
    if (weekday && /(?:^|;)FREQ=WEEKLY(?:;|$)/i.test(event.recurrenceRule || "")) {
      const dayIndex = weekdayCodes.indexOf(weekday);
      const originalDay = new Date(`${event.date}T00:00:00Z`).getUTCDay();
      const firstDelta = (dayIndex - originalDay + 7) % 7 || 7;
      const duration = Math.max(0, dayNumber(event.endDate || event.date) - dayNumber(event.date));
      const earliest = dayNumber(today) - duration - 2;
      const weeks = Math.max(0, Math.floor((earliest - dayNumber(event.date) - firstDelta) / 7));
      for (let i = 0; i < 3; i++) {
        const candidate = addCalendarDays(event.date, firstDelta + (weeks + i) * 7);
        if (validCalendarDate(candidate)) starts.push(candidate);
      }
    }
    const next = starts.map((start) => displayOccurrence(event, start, minutes)).filter((item) => item.endDate > today || (item.endDate === today && (item.allDay || item.date === today || item.endTime !== "00:00"))).sort((a, b) => `${a.date}${a.startTime}`.localeCompare(`${b.date}${b.startTime}`))[0];
    if (next) results.push(next);
  }
  return results.sort((a, b) => `${a.date < today ? today : a.date}${a.startTime}`.localeCompare(`${b.date < today ? today : b.date}${b.startTime}`)).slice(0, limit);
}

export function formatDisplayOffset(minutes: number): string {
  if (!minutes) return "No shift";
  return `${minutes > 0 ? "+" : "−"}${Math.floor(Math.abs(minutes) / 60)}h ${String(Math.abs(minutes) % 60).padStart(2, "0")}m`;
}
