import { CalendarEvent } from "./types";

const escapeText = (value: string) => value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const unescapeText = (value: string) => value.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");

const toIcalDate = (date: string, time: string) => `${date.replaceAll("-", "")}T${time.replace(":", "")}00`;
const toIcalDay = (date: string) => date.replaceAll("-", "");
const addDays = (date: string, amount: number) => { const value = new Date(`${date}T12:00:00`); value.setDate(value.getDate() + amount); return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`; };
const fromIcalDate = (value: string) => {
  const clean = value.trim().replace(/^TZID=[^:;]+:/, "").replace(/^VALUE=DATE:/, "");
  if (/^\d{8}$/.test(clean)) return { date: `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`, time: "09:00", allDay: true };
  const date = `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`;
  const time = clean.length >= 13 ? `${clean.slice(9, 11)}:${clean.slice(11, 13)}` : "09:00";
  return { date, time, allDay: false };
};

export function eventsToIcal(events: CalendarEvent[]) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const body = events.map((event) => [
    "BEGIN:VEVENT",
    `UID:${event.id}@calendarscannerplanner`,
    `DTSTAMP:${stamp}`,
    event.allDay ? `DTSTART;VALUE=DATE:${toIcalDay(event.date)}` : `DTSTART:${toIcalDate(event.date, event.startTime)}`,
    event.allDay ? `DTEND;VALUE=DATE:${toIcalDay(addDays(event.endDate || event.date, 1))}` : `DTEND:${toIcalDate(event.endDate || event.date, event.endTime)}`,
    event.recurrenceRule ? `RRULE:${event.recurrenceRule}` : "",
    `SUMMARY:${escapeText(event.title)}`,
    event.location ? `LOCATION:${escapeText(event.location)}` : "",
    event.locationUrl ? `URL:${escapeText(event.locationUrl)}` : "",
    event.notes ? `DESCRIPTION:${escapeText(event.notes)}` : "",
    "END:VEVENT",
  ].filter(Boolean).join("\r\n")).join("\r\n");
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//CalendarScannerPlanner//Calendar//EN", "CALSCALE:GREGORIAN", body, "END:VCALENDAR", ""].join("\r\n");
}

export function icalToEvents(input: string): CalendarEvent[] {
  const unfolded = input.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const blocks: string[][] = [];
  let current: string[] | null = null;
  for (const line of unfolded) {
    if (line === "BEGIN:VEVENT") current = [];
    else if (line === "END:VEVENT" && current) { blocks.push(current); current = null; }
    else if (current) current.push(line);
  }
  return blocks.map((lines, index) => {
    const get = (name: string) => {
      const line = lines.find((item) => item.startsWith(`${name}:`) || item.startsWith(`${name};`));
      return line ? unescapeText(line.slice(line.indexOf(":") + 1)) : "";
    };
    const start = fromIcalDate(get("DTSTART"));
    const end = fromIcalDate(get("DTEND"));
    return {
      id: get("UID").split("@")[0] || `imported-${Date.now()}-${index}`,
      title: get("SUMMARY") || "Imported event",
      date: start.date,
      endDate: end.allDay ? addDays(end.date, -1) : end.date,
      startTime: start.time,
      endTime: end.time,
      allDay: start.allDay,
      location: get("LOCATION"),
      locationUrl: get("URL") || undefined,
      notes: get("DESCRIPTION"),
      color: "blue" as const,
      recurrenceRule: get("RRULE") || undefined,
    };
  });
}
