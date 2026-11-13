import { isEventColor, type CalendarEvent, type EventLabel } from "./types";
import { addCalendarDays, estimatedEnd, eventTimeProblem, validCalendarDate, validClock } from "./event-time";
import { parseRecurrence, recurrenceProblem, setRecurrenceUntil } from "./recurrence";

const escapeText = (value: string) => value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const unescapeText = (value: string) => value.replace(/\\([nN,;\\])/g, (_match, character: string) => character.toLowerCase() === "n" ? "\n" : character);
export type IcalCategory = { name: string; color?: string };
const validCategoryColor = (value: unknown): value is string => isEventColor(value) || (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value));
// Split before unescaping: an escaped comma belongs to the category name.
function splitIcalTextList(raw: string): string[] {
  const result: string[] = []; let part = ""; let escaped = false;
  for (const char of raw) { if (char === "," && !escaped) { result.push(unescapeText(part)); part = ""; continue; } part += char; if (char === "\\") escaped = !escaped; else escaped = false; }
  result.push(unescapeText(part)); return result;
}
// iCalendar content lines are folded at 75 UTF-8 octets without splitting a character.
function foldLine(line: string): string {
  const encoder = new TextEncoder(); let length = 0; let output = "";
  for (const char of line) { const size = encoder.encode(char).length; if (length + size > 75) { output += "\r\n "; length = 1; } output += char; length += size; }
  return output;
}
const toIcalDate = (date: string, time: string) => `${date.replaceAll("-", "")}T${time.replace(":", "")}00`;
const toIcalDay = (date: string) => date.replaceAll("-", "");
const localParts = (date: Date, timeZone?: string) => {
  if (timeZone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date).map((part) => [part.type, part.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
  }
  return { date: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`, time: `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}` };
};

type Property = { value: string; params: string };
type ParsedDate = { date: string; time: string; allDay: boolean; instant?: number; zoned: boolean; sourceDate?: string; sourceTime?: string; sourceZone?: string };
function parseIcalDate(property?: Property, displayTimeZone?: string): ParsedDate | null {
  if (!property) return null;
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(property.value.trim());
  if (!match) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  const time = match[4] ? `${match[4]}:${match[5]}` : "09:00";
  if (!validCalendarDate(date) || !validClock(time) || (match[6] && Number(match[6]) > 59)) return null;
  if (!match[4]) return { date, time, allDay: true, zoned: false };
  const zone = /(?:^|;)TZID=(?:"([^"]+)"|([^;]+))/i.exec(property.params)?.slice(1).find(Boolean);
  if (!zone && !match[7]) return { date, time, allDay: false, zoned: false };
  const target = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] || 0));
  let instant = target;
  if (zone && !match[7]) {
    try {
      const formatter = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
      let actual = 0;
      for (let attempt = 0; attempt < 4; attempt++) {
        const parts = Object.fromEntries(formatter.formatToParts(new Date(instant)).map((part) => [part.type, part.value]));
        actual = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
        if (actual === target) break;
        instant += target - actual;
      }
      if (actual !== target) return null; // nonexistent clock time during a DST change
      // A fall-back clock time can identify two different instants. The file
      // provides no disambiguation, so avoid silently choosing either one.
      for (const delta of [-7200000, -3600000, -1800000, 1800000, 3600000, 7200000]) {
        const parts = Object.fromEntries(formatter.formatToParts(new Date(instant + delta)).map((part) => [part.type, part.value]));
        const alternative = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
        if (alternative === target) return null;
      }
    } catch { return null; }
  }
  try { return { ...localParts(new Date(instant), displayTimeZone), allDay: false, instant, zoned: true, sourceDate: date, sourceTime: time, sourceZone: match[7] ? "UTC" : zone }; } catch { return null; }
}

function durationSeconds(value: string): number | null {
  const match = /^P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/i.exec(value);
  if (!match || !match.slice(1).some(Boolean)) return null;
  return Number(match[1] || 0) * 604800 + Number(match[2] || 0) * 86400 + Number(match[3] || 0) * 3600 + Number(match[4] || 0) * 60 + Number(match[5] || 0);
}

// Require balanced components before offering a destructive replacement.
export function completeIcalendar(input: string): boolean {
  const stack: string[] = []; let calendars = 0; let ended = false;
  for (const line of input.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    const match = /^(BEGIN|END):([A-Z0-9-]+)\s*$/i.exec(line.trim());
    if (!match) { if (line.trim() && !stack.length) return false; continue; }
    const component = match[2].toUpperCase();
    if (match[1].toUpperCase() === "BEGIN") {
      if (!stack.length) { if (component !== "VCALENDAR" || ended) return false; calendars++; }
      else if (component === "VCALENDAR") return false;
      stack.push(component);
    } else {
      if (stack.pop() !== component) return false;
      if (!stack.length) ended = true;
    }
  }
  return calendars === 1 && ended && stack.length === 0;
}

export function eventsToIcal(events: CalendarEvent[], labels: EventLabel[] = []) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const utcDate = (raw?: string) => raw && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(raw) && Number.isFinite(Date.parse(raw)) ? new Date(raw).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "") : undefined;
  const body = events.map((event) => {
    const eventLabels = (event.labelIds || []).flatMap((id) => { const label = labels.find((item) => item.id === id); return label ? [label] : []; });
    const zone = event.timeZoneOptions;
    const original = zone && event.timeZoneChoice === "local" && !event.recurrenceRule && event.date === zone.local.date && event.endDate === zone.local.endDate && event.startTime === zone.local.startTime && event.endTime === zone.local.endTime;
    // Older scans retained numeric offsets in the label even before the app
    // began recording UTC instants. Those can be recovered without guessing.
    const offset = original ? /^Source time \(UTC([+-]\d{2}:?\d{2})?\)$/.exec(zone.sourceLabel)?.[1] : undefined;
    const isUtcLabel = original && zone.sourceLabel === "Source time (UTC)";
    const legacyInstant = (date: string, time: string) => { const value = Date.parse(`${date}T${time}:00${offset || "Z"}`); return Number.isFinite(value) ? new Date(value).toISOString() : undefined; };
    const utcStart = original ? utcDate(zone.utcStart || (offset || isUtcLabel ? legacyInstant(zone.source.date, zone.source.startTime) : undefined)) : undefined;
    const utcEnd = original ? utcDate(zone.utcEnd || (offset || isUtcLabel ? legacyInstant(zone.source.endDate, zone.source.endTime) : undefined)) : undefined;
    return [
    "BEGIN:VEVENT", `UID:${escapeText(event.sourceUid || `${event.id}@eventscannerplanner`)}`, `DTSTAMP:${stamp}`,
    event.allDay ? `DTSTART;VALUE=DATE:${toIcalDay(event.date)}` : `DTSTART:${utcStart && utcEnd ? utcStart : toIcalDate(event.date, event.startTime)}`,
    event.allDay ? `DTEND;VALUE=DATE:${toIcalDay(addCalendarDays(event.endDate || event.date, 1))}` : `DTEND:${utcStart && utcEnd ? utcEnd : toIcalDate(event.endDate || event.date, event.endTime)}`,
    event.recurrenceRule ? `RRULE:${parseRecurrence(event.recurrenceRule)?.until && Boolean(parseRecurrence(event.recurrenceRule)?.untilTime) === Boolean(event.allDay) ? setRecurrenceUntil(event.recurrenceRule, parseRecurrence(event.recurrenceRule)!.until!, Boolean(event.allDay)) : event.recurrenceRule}` : "",
    event.status === "cancelled" ? "STATUS:CANCELLED" : "",
    event.status === "postponed" || event.status === "rescheduled" ? `X-EVENTSCANNERPLANNER-STATUS:${event.status.toUpperCase()}` : "",
    `COLOR:${event.color}`,
    eventLabels.length ? `CATEGORIES:${eventLabels.map((label) => escapeText(label.name)).join(",")}` : "",
    eventLabels.length ? `X-EVENTSCANNERPLANNER-LABELS:${escapeText(JSON.stringify(eventLabels.map(({ name, color }) => ({ name, ...(color ? { color } : {}) }))))}` : "",
    `X-EVENTSCANNERPLANNER-COLOR:${event.color.toUpperCase()}`,
    event.locationType ? `X-EVENTSCANNERPLANNER-LOCATION-TYPE:${event.locationType.toUpperCase()}` : "",
    event.endTimeInferred ? "X-EVENTSCANNERPLANNER-END-INFERRED:TRUE" : "",
    `SUMMARY:${escapeText(event.title)}`, event.location ? `LOCATION:${escapeText(event.location)}` : "",
    event.locationUrl ? `URL:${escapeText(event.locationUrl)}` : "", event.notes ? `DESCRIPTION:${escapeText(event.notes)}` : "", "END:VEVENT",
    ].filter(Boolean).map(foldLine).join("\r\n");
  }).join("\r\n");
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//EventScannerPlanner//Calendar//EN", "CALSCALE:GREGORIAN", body, "END:VCALENDAR", ""].join("\r\n");
}

export function parseIcal(input: string, displayTimeZone?: string): { events: CalendarEvent[]; categoriesByEventId: Record<string, IcalCategory[]>; unsupported: number; invalid: number } {
  const blocks: string[][] = []; let current: string[] | null = null; let inner = 0;
  for (const line of input.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    if (line.toUpperCase() === "BEGIN:VEVENT") { current = []; inner = 0; }
    else if (line.toUpperCase() === "END:VEVENT" && current) { blocks.push(current); current = null; }
    else if (current && /^BEGIN:/i.test(line)) inner++;
    else if (current && /^END:/i.test(line)) inner--;
    else if (current && inner === 0) current.push(line);
  }
  const props = blocks.map((lines) => (name: string): Property | undefined => {
    const line = lines.find((item) => new RegExp(`^${name}(?:;|:)`, "i").test(item));
    if (!line) return undefined;
    const colon = line.indexOf(":"); return { params: line.slice(name.length, colon), value: unescapeText(line.slice(colon + 1)) };
  });
  // Exceptions change the meaning of the entire series. Do not import a
  // master while silently discarding its exceptions.
  const exceptionUids = new Set(props.filter((get) => get("RECURRENCE-ID") || get("EXDATE") || get("RDATE") || get("EXRULE")).map((get) => get("UID")?.value).filter(Boolean));
  const events: CalendarEvent[] = []; const categoriesByEventId: Record<string, IcalCategory[]> = {}; let unsupported = 0; let invalid = 0;
  for (const [blockIndex, get] of props.entries()) {
    const uid = get("UID")?.value; const start = parseIcalDate(get("DTSTART"), displayTimeZone);
    const rawRule = get("RRULE")?.value.toUpperCase();
    const recurrence = parseRecurrence(rawRule);
    if (get("RECURRENCE-ID") || get("EXDATE") || get("RDATE") || get("EXRULE") || (uid && exceptionUids.has(uid)) || (rawRule && (!recurrence || !uid || start?.zoned || (recurrence.until && Boolean(recurrence.untilTime) === Boolean(start?.allDay))))) { unsupported++; continue; }
    if (!start) { invalid++; continue; }
    const rule = rawRule || undefined;
    const endProperty = get("DTEND"); const durationProperty = get("DURATION");
    const parsedEnd = endProperty ? parseIcalDate(endProperty, displayTimeZone) : null;
    if ((endProperty && (!parsedEnd || parsedEnd.allDay !== start.allDay || parsedEnd.zoned !== start.zoned)) || (endProperty && durationProperty)) { invalid++; continue; }
    let endDate = start.date; let endTime = start.allDay ? "10:00" : estimatedEnd(start.date, start.time).endTime;
    let inferred = !start.allDay && !endProperty && !durationProperty;
    if (inferred) endDate = estimatedEnd(start.date, start.time).endDate;
    if (inferred && start.instant !== undefined) { const end = localParts(new Date(start.instant + 3600_000), displayTimeZone); endDate = end.date; endTime = end.time; }
    if (parsedEnd) { endDate = parsedEnd.allDay ? addCalendarDays(parsedEnd.date, -1) : parsedEnd.date; endTime = parsedEnd.allDay ? "10:00" : parsedEnd.time; }
    if (durationProperty) {
      const seconds = durationSeconds(durationProperty.value);
      if (!seconds || (start.allDay && seconds % 86400 !== 0)) { invalid++; continue; }
      if (start.allDay) endDate = addCalendarDays(start.date, seconds / 86400 - 1);
      else {
        const instant = start.instant ?? new Date(`${start.date}T${start.time}:00`).getTime();
        const end = localParts(new Date(instant + seconds * 1000), start.zoned ? displayTimeZone : undefined); endDate = end.date; endTime = end.time;
      }
      inferred = false;
    }
    const sourceEnd = start.sourceZone && (!parsedEnd || parsedEnd.sourceZone)
      ? parsedEnd ? { date: parsedEnd.sourceDate!, time: parsedEnd.sourceTime! } : localParts(new Date(start.instant! + (durationProperty ? durationSeconds(durationProperty.value)! * 1000 : 3600_000)), start.sourceZone)
      : undefined;
    const zoneOptions = sourceEnd && start.sourceDate && start.sourceTime && start.sourceZone ? { sourceLabel: `Source time (${start.sourceZone.replaceAll("_", " ")}${parsedEnd?.sourceZone && parsedEnd.sourceZone !== start.sourceZone ? ` to ${parsedEnd.sourceZone.replaceAll("_", " ")}` : ""})`, localLabel: `Browser time (${(displayTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone).replaceAll("_", " ")})`, source: { date: start.sourceDate, startTime: start.sourceTime, endDate: sourceEnd.date, endTime: sourceEnd.time }, local: { date: start.date, startTime: start.time, endDate, endTime }, utcStart: new Date(start.instant!).toISOString(), utcEnd: new Date(parsedEnd?.instant ?? (start.instant! + (durationProperty ? durationSeconds(durationProperty.value)! * 1000 : 3600_000))).toISOString() } : undefined;
    const ownStatus = get("X-EVENTSCANNERPLANNER-STATUS")?.value.toLowerCase();
    const ownColor = get("X-EVENTSCANNERPLANNER-COLOR")?.value.toLowerCase();
    const standardColor = get("COLOR")?.value.toLowerCase();
    const ownLocationType = get("X-EVENTSCANNERPLANNER-LOCATION-TYPE")?.value.toLowerCase();
    const event: CalendarEvent = { id: `imported-${crypto.randomUUID()}`, sourceUid: uid || undefined, title: get("SUMMARY")?.value || "Imported event", date: start.date, endDate, startTime: start.time, endTime, endTimeInferred: inferred || /^TRUE$/i.test(get("X-EVENTSCANNERPLANNER-END-INFERRED")?.value || ""), ...(zoneOptions ? { timeZoneOptions: zoneOptions, timeZoneChoice: "local" } : {}), allDay: start.allDay, location: get("LOCATION")?.value || "", locationType: ownLocationType === "physical" || ownLocationType === "online" ? ownLocationType : undefined, locationUrl: get("URL")?.value || undefined, notes: get("DESCRIPTION")?.value || "", color: isEventColor(ownColor) ? ownColor : isEventColor(standardColor) ? standardColor : "blue", recurrenceRule: rule || undefined, status: /^CANCELLED$/i.test(get("STATUS")?.value || "") ? "cancelled" : ownStatus === "postponed" || ownStatus === "rescheduled" ? ownStatus : undefined };
    if (rule && (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${start.date}T00:00:00Z`)) / 86400000 > 364) { unsupported++; continue; }
    if (eventTimeProblem(event) || recurrenceProblem(event.recurrenceRule, event.date)) { invalid++; continue; }
    const names = blocks[blockIndex].filter((line) => /^CATEGORIES(?:;|:)/i.test(line)).flatMap((line) => splitIcalTextList(line.slice(line.indexOf(":") + 1))).map((name) => name.trim()).filter((name) => name.length > 0 && name.length <= 60 && !/[\r\n]/.test(name)).slice(0, 200);
    let privateLabels: IcalCategory[] = [];
    try { const parsed: unknown = JSON.parse(get("X-EVENTSCANNERPLANNER-LABELS")?.value || "[]"); if (Array.isArray(parsed)) privateLabels = parsed.filter((item): item is IcalCategory => Boolean(item && typeof item.name === "string" && (item.color === undefined || validCategoryColor(item.color)))); } catch { /* ignore malformed optional metadata */ }
    const seen = new Set<string>();
    const categories = names.flatMap((name) => { const key = name.toLocaleLowerCase(); if (seen.has(key)) return []; seen.add(key); const color = privateLabels.find((item) => item.name.toLocaleLowerCase() === key)?.color; return [{ name, ...(color ? { color } : {}) }]; });
    if (categories.length) categoriesByEventId[event.id] = categories;
    events.push(event);
  }
  return { events, categoriesByEventId, unsupported, invalid };
}

export function icalToEvents(input: string): CalendarEvent[] { return parseIcal(input).events; }

export function canReplaceCalendar(result: ReturnType<typeof parseIcal>): boolean {
  return result.events.length > 0 && result.invalid === 0 && result.unsupported === 0;
}

export function withoutIcalDuplicates<T extends CalendarEvent>(existing: CalendarEvent[], incoming: T[]): T[] {
  const seen = new Set(existing.map((event) => `${event.sourceUid || `${event.id}@eventscannerplanner`}\u0000${event.recurrenceId || ""}`));
  return incoming.filter((event) => {
    if (!event.sourceUid) return true;
    const key = `${event.sourceUid}\u0000${event.recurrenceId || ""}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}
