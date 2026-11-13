import type { CalendarEvent } from "./types";
import { addCalendarDays, validCalendarDate } from "./event-time";
import { occursOn, parseRecurrence } from "./recurrence";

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
    const recurrence = parseRecurrence(event.recurrenceRule);
    if (recurrence) {
      const durationDays = Math.max(0, dayNumber(event.endDate || event.date) - dayNumber(event.date));
      // Display offsets are bounded to 28 hours. Look behind for multi-day
      // occurrences and forward for an occurrence shifted to the prior day.
      for (let delta = -Math.min(durationDays + 2, 366); delta <= 2; delta++) {
        const candidate = addCalendarDays(day, delta);
        if (validCalendarDate(candidate) && candidate > event.date && occursOn(event.date, event.startTime, event.recurrenceRule!, candidate)) possibleStarts.push(candidate);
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
    const recurrence = parseRecurrence(event.recurrenceRule);
    if (recurrence) {
      const duration = Math.max(0, dayNumber(event.endDate || event.date) - dayNumber(event.date));
      // At most four years are needed to reach the next leap-day occurrence.
      for (let delta = -Math.min(duration + 2, 366); delta <= 1465; delta++) {
        const candidate = addCalendarDays(today, delta);
        if (recurrence.until && candidate > recurrence.until) break;
        if (validCalendarDate(candidate) && candidate > event.date && occursOn(event.date, event.startTime, event.recurrenceRule!, candidate)) {
          const displayed = displayOccurrence(event, candidate, minutes);
          if (displayed.endDate > today || (displayed.endDate === today && (displayed.allDay || displayed.date === today || displayed.endTime !== "00:00"))) { starts.push(candidate); break; }
        }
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
