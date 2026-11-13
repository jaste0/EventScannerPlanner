import { CalendarEvent, EventColor } from "./types";
import { load } from "cheerio";
import type { Element } from "domhandler";
import * as chrono from "chrono-node";
import { addCalendarDays, estimatedEnd, isoInTimeZone, timeZoneOptions, validCalendarDate, validClock } from "./event-time";
import { limitedCandidates, maxScanCandidates, ScanLimitError } from "./scan-limits";
import type { IcalCategory } from "./ical";

type ExtractionConfidence = "high" | "medium" | "low";
export type ExtractedFieldAlternative = { value: string; confidence: ExtractionConfidence; source?: "detail" };
type AlternativeField = "title" | "date" | "endDate" | "startTime" | "endTime" | "allDay" | "location" | "locationUrl" | "recurrenceRule" | "notes";
export type TextReviewLine = { index: number; status: "evidence" | "noise" | "neutral"; fields: string[] };
export type TextReview = { lines: TextReviewLine[] };

export type ExtractedEvent = CalendarEvent & {
  confidence: ExtractionConfidence;
  evidence: string;
  // Supporting observations are separate from merged candidates: agreement
  // on a few fields is not proof that every field describes the same event.
  supportingEvidence?: string[];
  sourceUrl: string;
  importedCategories?: IcalCategory[];
  eventPageUrl?: string;
  detailScanned?: boolean;
  explicitFields?: AlternativeField[];
  previouslyDetailScanned?: boolean;
  listingSnapshot?: ExtractedEvent;
  candidateGroupId?: string;
  alternativeReason?: string;
  fieldAlternatives?: Partial<Record<AlternativeField, ExtractedFieldAlternative[]>>;
  fieldDefaults?: Partial<Record<AlternativeField, string>>;
  // Original candidates are retained only after a safe reconciliation so the
  // review screen can restore them without trying to reverse-engineer fields.
  mergedFrom?: ExtractedEvent[];
  // Added by the local monitoring layer after a later scan matches this candidate to a prior one.
  monitorPreviousKey?: string;
};

type UnknownRecord = Record<string, unknown>;

const eventPageUrl = (raw: string, source: string) => {
  if (!raw || !/^https?:\/\//i.test(source)) return undefined;
  try {
    const url = new URL(raw, source);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    const base = new URL(source);
    url.hash = ''; base.hash = '';
    return url.href !== base.href ? url.href : undefined;
  } catch { return undefined; }
};

type LocationDetails = {
  label: string;
  type?: "physical" | "online";
  url?: string;
};

const decodeHtmlEntities = (value: string) => value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|ndash|mdash|rsquo|lsquo|hellip);/gi, (full, entity: string) => {
  const normalized = entity.toLowerCase();
  if (normalized === "amp") return "&";
  if (normalized === "lt") return "<";
  if (normalized === "gt") return ">";
  if (normalized === "quot") return '"';
  if (normalized === "apos" || normalized === "rsquo" || normalized === "lsquo") return "'";
  if (normalized === "nbsp") return " ";
  if (normalized === "ndash") return "–";
  if (normalized === "mdash") return "—";
  if (normalized === "hellip") return "…";
  const codePoint = normalized.startsWith("#x") ? Number.parseInt(normalized.slice(2), 16) : Number.parseInt(normalized.slice(1), 10);
  return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : full;
});

const asText = (value: unknown): string => {
  if (typeof value === "string") return decodeHtmlEntities(value).trim();
  if (typeof value === "number") return String(value).trim();
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join(", ");
  if (value && typeof value === "object") {
    const record = value as UnknownRecord;
    if (record.name) return asText(record.name);
    if (record.address) return asText(record.address);
    const addressParts = [record.streetAddress, record.addressLocality, record.addressRegion, record.postalCode, record.addressCountry].map(asText).filter(Boolean);
    if (addressParts.length) return addressParts.join(", ");
    if (record.url) return asText(record.url);
  }
  return "";
};

const asAddressText = (value: unknown): string => {
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  if (!value || typeof value !== "object") return "";
  const record = value as UnknownRecord;
  const parts = [record.streetAddress, record.addressLocality, record.addressRegion, record.postalCode, record.addressCountry]
    .map(asText)
    .filter(Boolean);
  return parts.join(", ");
};

const locationDetails = (value: unknown): LocationDetails => {
  if (typeof value === "string") {
    const label = value.trim();
    const isUrl = /^https?:\/\//i.test(label);
    return { label, type: isUrl ? "online" : "physical", ...(isUrl ? { url: label } : {}) };
  }
  if (!value || typeof value !== "object") return { label: "" };

  const record = value as UnknownRecord;
  const types = [record["@type"]].flatMap((item) => Array.isArray(item) ? item : [item])
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.toLowerCase());
  const url = asText(record.url || record.sameAs);
  const name = asText(record.name);
  const address = asAddressText(record.address);
  const isOnline = types.some((type) => type.includes("virtual") || type.includes("online")) || Boolean(url && !address);
  const label = isOnline ? (name || url) : [name, address].filter(Boolean).join(", ") || asText(value);
  return { label, type: label ? (isOnline ? "online" : "physical") : undefined, ...(url ? { url } : {}) };
};

const hasEventType = (value: unknown) => {
  if (!value || typeof value !== "object") return false;
  const type = (value as UnknownRecord)["@type"];
  return (Array.isArray(type) ? type : [type]).some((item) => typeof item === "string" && item.toLowerCase().endsWith("event"));
};

const findEventObjects = (value: unknown): UnknownRecord[] => {
  const result = limitedCandidates<UnknownRecord>(); const pending = [{ value, depth: 0 }]; let visited = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (++visited > 12000 || current.depth > 64) throw new ScanLimitError("Structured event data is too complex to scan safely.");
    if (!current.value || typeof current.value !== "object") continue;
    if (!Array.isArray(current.value) && hasEventType(current.value as UnknownRecord)) result.push(current.value as UnknownRecord);
    for (const child of Object.values(current.value).reverse()) pending.push({ value: child, depth: current.depth + 1 });
  }
  return result;
};

const dateParts = (raw: string, fallbackDate = new Date()) => {
  const value = raw.trim();
  const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):([\d]{2}))?/);
  if (iso) {
    const date = `${iso[1]}-${iso[2]}-${iso[3]}`; const time = iso[4] ? `${iso[4]}:${iso[5]}` : "09:00";
    return validCalendarDate(date) && validClock(time) ? { date, time, allDay: !iso[4] } : null;
  }
  const futureDate = (month: number, day: number, suppliedYear?: string) => {
    const year = suppliedYear ? Number(suppliedYear) : fallbackDate.getFullYear();
    const candidate = new Date(year, month - 1, day);
    if (candidate.getFullYear() !== year || candidate.getMonth() !== month - 1 || candidate.getDate() !== day || year < 1000 || year > 9999) return null;
    // When a listing omits its year, it normally advertises the next upcoming
    // occurrence. Never quietly turn "May 1" into a date already in the past.
    if (!suppliedYear && candidate < new Date(fallbackDate.getFullYear(), fallbackDate.getMonth(), fallbackDate.getDate())) {
      const next = new Date(year + 1, month - 1, day);
      if (next.getMonth() !== month - 1 || next.getDate() !== day) return null;
      return next;
    }
    return candidate;
  };
  const numeric = value.match(/\b(\d{1,2})[\/.\-](\d{1,2})(?:[\/.\-](\d{2,4}))?\b/);
  if (numeric) {
    const suppliedYear = numeric[3] ? String(Number(numeric[3]) < 100 ? 2000 + Number(numeric[3]) : Number(numeric[3])) : undefined;
    const candidate = futureDate(Number(numeric[1]), Number(numeric[2]), suppliedYear);
    return candidate ? { date: `${candidate.getFullYear()}-${String(candidate.getMonth() + 1).padStart(2, "0")}-${String(candidate.getDate()).padStart(2, "0")}`, time: "09:00", allDay: true } : null;
  }
  const monthName = value.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan\.?|Feb\.?|Mar\.?|Apr\.?|Jun\.?|Jul\.?|Aug\.?|Sep\.?|Sept\.?|Oct\.?|Nov\.?|Dec\.?)\s+(\d{1,2})(?:,?\s*(\d{4}))?/i);
  if (monthName) {
    const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(monthName[1].replace(".", "").slice(0, 3).toLowerCase()) + 1;
    const candidate = futureDate(month, Number(monthName[2]), monthName[3]);
    return candidate ? { date: `${candidate.getFullYear()}-${String(candidate.getMonth() + 1).padStart(2, "0")}-${String(candidate.getDate()).padStart(2, "0")}`, time: "09:00", allDay: true } : null;
  }
  return null;
};

// Chrono is a second, independently maintained date reader. We only accept
// results with an explicit day so casual phrases such as "next week" do not
// become speculative calendar events.
const chronoDateRange = (raw: string, fallbackDate = new Date()) => {
  const parsed = chrono.casual.parse(raw, fallbackDate, { forwardDate: true })
    .find((result) => result.start.isCertain("day"));
  if (!parsed) return null;
  const toIso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const start = parsed.start.date();
  const end = parsed.end?.date();
  return { date: toIso(start), endDate: end ? toIso(end) : toIso(start), source: parsed.text };
};

const timeParts = (raw: string) => {
  if (/\bnoon\b/i.test(raw)) return "12:00";
  if (/\bmidnight\b/i.test(raw)) return "00:00";
  const twelveHour = raw.match(/\b(\d{1,2})(?::(\d{2}))?\s*(A\.?M\.?|P\.?M\.?)\b/i);
  const twentyFourHour = raw.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (!twelveHour && twentyFourHour) return `${String(Number(twentyFourHour[1])).padStart(2, "0")}:${twentyFourHour[2]}`;
  if (!twelveHour) return "09:00";
  const match = twelveHour;
  let hour = Number(match[1]);
  const minute = Number(match[2] || "00");
  const period = match[3].replace(/\./g, "").toUpperCase();
  if (period === "PM" && hour < 12) hour += 12;
  if (period === "AM" && hour === 12) hour = 0;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
};

const timeMatches = (raw: string) => {
  const sharedPeriodRange = raw.match(/\b(\d{1,2})(?::(\d{2}))?\s*(?:[-‐‑‒–—―−]|to)\s*(\d{1,2})(?::(\d{2}))?\s*(A\.?M\.?|P\.?M\.?)\b/i);
  if (sharedPeriodRange) {
    let start = timeParts(`${sharedPeriodRange[1]}:${sharedPeriodRange[2] || "00"} ${sharedPeriodRange[5]}`);
    const end = timeParts(`${sharedPeriodRange[3]}:${sharedPeriodRange[4] || "00"} ${sharedPeriodRange[5]}`);
    if (start > end) { const hour = (Number(start.slice(0, 2)) + 12) % 24; start = `${String(hour).padStart(2, "0")}${start.slice(2)}`; }
    return [start, end];
  }
  return (raw.match(/\b(?:noon|midnight)\b|\b\d{1,2}(?::\d{2})?\s*(?:A\.?M\.?|P\.?M\.?)\b|\b(?:[01]?\d|2[0-3]):[0-5]\d\b/gi) || []).map(timeParts);
};
const documentTitle = (html: string) => decodeHtmlEntities(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || "Imported schedule");
const cleanVisibleText = (html: string) => {
  const $ = load(html);
  $("script, style, template").remove();
  $("br").replaceWith("\n");
  $("address, article, aside, blockquote, caption, dd, div, dt, fieldset, figcaption, footer, form, h1, h2, h3, h4, h5, h6, header, li, main, nav, ol, p, section, table, tbody, td, th, thead, tr, ul").each((_, element) => {
    $(element).before("\n").after("\n");
  });
  return decodeHtmlEntities($("body").text()).replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
};
const plainText = (value: string) => decodeHtmlEntities(value).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const escapeTextForHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const sentenceAround = (text: string, start: number, end = start) => {
  const before = text.slice(0, Math.max(0, start));
  const boundary = Math.max(before.lastIndexOf("."), before.lastIndexOf("!"), before.lastIndexOf("?"), before.lastIndexOf("\n"));
  const after = text.slice(Math.max(0, end));
  const endOffset = after.search(/[.!?](?:\s|$)|\n/);
  return plainText(text.slice(boundary >= 0 ? boundary + 1 : 0, endOffset >= 0 ? end + endOffset + 1 : text.length));
};

const nextWeekday = (weekday: string, time = "23:59") => {
  const names = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const wanted = names.indexOf(weekday.toLowerCase());
  const result = new Date();
  const [hour, minute] = time.split(":").map(Number);
  const distance = (wanted - result.getDay() + 7) % 7;
  if (distance === 0 && (result.getHours() > hour || (result.getHours() === hour && result.getMinutes() >= minute))) result.setDate(result.getDate() + 7);
  else result.setDate(result.getDate() + distance);
  return `${result.getFullYear()}-${String(result.getMonth() + 1).padStart(2, "0")}-${String(result.getDate()).padStart(2, "0")}`;
};

const defaultEndTime = (startTime: string) => {
  const [hour, minute] = startTime.split(":").map(Number);
  return `${String((hour + 1) % 24).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
};

const locationFromText = (raw: string, sourceUrl: string) => {
  const visibleUrl = raw.match(/https?:\/\/[^\s<>()]+/i)?.[0]?.replace(/[.,;)]+$/, "");
  const locationLabel = raw.match(/(?:location|venue|where|place)\s*[:\-]\s*([^|.;]{3,160})/i)?.[1]?.trim();
  if (visibleUrl && visibleUrl !== sourceUrl) return { location: locationLabel || visibleUrl, locationType: "online" as const, locationUrl: visibleUrl };
  if (locationLabel) return { location: locationLabel, locationType: "physical" as const };
  return { location: "" };
};

const dateHeadingPattern = /^(?:(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\s*,?\s*)?(?:(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\.?|Feb\.?|Mar\.?|Apr\.?|Jun\.?|Jul\.?|Aug\.?|Sep\.?|Sept\.?|Oct\.?|Nov\.?|Dec\.?)\s+\d{1,2}(?:,?\s+\d{4})?|\d{1,2}[\/.\-]\d{1,2}(?:[\/.\-]\d{2,4})?)$/i;
const dateTokenPattern = /(?:(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\s*,?\s*)?(?:(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\.?|Feb\.?|Mar\.?|Apr\.?|Jun\.?|Jul\.?|Aug\.?|Sep\.?|Sept\.?|Oct\.?|Nov\.?|Dec\.?)\s+\d{1,2}(?:,?\s*\d{4})?|\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4})/gi;
const dayLabelPattern = /^(?:sun(?:day)?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?)\.?$/i;
const dateTimeFragmentPattern = /^(?:(?:january|february|march|april|may|june|july|august|september|october|november|december|jan\.?|feb\.?|mar\.?|apr\.?|jun\.?|jul\.?|aug\.?|sep\.?|sept\.?|oct\.?|nov\.?|dec\.?)|\d{1,2}|(?:sun|mon|tue|wed|thu|fri|sat)(?:day)?\.?|(?:noon|midnight)|\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)$/i;
// These are generic interface labels, not site-specific venue names. They are
// useful only when a nearby date/location makes a navigation heading look like
// an event title.
const boilerplateLine = /^(?:calendar|composite calendar|schedule|events?|print|week of|previous|next|today|search|menu|home|about|contact|directions|navigation|tickets?|venues?)$/i;
const navigationActionPattern = /^(?:view|buy|click|learn more|read more|see|open|close|back|next|previous)\b/i;
const breadcrumbFragmentPattern = /^(?:[›»]\s*)|(?:\s*[›»])$/;
const promotionalCopyPattern = /(?:\b\d{1,3}%\b|\bguarantee(?:d)?\b|\bbacked by\b|\bcovered\b|\bstarting at\b|\bbook now\b|\b(?:from|starting at)\s+\$[\d,.]+|\b(?:hot\s*)?event\s*#*\b|\btickets? available\b)/i;
const disclaimerPattern = /\b(?:resale marketplace|all rights reserved|privacy policy|terms of (?:use|service))\b/i;
const clearlyNonEventLine = (value: string) => navigationActionPattern.test(value) || breadcrumbFragmentPattern.test(value) || promotionalCopyPattern.test(value) || disclaimerPattern.test(value);
const isDateTimeOnly = (value: string) => {
  dateTokenPattern.lastIndex = 0;
  const remainder = value.replace(dateTokenPattern, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi, " ")
    .replace(/\b(?:noon|midnight|\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|(?:[01]?\d|2[0-3]):[0-5]\d)\b/gi, " ")
    .replace(/\b(?:sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|start(?:s)?|end(?:s)?|from|to|through|until|at|all\s+day)\b/gi, " ")
    .replace(/[\s,.:;|\-–—]+/g, "");
  return !remainder && /\d|noon|midnight|all\s+day/i.test(value);
};
const noteCandidates = (value: string, confidence: ExtractionConfidence): ExtractedFieldAlternative[] => {
  const note = value.split(/\r?\n/).map((line) => plainText(line)).filter((line) => line && !isDateTimeOnly(line)).join(" ").replace(/\s+/g, " ").trim().slice(0, 500);
  const letters = (note.match(/[A-Za-z]/g) || []).length;
  if (note.length < 12 || letters < 8 || clearlyNonEventLine(note)) return [];
  return [{ value: note, confidence }];
};
const looksLikeLocation = (value: string) => {
  const line = value.trim();
  if (!line || /^https?:\/\//i.test(line)) return Boolean(line);
  const cityState = /^[A-Za-z][A-Za-z .'-]+,\s*[A-Z]{2,3}\b/.test(line);
  const addressWithState = line.includes(",") && /\b[A-Z]{2,3}\s*$/.test(line);
  const streetAddress = /\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|drive|dr\.?|boulevard|blvd\.?|lane|ln\.?|way|court|ct\.?)\b/i.test(line);
  const uppercasePlace = /^[A-Z0-9][A-Z0-9\s,.'&()\-]+$/.test(line) && (line.includes(",") || /\b(?:room|building|center|centre|field|stadium|arena|hall|park|theater|theatre|gc)\b/i.test(line));
  return cityState || addressWithState || streetAddress || uppercasePlace || /\b(?:room|building|center|centre|field|stadium|arena|hall|park|theater|theatre)\b/i.test(line);
};
const normalizeCandidateText = (value: string) => value.replace(/^[|,:;•·‣▪\-‐‑‒–—―−]+\s*/, "").replace(/[\s|,:;•·‣▪\-‐‑‒–—―−]+$/, "").replace(/\s+/g, " ").trim();
const titleFromScheduleLine = (line: string) => normalizeCandidateText(line
  .replace(/\b\d{1,2}(?::\d{2})?\s*(?:[-‐‑‒–—―−]|to)\s*\d{1,2}(?::\d{2})?\s*(?:A\.?M\.?|P\.?M\.?)\b/gi, " ")
  .replace(/\b\d{1,2}(?::\d{2})?\s*(?:A\.?M\.?|P\.?M\.?)\b/gi, " ")
  .replace(/\b(?:all\s*day)\b/gi, " ")
  .replace(/\b(?:at|from)\s*$/i, " ")
  .replace(/\b(?:from|starting at)\s+\$[\d,.]+\+?(?:\s*(?:and up|each))?/gi, " ")
  .replace(/\b(?:hot\s*)?event\s*#*\b|\blimited seats?(?: available)?\b|\btickets? available\b|\b(?:get|buy|find) tickets?\b|\bsold out\b/gi, " ")
  .replace(/\s+[.]+\s*$/, ""));
const plausibleScheduleTitle = (value: string) => Boolean(value && !boilerplateLine.test(value) && !dayLabelPattern.test(value) && !dateTimeFragmentPattern.test(value) && !clearlyNonEventLine(value) && !looksLikeLocation(value));
const titleHasSubstantiveSignal = (value: string) => {
  if (!plausibleScheduleTitle(value)) return false;
  const words = value.toLowerCase().match(/[a-z0-9]+/g)?.filter((word) => word.length > 1 && !new Set(["the", "and", "for", "from", "with", "at", "in", "on", "of", "vs", "versus"]).has(word)) || [];
  return words.length >= 2 || (words.length === 1 && words[0].length >= 7);
};
const candidateFromScheduleLine = (line: string, date: string, locationRaw: string, sourceUrl: string, index: number, confidence: "medium" | "low" = "medium", titleAlternatives: string[] = []): ExtractedEvent | null => {
  const times = timeMatches(line);
  const allDay = /\ball\s*day\b/i.test(line);
  const title = titleFromScheduleLine(line);
  if (!plausibleScheduleTitle(title) || (!times.length && !allDay && looksLikeLocation(title))) return null;
  const inferredLocation = locationFromText(locationRaw, sourceUrl);
  const location = inferredLocation.location || locationRaw;
  const titleChoices = Array.from(new Set(titleAlternatives.map(titleFromScheduleLine).filter((candidate) => plausibleScheduleTitle(candidate) && identityText(candidate) !== identityText(title))));
  const resolvedConfidence: "medium" | "low" = confidence === "medium" && titleHasSubstantiveSignal(title) ? "medium" : "low";
  return {
    id: `grouped-${Date.now()}-${index}`,
    title,
    date,
    endDate: !allDay && times.length && ((times[1] && times[1] < times[0]) || (!times[1] && times[0].startsWith("23:"))) ? addCalendarDays(date, 1) : date,
    startTime: allDay || !times.length ? "09:00" : times[0],
    endTime: allDay || !times.length ? "10:00" : times[1] || defaultEndTime(times[0]),
    allDay: allDay || !times.length,
    endTimeInferred: !allDay && times.length === 1,
    location,
    locationType: inferredLocation.locationType || (location ? "physical" : undefined),
    locationUrl: inferredLocation.locationUrl,
    notes: "",
    color: "blue",
    confidence: resolvedConfidence,
    evidence: "Date-grouped schedule text",
    sourceUrl,
    ...(titleChoices.length ? { fieldAlternatives: { title: titleChoices.map((value) => ({ value, confidence })) } } : {}),
  };
};
const addExtractionDays = (date: string, amount: number) => {
  const value = new Date(`${date}T12:00:00`);
  value.setDate(value.getDate() + amount);
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
};

const eventFromStructuredData = (record: UnknownRecord, sourceUrl: string, index: number, timeZone?: string): ExtractedEvent | null => {
  const title = asText(record.name ?? record.headline);
  const start = asText(record.startDate ?? record.startTime);
  if (!title || !start) return null;
  const endRaw = asText(record.endDate ?? record.endTime);
  const zoneOptions = timeZoneOptions(start, endRaw, timeZone);
  const parsedValue = (value: string) => {
    const validated = dateParts(value);
    if (!validated) return null;
    return zoneOptions ? isoInTimeZone(value, timeZone) : validated;
  };
  const parsedStart = parsedValue(start);
  if (!parsedStart) return null;
  const parsedEnd = endRaw ? parsedValue(endRaw) : null;
  if (endRaw && !parsedEnd) return null;
  const startTime = parsedStart.allDay ? "09:00" : parsedStart.time;
  const estimated = estimatedEnd(parsedStart.date, startTime);
  const endTime = parsedStart.allDay ? "10:00" : (parsedEnd?.allDay ? defaultEndTime(startTime) : parsedEnd?.time || zoneOptions?.local.endTime || estimated.endTime);
  const rawStatus = asText(record.eventStatus) || (record.eventStatus && typeof record.eventStatus === "object" ? asText((record.eventStatus as UnknownRecord)["@id"]) : "");
  const location = locationDetails(record.location);
  return {
    id: `source-${Date.now()}-${index}`,
    title,
    date: parsedStart.date,
    endDate: parsedEnd?.date || (parsedStart.allDay ? parsedStart.date : zoneOptions?.local.endDate || estimated.endDate),
    startTime,
    endTime,
    allDay: parsedStart.allDay,
    endTimeInferred: !parsedStart.allDay && (!parsedEnd || parsedEnd.allDay),
    ...(zoneOptions ? { timeZoneOptions: zoneOptions, timeZoneChoice: "local" as const } : {}),
    status: /eventcancelled$/i.test(rawStatus) ? "cancelled" : /eventpostponed$/i.test(rawStatus) ? "postponed" : /eventrescheduled$/i.test(rawStatus) ? "rescheduled" : undefined,
    location: location.label,
    locationType: location.type,
    locationUrl: location.url,
    notes: plainText(asText(record.description)),
    color: "blue" as EventColor,
    confidence: "high",
    evidence: "Schema.org event data",
    sourceUrl,
    eventPageUrl: eventPageUrl(asText(record.url), sourceUrl),
    explicitFields: ["title", "date", ...(endRaw ? ["endDate" as const] : []), ...(!parsedStart.allDay ? ["startTime" as const] : []), ...(parsedEnd && !parsedEnd.allDay ? ["endTime" as const] : []), ...(record.location ? ["location" as const] : []), ...(location.url ? ["locationUrl" as const] : []), ...(record.description ? ["notes" as const] : [])],
  };
};

const identityText = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const datesOverlap = (left: ExtractedEvent, right: ExtractedEvent) => left.date <= (right.endDate || right.date) && right.date <= (left.endDate || left.date);
const confidenceRank = (confidence: ExtractedEvent["confidence"]) => confidence === "high" ? 3 : confidence === "medium" ? 2 : 1;
const valueIsContained = (specific: string, general: string) => {
  const specificIdentity = identityText(specific);
  const generalIdentity = identityText(general);
  return !generalIdentity || specificIdentity === generalIdentity || specificIdentity.includes(generalIdentity);
};
const moreSpecificText = (left: string, right: string) => {
  if (!left) return right;
  if (!right) return left;
  if (valueIsContained(left, right)) return left.length >= right.length ? left : right;
  if (valueIsContained(right, left)) return right.length >= left.length ? right : left;
  return left;
};
const addFieldAlternative = (event: ExtractedEvent, field: AlternativeField, value: string, confidence: ExtractionConfidence) => {
  if (!value) return;
  const selectedValue = field === "allDay" ? String(Boolean(event.allDay)) : String(event[field] || "");
  if (identityText(selectedValue) === identityText(value)) return;
  const current = [...(event.fieldAlternatives?.[field] || [])];
  if (!current.some((candidate) => identityText(candidate.value) === identityText(value))) current.push({ value, confidence });
  event.fieldAlternatives = { ...event.fieldAlternatives, [field]: current };
};

const candidateFieldValue = (event: ExtractedEvent, field: AlternativeField) => field === "allDay" ? String(Boolean(event.allDay)) : String(event[field] || "");
const setCandidateFieldValue = (event: ExtractedEvent, field: AlternativeField, value: string) => {
  if (field === "allDay") event.allDay = value === "true";
  else (event as Record<string, unknown>)[field] = value;
};
const rememberFieldDefault = (event: ExtractedEvent, field: AlternativeField, value: string) => {
  if (!value || event.fieldDefaults?.[field]) return;
  event.fieldDefaults = { ...event.fieldDefaults, [field]: value };
};

const mergeCandidateDetails = (preferred: ExtractedEvent, other: ExtractedEvent) => {
  const timedAndAllDayPair = preferred.allDay !== other.allDay;
  // A clock time is more actionable than an all-day placeholder. Keep the
  // all-day source for Split, but make the combined candidate timed.
  const primary = timedAndAllDayPair ? (preferred.allDay ? other : preferred) : preferred;
  const secondary = timedAndAllDayPair ? (preferred.allDay ? preferred : other) : other;
  const merged = {
    ...primary,
    fieldAlternatives: primary.fieldAlternatives ? { ...primary.fieldAlternatives } : undefined,
    fieldDefaults: primary.fieldDefaults ? { ...primary.fieldDefaults } : undefined,
  };
  // Keep both interpretations whenever two merged candidates disagree. The
  // preferred candidate remains the stable default; the review UI may select a
  // different value without destroying that original decision.
  const fields: AlternativeField[] = timedAndAllDayPair
    ? ["title", "date", "endDate", "location", "locationUrl", "recurrenceRule", "notes"]
    : ["title", "date", "endDate", "startTime", "endTime", "allDay", "location", "locationUrl", "recurrenceRule", "notes"];
  fields.forEach((field) => {
    const preferredValue = candidateFieldValue(primary, field);
    const otherValue = candidateFieldValue(secondary, field);
    if (!preferredValue && otherValue) {
      setCandidateFieldValue(merged, field, otherValue);
    } else if (preferredValue && otherValue && identityText(preferredValue) !== identityText(otherValue)) {
      rememberFieldDefault(merged, field, preferredValue);
      addFieldAlternative(merged, field, otherValue, secondary.confidence);
    }
  });
  // Reconciliation can happen in more than one pass. Carry the evidence that
  // either candidate already accumulated, rather than keeping only the last
  // conflict encountered.
  fields.forEach((field) => {
    const inheritedValues = [
      ...(secondary.fieldAlternatives?.[field] || []),
      ...(secondary.fieldDefaults?.[field] ? [{ value: secondary.fieldDefaults[field]!, confidence: secondary.confidence }] : []),
    ];
    inheritedValues.forEach((alternative) => addFieldAlternative(merged, field, alternative.value, alternative.confidence));
  });

  if (!merged.locationType && secondary.locationType) merged.locationType = secondary.locationType;
  if (!merged.status && secondary.status) merged.status = secondary.status;
  if (!merged.timeZoneOptions && secondary.timeZoneOptions && merged.date === secondary.date && merged.startTime === secondary.startTime && merged.endDate === secondary.endDate && merged.endTime === secondary.endTime) { merged.timeZoneOptions = secondary.timeZoneOptions; merged.timeZoneChoice = secondary.timeZoneChoice; }
  if (!merged.eventPageUrl && secondary.eventPageUrl) merged.eventPageUrl = secondary.eventPageUrl;
  if (confidenceRank(secondary.confidence) > confidenceRank(merged.confidence)) merged.confidence = secondary.confidence;
  return merged;
};

const isTimedUntimedPair = (left: ExtractedEvent, right: ExtractedEvent) => left.allDay !== right.allDay;
const meaningfulTokens = (value: string) => identityText(value).split(" ").filter((token) => token.length > 1 && !new Set(["the", "and", "for", "from", "with", "at", "in", "on", "of", "vs", "versus"]).has(token));
const tokenCoverage = (shorter: string, longer: string) => {
  const shortTokens = Array.from(new Set(meaningfulTokens(shorter)));
  const longTokens = new Set(meaningfulTokens(longer));
  if (shortTokens.length < 2 || !longTokens.size) return 0;
  return shortTokens.filter((token) => longTokens.has(token)).length / shortTokens.length;
};
const fieldTokenOverlap = (left: string, right: string) => {
  if (!left || !right) return 0;
  const leftTokens = new Set(meaningfulTokens(left));
  const rightTokens = new Set(meaningfulTokens(right));
  if (leftTokens.size < 2 || rightTokens.size < 2) return 0;
  const shared = Array.from(leftTokens).filter((token) => rightTokens.has(token)).length;
  return shared / Math.min(leftTokens.size, rightTokens.size);
};
const isStructuredCandidate = (event: ExtractedEvent) => event.confidence === "high" && event.evidence === "Schema.org event data";
const isTextCandidate = (event: ExtractedEvent) => event.confidence !== "high" && event.evidence !== "iCalendar feed";
const likelyInferredEndTime = (event: ExtractedEvent) => !event.allDay && event.endTime === defaultEndTime(event.startTime);
const locationsAreCompatible = (left: ExtractedEvent, right: ExtractedEvent) => {
  if (!left.location || !right.location) return true;
  return valueIsContained(left.location, right.location) || valueIsContained(right.location, left.location) || fieldTokenOverlap(left.location, right.location) >= 0.5;
};
const titlesAreCompatible = (left: ExtractedEvent, right: ExtractedEvent) => Math.max(tokenCoverage(left.title, right.title), tokenCoverage(right.title, left.title)) >= 2 / 3;
const isConciseTitle = (value: string) => meaningfulTokens(value).length <= 12;
const couldBeMeridiemVariant = (left: string, right: string) => {
  const [leftHour, leftMinute] = left.split(":").map(Number);
  const [rightHour, rightMinute] = right.split(":").map(Number);
  return leftMinute === rightMinute && Math.abs(leftHour - rightHour) === 12;
};
const timesAreCompatible = (left: ExtractedEvent, right: ExtractedEvent) => {
  if (left.allDay || right.allDay) return left.allDay === right.allDay ? true : isConciseTitle(left.title) && isConciseTitle(right.title) && Math.max(tokenCoverage(left.title, right.title), tokenCoverage(right.title, left.title)) === 1;
  if (left.startTime !== right.startTime && !couldBeMeridiemVariant(left.startTime, right.startTime)) return false;
  return left.endTime === right.endTime || likelyInferredEndTime(left) || likelyInferredEndTime(right);
};
const isSafeCrossPassDuplicate = (left: ExtractedEvent, right: ExtractedEvent) => {
  if (left.date !== right.date || !datesOverlap(left, right)) return false;
  if (!((isStructuredCandidate(left) && isTextCandidate(right)) || (isStructuredCandidate(right) && isTextCandidate(left)))) return false;
  return titlesAreCompatible(left, right) && locationsAreCompatible(left, right) && timesAreCompatible(left, right);
};
const originalCandidates = (event: ExtractedEvent) => event.mergedFrom?.length ? event.mergedFrom : [{ ...event, mergedFrom: undefined }];
const mergeCandidates = (preferred: ExtractedEvent, other: ExtractedEvent) => ({
  ...mergeCandidateDetails(preferred, other),
  mergedFrom: [...originalCandidates(preferred), ...originalCandidates(other)].filter((candidate, index, candidates) => candidates.findIndex((otherCandidate) => otherCandidate.id === candidate.id) === index),
});
const isCandidateSubsumed = (lessDetailed: ExtractedEvent, moreDetailed: ExtractedEvent) => {
  if (identityText(lessDetailed.title) !== identityText(moreDetailed.title) || lessDetailed.date !== moreDetailed.date || !datesOverlap(lessDetailed, moreDetailed)) return false;
  if (isTimedUntimedPair(lessDetailed, moreDetailed)) return Boolean(lessDetailed.allDay && !moreDetailed.allDay);
  if (!lessDetailed.allDay && (lessDetailed.startTime !== moreDetailed.startTime || lessDetailed.endTime !== moreDetailed.endTime)) return false;
  if (lessDetailed.location && moreDetailed.location && !valueIsContained(moreDetailed.location, lessDetailed.location) && !valueIsContained(lessDetailed.location, moreDetailed.location)) return false;
  if (lessDetailed.locationUrl && moreDetailed.locationUrl && lessDetailed.locationUrl !== moreDetailed.locationUrl) return false;
  if (lessDetailed.recurrenceRule && moreDetailed.recurrenceRule && lessDetailed.recurrenceRule !== moreDetailed.recurrenceRule) return false;
  return true;
};

// A date-only pass has no clock time, so it uses the app's display-safe 09:00–10:00
// placeholder and marks the candidate all-day. If another pass found the same event
// with a real clock time, the timed interpretation is the more informative one.
const reconcileCandidates = (events: ExtractedEvent[]) => {
  if (events.length > maxScanCandidates) throw new ScanLimitError("This source contains too many possible events to scan safely. Try a smaller section.");
  const kept: ExtractedEvent[] = [];
  for (const event of events) {
    const duplicateIndex = kept.findIndex((other) => isCandidateSubsumed(other, event) || isCandidateSubsumed(event, other) || isSafeCrossPassDuplicate(other, event));
    if (duplicateIndex < 0) {
      kept.push(event);
      continue;
    }

    const existing = kept[duplicateIndex];
    const crossPassDuplicate = isSafeCrossPassDuplicate(existing, event);
    const existingIsLessDetailed = isCandidateSubsumed(existing, event);
    const eventIsLessDetailed = isCandidateSubsumed(event, existing);
    if (existingIsLessDetailed && !eventIsLessDetailed) kept[duplicateIndex] = mergeCandidates(event, existing);
    else if (!existingIsLessDetailed && eventIsLessDetailed) kept[duplicateIndex] = mergeCandidates(existing, event);
    else if (crossPassDuplicate) {
      const preferred = confidenceRank(existing.confidence) >= confidenceRank(event.confidence) ? existing : event;
      const secondary = preferred.id === existing.id ? event : existing;
      kept[duplicateIndex] = mergeCandidates(preferred, secondary);
    }
    else if (confidenceRank(event.confidence) > confidenceRank(existing.confidence)) kept[duplicateIndex] = mergeCandidates(event, existing);
    else kept[duplicateIndex] = mergeCandidates(existing, event);
  }
  return kept;
};

const markAlternatives = (events: ExtractedEvent[]) => {
  const groups = new Map<string, ExtractedEvent[]>();
  events.forEach((event) => {
    const key = `${event.title.toLowerCase()}|${event.date}|${event.startTime}`;
    groups.set(key, [...(groups.get(key) || []), event]);
  });
  let groupIndex = 0;
  const groupIds = new Map<string, string>();
  groups.forEach((group, key) => {
    const differentPasses = new Set(group.map((event) => event.evidence)).size > 1;
    const compatibleLocations = group.every((event, index) => group.slice(index + 1).every((other) => locationsAreCompatible(event, other)));
    if (group.length > 1 && differentPasses && compatibleLocations) groupIds.set(key, `alternatives-${groupIndex++}`);
  });
  return events.map((event) => {
    const key = `${event.title.toLowerCase()}|${event.date}|${event.startTime}`;
    const group = groups.get(key) || [];
    if (group.length < 2 || !groupIds.has(key)) return event;
    return {
      ...event,
      candidateGroupId: groupIds.get(key),
      alternativeReason: "Different extraction passes found another interpretation for this event.",
    };
  });
};

const monthNameWords = "January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec";
const ocrDatePrefix = new RegExp(`\\b(${monthNameWords})\\.?\\s*(\\d{1,2})(?:,?\\s*(\\d{4}))?`, "i");
const ocrDayOnly = /^(?:sun(?:day)?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?)[+.'-]*$/i;
const ocrWeekdayToken = /\b(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sun|Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat)\b[+.'-]*/i;
const ocrNoise = /^(?:[®©#]+|(?:hot\s*)?event\s*#*|limited seats?(?: available)?|(?:get|buy|find) tickets?|tickets? available|sold out|learn more|details?)$/i;

// OCR often keeps the visual rows but loses the small gaps inside tokens. This
// fixes only unambiguous date-shaped tokens ("Nov22", "Apr23", or a common
// I/1 and S/5 misread next to a month), leaving ordinary prose untouched.
const normalizeOcrScheduleText = (value: string) => value
  .replace(/\u00a0/g, " ")
  .replace(new RegExp(`\\b(${monthNameWords})\\.?\\s*([0-3]?\\d|[IiLl|][sS]|[IiLl|]\\d)\\b`, "gi"), (_match, month: string, day: string) => {
    const corrected = day.replace(/[IiLl|]/g, "1").replace(/[sS]/g, "5");
    return `${month} ${corrected}`;
  })
  .replace(/(\d{1,2}:\d{2})(?=(?:A|P)\.?M\.?\b)/gi, "$1 ")
  // Do not consume newlines here: a standalone badge often sits between two
  // cards, and merging those rows would destroy their visual grouping.
  .replace(/[ \t]*([®©])[ \t]*/g, " $1 ")
  .replace(/[ \t]+\n/g, "\n");

const cleanOcrLine = (value: string) => normalizeCandidateText(value
  .replace(/[®©]/g, " ")
  .replace(/\b(?:limited seats?(?: available)?|(?:get|buy|find) tickets?|tickets? available|sold out|learn more|details?)\b/gi, " "));

const usableOcrTitle = (value: string) => {
  const line = cleanOcrLine(value);
  return Boolean(line && line.length >= 3 && plausibleScheduleTitle(line) && !ocrNoise.test(line) && !ocrDayOnly.test(line) && !timeMatches(line).length && !ocrDatePrefix.test(line));
};

// Rows reconstructed from OCR coordinates use separators, which remain
// editable text. Only rows with their own title and numeric date qualify.
const extractOcrTableRows = (text: string, sourceUrl: string): ExtractedEvent[] => {
  const events = limitedCandidates<ExtractedEvent>();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const parts = line.split(/\s*\|\s*/);
    if (parts.length !== 3 || !/^\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}$/.test(parts[1].trim())) continue;
    const title = cleanOcrLine(parts[0]);
    if (!usableOcrTitle(title)) continue;
    const date = dateParts(parts[1])?.date;
    if (!date) continue;
    const clock = parts[2].match(/\b(?:noon|midnight|\d{1,2}(?::\d{2})?\s*(?:A\.?M\.?|P\.?M\.?)|(?:[01]?\d|2[0-3]):[0-5]\d)\b/i);
    const status = parts[2].match(/\b(?:cancelled|canceled|cancellation|postponed|postponement|rescheduled)\b/i);
    if (!clock && !status) continue;
    const startTime = clock ? timeParts(clock[0]) : "09:00";
    const after = parts[2].slice((clock?.index ?? status?.index ?? 0) + (clock?.[0].length ?? status?.[0].length ?? 0)).trim();
    const location = after.replace(/\b(?:cancelled|canceled|cancellation|postponed|postponement|rescheduled)\b/i, "").replace(/^[\s|,;•·‣▪\-‐‑‒–—―−]+/, "").trim().slice(0, 160);
    const notes = status ? [{ value: status[0], confidence: "medium" as const }] : [];
    events.push({ id: `ocr-table-${Date.now()}-${index}`, title, date, endDate: clock && startTime.startsWith("23:") ? addCalendarDays(date, 1) : date, startTime, endTime: clock ? defaultEndTime(startTime) : "10:00", allDay: !clock, endTimeInferred: Boolean(clock), status: status ? (/^cancel/i.test(status[0]) ? "cancelled" : /^postpon/i.test(status[0]) ? "postponed" : "rescheduled") : undefined, location, locationType: location ? "physical" : undefined, notes: "", color: "blue", confidence: titleHasSubstantiveSignal(title) ? "medium" : "low", evidence: "OCR aligned table row", sourceUrl, ...(notes.length ? { fieldDefaults: { notes: "" }, fieldAlternatives: { notes } } : {}) });
  }
  // Repeated labels may expose an OCR truncation. Offer the fuller reading as
  // a choice only; distinct meetings can have similar names, so never replace.
  for (const event of events) {
    const shortWords = identityText(event.title).split(" ");
    if (shortWords.length < 2 || shortWords.some((word) => word.length < 4)) continue;
    const alternatives = [...new Set(events.map((other) => other.title))].filter((title) => {
      const words = identityText(title).split(" ");
      return words.length === shortWords.length && words.some((word, index) => word.length > shortWords[index].length) && words.every((word, index) => word.startsWith(shortWords[index]));
    });
    if (alternatives.length) {
      event.fieldDefaults = { ...event.fieldDefaults, title: event.title };
      event.fieldAlternatives = { ...event.fieldAlternatives, title: alternatives.map((value) => ({ value, confidence: "low" })) };
    }
  }
  return events;
};

// Build events from repeated, date-led OCR rows. Unlike general prose, a
// screenshot preserves the reading order of its cards, so the nearby lines are
// useful evidence: title before/after the date, then time and venue.
const extractOcrScheduleBlocks = (rawText: string, sourceUrl: string) => {
  const lines = normalizeOcrScheduleText(rawText).split(/\n+/).map(cleanOcrLine).filter(Boolean);
  const datedLines = lines.map((line, index) => ({ line, index, match: line.match(ocrDatePrefix) })).filter((item): item is { line: string; index: number; match: RegExpMatchArray } => Boolean(item.match));
  const results = limitedCandidates<ExtractedEvent>();
  datedLines.forEach(({ line, index, match }, eventIndex) => {
    const parsed = dateParts(match[0]);
    if (!parsed) return;
    const nextIndex = datedLines[eventIndex + 1]?.index ?? lines.length;
    // In many ticket/list cards the title is visually above its date. That
    // means the line immediately before the next date belongs to the next
    // card, not the current one.
    const blockEnd = nextIndex < lines.length && usableOcrTitle(lines[nextIndex - 1]) ? nextIndex - 1 : nextIndex;
    const block = lines.slice(index, blockEnd);
    const afterDate = cleanOcrLine(line.slice((match.index || 0) + match[0].length));
    const previous = lines[index - 1] || "";
    // Sparse OCR frequently gives a date its own line, then places the card
    // title immediately below it. Consider that nearby title before falling
    // back to the preceding line (which can be a page heading or venue name).
    const followingTitle = block.slice(1).find(usableOcrTitle) || "";
    const title = usableOcrTitle(afterDate) ? afterDate : followingTitle || (usableOcrTitle(previous) ? previous : "");
    if (!title) return;

    const times = Array.from(new Set(block.flatMap(timeMatches)));
    const locationChoices = Array.from(new Set(block
      .map((blockLine) => cleanOcrLine(blockLine
        .replace(ocrDatePrefix, "")
        .replace(ocrWeekdayToken, " ")
        .replace(/\b(?:noon|midnight)\b|\b\d{1,2}(?::\d{2})?\s*(?:A\.?M\.?|P\.?M\.?)\b/gi, " ")))
      .filter(looksLikeLocation)
      .map(cleanOcrLine)
      .filter(Boolean)));
    const locationRaw = locationChoices[0] || "";
    const location = locationFromText(locationRaw, sourceUrl);
    const notes = block
      .filter((blockLine) => blockLine !== title && !ocrDatePrefix.test(blockLine) && !timeMatches(blockLine).length && !looksLikeLocation(blockLine) && !ocrNoise.test(blockLine.replace(/[()]/g, "").trim()) && !ocrDayOnly.test(blockLine))
      .join(" ")
      .slice(0, 360);
    const titleAlternatives = [afterDate, previous].filter((candidate) => candidate !== title && usableOcrTitle(candidate));
    const notesAlternatives = noteCandidates(notes, "low");
    const fieldAlternatives: ExtractedEvent["fieldAlternatives"] = {
      ...(titleAlternatives.length ? { title: Array.from(new Set(titleAlternatives)).map((value) => ({ value, confidence: "low" as const })) } : {}),
      ...(locationChoices.length > 1 ? { location: locationChoices.slice(1).map((value) => ({ value, confidence: "low" as const })) } : {}),
      ...(notesAlternatives.length ? { notes: notesAlternatives } : {}),
    };
    results.push({
      id: `ocr-block-${Date.now()}-${eventIndex}`,
      title,
      date: parsed.date,
      endDate: times[0] && ((times[1] && times[1] < times[0]) || (!times[1] && times[0].startsWith("23:"))) ? addCalendarDays(parsed.date, 1) : parsed.date,
      startTime: times[0] || "09:00",
      endTime: times[1] || (times[0] ? defaultEndTime(times[0]) : "10:00"),
      allDay: !times.length,
      endTimeInferred: times.length === 1,
      location: location.location || locationRaw,
      locationType: location.locationType || (locationRaw ? "physical" : undefined),
      locationUrl: location.locationUrl,
      notes: "",
      color: "blue",
      // A clear title/date/time trio is already reviewable and useful. Missing
      // venue information should not hide an otherwise solid OCR candidate.
      confidence: times.length && titleHasSubstantiveSignal(title) ? "medium" : "low",
      evidence: "OCR date-grouped event block",
      sourceUrl,
      ...(Object.keys(fieldAlternatives).length ? { fieldAlternatives } : {}),
    });
  });
  return results;
};

// Some card layouts print the date once, then list additional weekday-labelled
// rows underneath it. When the weekday falls between two explicit date anchors,
// infer only that bounded calendar day; otherwise leave it for manual review.
const extractOcrWeekdayRows = (rawText: string, sourceUrl: string) => {
  const lines = normalizeOcrScheduleText(rawText).split(/\n+/).map(cleanOcrLine).filter(Boolean);
  const anchors = lines.map((line, index) => ({ index, date: dateParts(line.match(ocrDatePrefix)?.[0] || "")?.date || "" })).filter((anchor) => Boolean(anchor.date));
  const weekdayPattern = /\b(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sun|Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat)\b/i;
  const weekdayNumbers: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  const results = limitedCandidates<ExtractedEvent>();
  lines.forEach((title, index) => {
    if (!usableOcrTitle(title) || ocrDatePrefix.test(title)) return;
    const detail = lines[index + 1] || "";
    const weekday = detail.match(weekdayPattern)?.[1];
    const times = timeMatches(detail);
    if (!weekday || !times.length) return;
    const previousAnchor = [...anchors].reverse().find((anchor) => anchor.index < index);
    const nextAnchor = anchors.find((anchor) => anchor.index > index);
    if (!previousAnchor) return;
    const date = new Date(`${previousAnchor.date}T12:00:00`);
    const weekdayNumber = weekdayNumbers[weekday.slice(0, 3).toLowerCase()];
    date.setDate(date.getDate() + (weekdayNumber - date.getDay() + 7) % 7);
    const inferredDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    if (nextAnchor && inferredDate >= nextAnchor.date) return;
    const locationRaw = cleanOcrLine(detail
      .replace(weekdayPattern, " ")
      .replace(/\b(?:noon|midnight)\b|\b\d{1,2}(?::\d{2})?\s*(?:A\.?M\.?|P\.?M\.?)\b/gi, " "));
    const location = locationFromText(locationRaw, sourceUrl);
    results.push({ id: `ocr-weekday-${Date.now()}-${index}`, title, date: inferredDate, endDate: (times[1] && times[1] < times[0]) || (!times[1] && times[0].startsWith("23:")) ? addCalendarDays(inferredDate, 1) : inferredDate, startTime: times[0], endTime: times[1] || defaultEndTime(times[0]), endTimeInferred: !times[1], allDay: false, location: location.location || locationRaw, locationType: location.locationType || (locationRaw ? "physical" : undefined), locationUrl: location.locationUrl, notes: "", color: "blue", confidence: titleHasSubstantiveSignal(title) ? "medium" : "low", evidence: "OCR weekday schedule row", sourceUrl });
  });
  return results;
};

const mergeDateGroupedEvents = (events: ExtractedEvent[]) => {
  const merged: ExtractedEvent[] = [];
  const latestByKey = new Map<string, ExtractedEvent>();
  for (const event of events) {
    const key = `${event.title.toLowerCase()}|${event.location}|${event.startTime}|${event.endTime}|${event.allDay ? "all-day" : "timed"}`;
    const previous = latestByKey.get(key);
    const canMerge = previous
      && previous.evidence === "Date-grouped schedule text"
      && event.evidence === "Date-grouped schedule text"
      && previous.title.toLowerCase() === event.title.toLowerCase()
      && previous.location === event.location
      && previous.startTime === event.startTime
      && previous.endTime === event.endTime
      && previous.allDay === event.allDay
      && event.date <= addExtractionDays(previous.endDate, 1);
    if (canMerge) {
      previous.endDate = event.date > previous.endDate ? event.date : previous.endDate;
      previous.notes = [previous.notes, event.notes].filter(Boolean).join("; ");
    } else {
      const copy = { ...event };
      merged.push(copy);
      latestByKey.set(key, copy);
    }
  }
  return merged;
};

export function extractEventsFromHtml(html: string, sourceUrl: string, timeZone?: string): ExtractedEvent[] {
  const found = limitedCandidates<ExtractedEvent>();

  // Pass 1: structured JSON-LD supplied by the site author.
  const scripts = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || [];
  scripts.forEach((script, index) => {
    const json = script.replace(/^.*?>/, "").replace(/<\/script>\s*$/i, "").trim();
    try {
      let parsed: unknown;
      try { parsed = JSON.parse(json); } catch { parsed = JSON.parse(decodeHtmlEntities(json)); }
      findEventObjects(parsed).forEach((record, eventIndex) => {
        const event = eventFromStructuredData(record, sourceUrl, index * 100 + eventIndex, timeZone);
        if (event) found.push(event);
      });
    } catch (error) {
      if (error instanceof ScanLimitError) throw error;
      // Ignore malformed JSON-LD and continue with lower-confidence passes.
    }
  });

  const text = cleanVisibleText(html);
  const pageTitle = documentTitle(html);
  // Pass 2: preserve meaningful HTML blocks before flattening the page into
  // plain text. Event pages often visually group a date heading with cards,
  // list rows, or table rows. The fetched HTML cannot tell us CSS pixel
  // positions, but semantic containers and their sibling order are a useful,
  // general approximation of those visual groups.
  const $ = load(html);
  $("script, style, template, nav, footer, header").remove();
  let blockIndex = 0;
  const hasTemporalCue = (value: string) => {
    dateTokenPattern.lastIndex = 0;
    return dateTokenPattern.test(value) || timeMatches(value).length > 0 || /\ball\s*day\b/i.test(value);
  };
  const isEventBlock = (element: Element) => {
    const tag = element.tagName.toLowerCase();
    const descriptor = `${$(element).attr("class") || ""} ${$(element).attr("id") || ""}`;
    const markedEvent = $(element).is("[data-event], [itemtype*='Event']") || /(?:^|[-_\s])(event|calendar|schedule|program|listing)(?:$|[-_\s])/i.test(descriptor);
    const text = plainText($(element).text());
    // Generic list and table rows occur throughout navigation, pricing, and
    // page chrome. They need their own date/time clue before becoming an
    // event candidate; explicitly marked event containers may still supply a
    // date from a nearby heading.
    return tag === "li" || tag === "tr" ? hasTemporalCue(text) : tag === "article" || markedEvent;
  };
  const eventBlocks = $("article, li, tr, [data-event], [itemtype*='Event'], [class], [id]").toArray().filter((element) => {
    if (!isEventBlock(element)) return false;
    const nestedEventBlocks = $(element).find("article, li, tr, [data-event], [itemtype*='Event'], [class], [id]").toArray().filter(isEventBlock);
    // A calendar/list wrapper can contain a whole page of valid child cards.
    // Parsing both creates blended parent candidates and duplicates, so leave
    // multi-card wrappers to their leaf cards.
    return nestedEventBlocks.length < 2;
  });
  for (const element of eventBlocks) {
    const block = $(element).clone();
    block.find("script, style, template, nav, footer, header").remove();
    block.find("br").replaceWith("\n");
    block.find("p, div, li, td, th, time, h1, h2, h3, h4, h5, h6").each((_, child) => { $(child).before("\n").after("\n"); });
    const rawLines = decodeHtmlEntities(block.text()).split(/\n+/).map((line) => line.trim()).filter(Boolean).slice(0, 18);
    const lines = rawLines.map((line) => normalizeCandidateText(line));
    const blockText = lines.join(" ");
    if (blockText.length < 8 || blockText.length > 900 || clearlyNonEventLine(blockText)) continue;

    // Only inherit a date from a nearby heading, never from another event card.
    const headingContext = (sibling: Element) => {
      const text = plainText($(sibling).text());
      dateTokenPattern.lastIndex = 0;
      return text.length <= 100 && (dateHeadingPattern.test(text) || (/^h[1-6]$/i.test(sibling.tagName) && dateTokenPattern.test(text))) ? text : "";
    };
    const contextTexts = [rawLines.join(" "), ...$(element).prevAll().slice(0, 4).toArray().map(headingContext), ...$(element).parent().prevAll().slice(0, 3).toArray().map(headingContext)].filter(Boolean);
    const timeNodes = block.find("time[datetime]").toArray();
    const machineValues = timeNodes.map((time) => $(time).attr("datetime") || "");
    // A timestamp is tied to this block, but an unrelated nearby clock time
    // must not be assumed to be its end. Convert only an unambiguous pair.
    const singleHeading = block.find("h1, h2, h3, h4, h5, h6").length === 1;
    const markedPair = timeNodes.length === 2 && /(?:^|\s)startDate(?:\s|$)/i.test($(timeNodes[0]).attr("itemprop") || "") && /(?:^|\s)endDate(?:\s|$)/i.test($(timeNodes[1]).attr("itemprop") || "");
    const zoneOptions = singleHeading && ((machineValues.length === 1 && timeMatches(blockText).length <= 1) || markedPair) ? timeZoneOptions(machineValues[0] || "", machineValues[1] || "", timeZone) : undefined;
    const machineTimes = machineValues.map((value) => (zoneOptions ? isoInTimeZone(value, timeZone) : null) || dateParts(value)).filter((value): value is NonNullable<typeof value> => Boolean(value));
    const dateContexts = contextTexts.flatMap((value) => {
      dateTokenPattern.lastIndex = 0;
      const matches = Array.from(value.matchAll(dateTokenPattern));
      const token = matches[0]?.[0];
      const standardDate = token ? dateParts(token) : null;
      if (standardDate) {
        const second = matches[1];
        const gap = second && second.index !== undefined && matches[0].index !== undefined ? value.slice(matches[0].index + token!.length, second.index) : "";
        const connector = gap.replace(/\b(?:noon|midnight|\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|(?:[01]?\d|2[0-3]):[0-5]\d)\b/gi, " ").trim();
        const rangeEnd = second && /^(?:[-‐‑‒–—―−]|to|through|until)$/i.test(connector) ? dateParts(second[0]) : null;
        return [{ date: standardDate.date, endDate: rangeEnd && rangeEnd.date >= standardDate.date ? rangeEnd.date : standardDate.date, source: token! }];
      }
      const flexibleDate = chronoDateRange(value);
      return flexibleDate ? [flexibleDate] : [];
    });
    const machineStart = machineTimes[0];
    const dateContext = machineStart ? { date: machineStart.date, endDate: machineTimes[1]?.date || (dateContexts[0]?.date === machineStart.date ? dateContexts[0].endDate : machineStart.date), source: $(block.find("time[datetime]").get(0)).text().trim() } : dateContexts[0];
    if (!dateContext) continue;
    const date = dateContext.date;
    const endDate = dateContext.endDate || date;
    const times = timeMatches(blockText);
    const allDay = /\ball\s*day\b/i.test(blockText) || Boolean(machineStart?.allDay && !times.length);
    const headingTitle = block.find("h1, h2, h3, h4, h5, h6").toArray().map((heading) => normalizeCandidateText($(heading).text())).find((value) => plausibleScheduleTitle(value) && !dateHeadingPattern.test(value));
    const title = headingTitle || lines.map((line) => normalizeCandidateText(line
      .replace(dateContext.source, "")
      .replace(/\b\d{1,2}(?::\d{2})?\s*(?:-|–|—|to)\s*\d{1,2}(?::\d{2})?\s*(?:A\.?M\.?|P\.?M\.?)\b/gi, " ")
      .replace(/\b\d{1,2}(?::\d{2})?\s*(?:A\.?M\.?|P\.?M\.?|at)\b/gi, " ")
      .replace(/\ball\s*day\b/gi, " ")))
      .find((line) => line.length >= 3 && !looksLikeLocation(line) && !boilerplateLine.test(line) && !dayLabelPattern.test(line) && !dateTimeFragmentPattern.test(line) && !clearlyNonEventLine(line));
    if (!title) continue;
    const locationLine = lines.find((line) => line !== title && looksLikeLocation(line));
    const location = locationFromText(blockText, sourceUrl);
    const descriptor = `${$(element).attr("class") || ""} ${$(element).attr("id") || ""}`;
    const semanticBlock = element.tagName.toLowerCase() === "article" || $(element).find("time").length > 0 || /(?:^|[-_\s])event(?:$|[-_\s])/i.test(descriptor);
    const explicitEventType = /(?:^|\s)https?:\/\/schema\.org\/(?:[A-Za-z]*Event)(?:\s|$)/i.test($(element).attr("itemtype") || "");
    const confidence: ExtractionConfidence = explicitEventType && headingTitle && machineStart && titleHasSubstantiveSignal(title)
      ? "high"
      : (semanticBlock || Boolean(headingTitle && machineStart)) && (times.length || allDay || Boolean(machineStart && !machineStart.allDay)) && titleHasSubstantiveSignal(title) ? "medium" : "low";
    const notesAlternatives = noteCandidates(lines.filter((line) => line !== title && line !== locationLine && (!dateContext.source || !line.includes(dateContext.source) || !isDateTimeOnly(line))).join("\n"), "low");
    dateTokenPattern.lastIndex = 0;
    const blockDates = Array.from(blockText.matchAll(dateTokenPattern));
    const secondDateEnd = blockDates[1]?.index !== undefined ? blockDates[1].index + blockDates[1][0].length : -1;
    const onlyEndTime = dateContext.endDate !== date && times.length === 1 && secondDateEnd >= 0 && timeMatches(blockText.slice(secondDateEnd)).length === 1;
    const startTime = !machineStart?.allDay && machineStart ? machineStart.time : onlyEndTime ? "09:00" : times[0];
    const endTime = machineTimes[1] && !machineTimes[1].allDay ? machineTimes[1].time : onlyEndTime ? times[0] : times[1];
    const titleLinks = $(element).find('a[href]').toArray().filter((link) => identityText($(link).text()) === identityText(title));
    const eventLink = titleLinks.length === 1 ? eventPageUrl($(titleLinks[0]).attr('href') || '', sourceUrl) : undefined;
    const explicitTimeRange = /\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?\s*(?:[-‐‑‒–—―−]|to)\s*\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\b/i.test(blockText);
    const overnight = !allDay && startTime && date === endDate && ((!endTime && startTime.startsWith("23:")) || (explicitTimeRange && endTime && endTime < startTime));
    const choices = zoneOptions && !allDay && startTime === zoneOptions.local.startTime && (!endTime || endTime === zoneOptions.local.endTime) ? zoneOptions : undefined;
    found.push({ id: `dom-block-${Date.now()}-${blockIndex++}`, title, date, endDate: choices ? choices.local.endDate : overnight ? addCalendarDays(date, 1) : endDate, startTime: allDay || !startTime ? "09:00" : startTime, endTime: allDay || !startTime ? "10:00" : endTime || choices?.local.endTime || defaultEndTime(startTime), allDay: allDay || !startTime, endTimeInferred: Boolean(!allDay && startTime && !endTime), ...(choices ? { timeZoneOptions: choices, timeZoneChoice: "local" as const } : {}), location: location.location || locationLine || "", locationType: location.locationType || (locationLine ? "physical" : undefined), locationUrl: location.locationUrl, eventPageUrl: eventLink, notes: "", color: "blue", confidence, evidence: "HTML event block", sourceUrl, ...(notesAlternatives.length ? { fieldAlternatives: { notes: notesAlternatives } } : {}) });
  }

  // Pass 3: HTML time elements. This catches pages that use semantic HTML but no JSON-LD.
  const timeTags = html.match(/<time\b[^>]*>[\s\S]*?<\/time>/gi) || [];
  timeTags.forEach((tag, index) => {
    const tagPosition = html.indexOf(tag);
    const datetime = tag.match(/\bdatetime=["']([^"']+)["']/i)?.[1] || tag.replace(/<[^>]+>/g, " ");
    const parsed = dateParts(datetime);
    if (!parsed) return;
    const nearbyText = decodeHtmlEntities(html.slice(Math.max(0, tagPosition - 900), tagPosition + tag.length + 900).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    const labeledTitle = nearbyText.match(/(?:event|title|name)\s*[:\-]\s*([^|.]{4,100})/i)?.[1]?.trim();
    const title = labeledTitle || pageTitle;
    const times = timeMatches(nearbyText);
    const startTime = parsed.allDay ? "09:00" : parsed.time;
    const location = locationFromText(nearbyText, sourceUrl);
    const tagText = plainText(tag);
    const noteStart = tagText ? nearbyText.indexOf(tagText) : -1;
    const notes = noteStart >= 0 ? sentenceAround(nearbyText, noteStart, noteStart + tagText.length) : "";
    const confidence: "medium" | "low" = labeledTitle && titleHasSubstantiveSignal(labeledTitle) ? "medium" : "low";
    const notesAlternatives = noteCandidates(notes, "low");
    found.push({ id: `html-${Date.now()}-${index}`, title: title || "Imported event", date: parsed.date, endDate: !parsed.allDay && !times[1] && startTime.startsWith("23:") ? addCalendarDays(parsed.date, 1) : parsed.date, startTime, endTime: parsed.allDay ? "10:00" : times[1] || defaultEndTime(startTime), endTimeInferred: !parsed.allDay && !times[1], allDay: parsed.allDay, ...location, notes: "", color: "green", confidence, evidence: "HTML time element", sourceUrl, ...(notesAlternatives.length ? { fieldAlternatives: { notes: notesAlternatives } } : {}) });
  });

  // Pass 3: explicit date/time text, including date ranges written as two adjacent date-time phrases.
  const explicitPattern = /(?:(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\s*,?\s*)?(?:(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\.?|Feb\.?|Mar\.?|Apr\.?|Jun\.?|Jul\.?|Aug\.?|Sep\.?|Sept\.?|Oct\.?|Nov\.?|Dec\.?)\s+\d{1,2}(?:,?\s*\d{4})?|\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4})\s+(?:at\s+)?(?:noon|midnight|\d{1,2}(?::\d{2})?\s*(?:A\.?M\.?|P\.?M\.?)|(?:[01]?\d|2[0-3]):[0-5]\d)\b/gi;
  const explicitMatches = Array.from(text.matchAll(explicitPattern));
  explicitMatches.forEach((match, index) => {
    const parsedStart = dateParts(match[0]);
    if (!parsedStart || match.index === undefined) return;
    const next = explicitMatches[index + 1];
    const gap = next?.index === undefined ? Number.POSITIVE_INFINITY : next.index - (match.index + match[0].length);
    const connector = next?.index === undefined ? "" : text.slice(match.index + match[0].length, next.index).trim();
    // Adjacent date-times in a listing are separate events unless language or
    // punctuation explicitly says they form one range.
    const formsRange = Boolean(next && gap <= 100 && /^(?:[-‐‑‒–—―−]|to\b|through\b|until\b)/i.test(connector));
    const nearbyEnd = formsRange && next?.index !== undefined ? next.index + next[0].length : match.index + 220;
    const nearby = text.slice(match.index, Math.min(text.length, nearbyEnd));
    const times = timeMatches(nearby);
    const parsedEnd = formsRange && next ? dateParts(next[0]) : parsedStart;
    const endTime = times[1] && (formsRange || !next) ? times[1] : defaultEndTime(times[0] || parsedStart.time);
    const location = locationFromText(nearby, sourceUrl);
    const noteEnd = formsRange && next?.index !== undefined ? next.index + next[0].length : match.index + match[0].length;
    const notesAlternatives = noteCandidates(sentenceAround(text, match.index, noteEnd), "low");
    const hasEnd = Boolean(times[1] && (formsRange || !next));
    const finalEndDate = !formsRange && !hasEnd && (times[0] || parsedStart.time).startsWith("23:") ? addCalendarDays(parsedStart.date, 1) : parsedEnd?.date || parsedStart.date;
    found.push({ id: `text-${Date.now()}-${index}`, title: pageTitle, date: parsedStart.date, endDate: finalEndDate, startTime: times[0] || parsedStart.time, endTime, endTimeInferred: !hasEnd, allDay: false, ...location, notes: "", color: "green", confidence: "low", evidence: "Explicit date and time text", sourceUrl, ...(notesAlternatives.length ? { fieldAlternatives: { notes: notesAlternatives } } : {}) });
  });

  // Pass 3b: compact all-day ranges such as “Nov 16–20, 2026”.
  const compactRangePattern = /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan\.?|Feb\.?|Mar\.?|Apr\.?|Jun\.?|Jul\.?|Aug\.?|Sep\.?|Sept\.?|Oct\.?|Nov\.?|Dec\.?)\s+(\d{1,2})\s*(?:[-‐‑‒–—―−]|to)\s*(\d{1,2})(?:,?\s*)(\d{4})\b/gi;
  let rangeMatch: RegExpExecArray | null;
  let rangeIndex = 0;
  while ((rangeMatch = compactRangePattern.exec(text))) {
    const start = dateParts(`${rangeMatch[1]} ${rangeMatch[2]}, ${rangeMatch[4]}`);
    const end = dateParts(`${rangeMatch[1]} ${rangeMatch[3]}, ${rangeMatch[4]}`);
    if (!start || !end) continue;
    const notesAlternatives = noteCandidates(sentenceAround(text, rangeMatch.index, rangeMatch.index + rangeMatch[0].length), "low");
    found.push({ id: `range-${Date.now()}-${rangeIndex++}`, title: documentTitle(html), date: start.date, endDate: end.date, startTime: "09:00", endTime: "10:00", allDay: true, location: "", notes: "", color: "green", confidence: "low", evidence: "Explicit date range text", sourceUrl, ...(notesAlternatives.length ? { fieldAlternatives: { notes: notesAlternatives } } : {}) });
  }

  // Pass 4: date-context schedules. A date can be its own line, share a line with an
  // event, or appear after an event label. We keep a current date context and inspect
  // both sides of every date token before falling back to adjacent lines.
  const lines = text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  let activeDate = "";
  let groupedIndex = 0;
  const addGroupedCandidate = (line: string, date: string, locationRaw = "", confidence: "medium" | "low" = "medium", titleAlternatives: string[] = []) => {
    const clauses = line.split(/\s*(?:;|\||•|·|‣|▪)\s*/).map(normalizeCandidateText).filter(Boolean);
    const hasMultipleTimedClauses = clauses.length > 1 && clauses.filter((clause) => timeMatches(clause).length || /\ball\s*day\b/i.test(clause)).length > 1;
    for (const clause of hasMultipleTimedClauses ? clauses : [line]) {
      const candidate = candidateFromScheduleLine(normalizeCandidateText(clause), date, locationRaw, sourceUrl, groupedIndex++, confidence, titleAlternatives);
      if (candidate) found.push(candidate);
    }
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    dateTokenPattern.lastIndex = 0;
    const dateMatches = Array.from(line.matchAll(dateTokenPattern));
    if (dateMatches.length) {
      const firstDate = dateParts(dateMatches[0][0])?.date || activeDate;
      const lastDateMatch = dateMatches[dateMatches.length - 1];
      const lastDate = dateParts(lastDateMatch[0])?.date || activeDate;
      const before = normalizeCandidateText(line.slice(0, dateMatches[0].index || 0));
      const after = normalizeCandidateText(line.slice((lastDateMatch.index || 0) + lastDateMatch[0].length));
      const nextLine = lines[lineIndex + 1];
      const nextLocation = nextLine && !dateTokenPattern.test(nextLine) && looksLikeLocation(nextLine) ? nextLine : "";
      dateTokenPattern.lastIndex = 0;
      let consumedAfter = false;

      const weekdayPrefix = before.replace(/[\s,]+$/, "");
      if (before && !boilerplateLine.test(before) && !dayLabelPattern.test(weekdayPrefix)) {
        const afterHasSignal = Boolean(after && (timeMatches(after).length || /\ball\s*day\b/i.test(after) || looksLikeLocation(after)));
        addGroupedCandidate(afterHasSignal ? `${before} ${after}` : before, firstDate, afterHasSignal && looksLikeLocation(after) ? after : "", afterHasSignal || timeMatches(before).length ? "medium" : "low", [before, after]);
        consumedAfter = afterHasSignal;
      }
      activeDate = lastDate;
      if (after && !consumedAfter && !dateHeadingPattern.test(line)) {
        addGroupedCandidate(after, activeDate, nextLocation, timeMatches(after).length || /\ball\s*day\b/i.test(after) ? "medium" : "low", [before, after]);
        if (nextLocation) lineIndex += 1;
      }
      continue;
    }
    if (!activeDate) continue;

    const times = timeMatches(line);
    const allDay = /\ball\s*day\b/i.test(line);
    const nextLine = lines[lineIndex + 1];
    const hasAdjacentLocation = Boolean(nextLine && !dateTokenPattern.test(nextLine) && looksLikeLocation(nextLine));
    dateTokenPattern.lastIndex = 0;
    if (!times.length && !allDay && !hasAdjacentLocation) continue;
    const locationRaw = hasAdjacentLocation ? nextLine : "";
    const confidence = times.length || allDay || (hasAdjacentLocation && sourceUrl === "pasted-text") ? "medium" : "low";
    addGroupedCandidate(line, activeDate, locationRaw, confidence);
    if (hasAdjacentLocation) lineIndex += 1;
  }

  // Pass 5: recurring sentences such as “every Sunday at 2:00 PM”.
  const recurringPattern = /\b(?:(?:every|each)\s+(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)s?|daily|every\s+day)\b(?:\s+(?:at|from)\s+([^.;!?]{3,30}))?/gi;
  let recurringMatch: RegExpExecArray | null;
  let recurringIndex = 0;
  while ((recurringMatch = recurringPattern.exec(text))) {
    const times = timeMatches(recurringMatch[2] || "");
    if (!times.length) continue;
    const weekday = recurringMatch[1];
    const startTime = times[0];
    const sentence = sentenceAround(text, recurringMatch.index, recurringPattern.lastIndex);
    const location = locationFromText(sentence, sourceUrl);
    const sourceTitle = documentTitle(html);
    const notesAlternatives = noteCandidates(sentence, "medium");
    const now = new Date();
    if (!weekday) { const [hour, minute] = startTime.split(":").map(Number); if (now.getHours() * 60 + now.getMinutes() >= hour * 60 + minute) now.setDate(now.getDate() + 1); }
    const date = weekday ? nextWeekday(weekday, startTime) : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const endTime = times[1] || defaultEndTime(startTime);
    found.push({ id: `recurring-${Date.now()}-${recurringIndex++}`, title: `${sourceTitle} schedule`, date, endDate: endTime <= startTime ? addCalendarDays(date, 1) : date, startTime, endTime, allDay: false, ...location, notes: "", color: "yellow", confidence: titleHasSubstantiveSignal(sourceTitle) ? "medium" : "low", evidence: "Recurring schedule sentence", sourceUrl, recurrenceRule: weekday ? `FREQ=WEEKLY;BYDAY=${weekday.slice(0, 2).toUpperCase()}` : "FREQ=DAILY", ...(notesAlternatives.length ? { fieldAlternatives: { notes: notesAlternatives } } : {}) });
  }

  const deduped = reconcileCandidates(found);
  const existing = markAlternatives(reconcileCandidates(mergeDateGroupedEvents(deduped)));

  // A separate, cautious pass for repeated unmarked cards. Restrict each
  // candidate to its own sibling and require the same heading/time structure
  // across at least two cards. Repetition is supporting evidence, not proof.
  const repeated = limitedCandidates<ExtractedEvent>();
  $("main, section, div, ul, ol").each((_, parent) => {
    const children = $(parent).children("div, article, li").toArray();
    if (children.length < 2 || children.length > 100) return;
    const cards = children.flatMap((child) => {
      const card = $(child);
      if (card.find("article, li, tr, nav, footer, header, script").length) return [];
      const headings = card.find("h2, h3, h4, h5, h6").toArray();
      const markedNames = card.find('[itemprop~="name"]').toArray();
      const titleNode = headings.length === 1 ? headings[0] : headings.length === 0 && markedNames.length === 1 ? markedNames[0] : null;
      if (!titleNode) return [];
      const title = normalizeCandidateText($(titleNode).text());
      if (!titleHasSubstantiveSignal(title) || title.length > 120) return [];
      const textCard = card.clone();
      textCard.find("*").each((_, element) => { $(element).before(" ").after(" "); });
      const text = plainText(textCard.text());
      if (text.length > 600 || clearlyNonEventLine(text)) return [];
      const timeElements = card.find("time[datetime]").toArray();
      if (timeElements.length > 1) return [];
      const machineValue = timeElements.length ? $(timeElements[0]).attr("datetime") || "" : "";
      const machine = /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/.test(machineValue) ? dateParts(machineValue) : null;
      dateTokenPattern.lastIndex = 0;
      const dates = Array.from(text.matchAll(dateTokenPattern));
      const times = timeMatches(text);
      if (!machine && (dates.length !== 1 || times.length > 1)) return [];
      const parsed = machine || dateParts(dates[0][0]);
      if (!parsed) return [];
      const date = new Date(`${parsed.date}T00:00:00Z`);
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== parsed.date) return [];
      if (machine?.allDay && times.length > 1) return [];
      const allDay = machine ? machine.allDay && times.length === 0 : times.length === 0;
      const startTime = allDay ? "09:00" : machine && !machine.allDay ? machine.time : times[0];
      // Restrict location to explicit markup; an arbitrary nearby venue or
      // promotional text should not be promoted to an event field.
      const locations = card.find('address, [itemprop~="location"]').toArray().map((element) => normalizeCandidateText($(element).text())).filter(Boolean);
      const location = locations.length === 1 && locations[0].length <= 160 && !clearlyNonEventLine(locations[0]) ? locations[0] : "";
      const visibleTimes = machine && !machine.allDay && timeElements.length === 1 ? timeMatches($(timeElements[0]).text()) : [];
      const alternateTime = visibleTimes.length === 1 && visibleTimes[0] !== startTime ? visibleTimes[0] : "";
      const shape = `${titleNode.tagName.toLowerCase()}|${machine ? "datetime" : "text"}|${child.tagName.toLowerCase()}|${allDay ? "date" : "timed"}`;
      const links = card.find('a[href]').toArray().filter((link) => identityText($(link).text()) === identityText(title));
      const detailUrl = links.length === 1 ? eventPageUrl($(links[0]).attr('href') || '', sourceUrl) : undefined;
      return [{ title, date: parsed.date, startTime, allDay, shape, location, alternateTime, detailUrl }];
    });
    const shapeCounts = new Map<string, number>();
    cards.forEach((card) => shapeCounts.set(card.shape, (shapeCounts.get(card.shape) || 0) + 1));
    cards.forEach((card) => {
      if ((shapeCounts.get(card.shape) || 0) < 2) return;
      const matches = (event: ExtractedEvent) => identityText(event.title) === identityText(card.title) && event.date === card.date && Boolean(event.allDay) === card.allDay && (card.allDay || event.startTime === card.startTime);
      const matchingExisting = existing.filter(matches);
      if (matchingExisting.length === 1) {
        const match = matchingExisting[0];
        if (!match.eventPageUrl && card.detailUrl) match.eventPageUrl = card.detailUrl;
        match.supportingEvidence = Array.from(new Set([...(match.supportingEvidence || []), "Repeated HTML cards"]));
        if (card.location && identityText(card.location) !== identityText(match.location)) {
          match.fieldDefaults = { ...match.fieldDefaults, location: match.fieldDefaults?.location ?? match.location };
          addFieldAlternative(match, "location", card.location, "low");
        }
        if (card.alternateTime) {
          match.fieldDefaults = { ...match.fieldDefaults, startTime: match.fieldDefaults?.startTime ?? match.startTime };
          addFieldAlternative(match, "startTime", card.alternateTime, "low");
        }
        return;
      }
      // Ambiguous matches must remain separate; never attach one card to an
      // arbitrary event when multiple candidates have the same identity.
      if (matchingExisting.length > 1 || repeated.some(matches)) return;
      repeated.push({ id: `repeated-card-${Date.now()}-${repeated.length}`, title: card.title, date: card.date, endDate: !card.allDay && card.startTime.startsWith("23:") ? addCalendarDays(card.date, 1) : card.date, startTime: card.startTime, endTime: card.allDay ? "10:00" : defaultEndTime(card.startTime), endTimeInferred: !card.allDay, allDay: card.allDay, location: card.location, eventPageUrl: card.detailUrl, notes: "", color: "blue", confidence: "low", evidence: "Repeated HTML cards", sourceUrl, ...(card.alternateTime ? { fieldDefaults: { startTime: card.startTime }, fieldAlternatives: { startTime: [{ value: card.alternateTime, confidence: "low" }] } } : {}) });
    });
  });
  return [...existing, ...repeated];
}

// Text imports intentionally enter the same pipeline as fetched page text. By
// escaping it first, pasted angle brackets remain text instead of becoming HTML.
export function extractEventsFromText(text: string, source: "text" | "image" = "text"): ExtractedEvent[] {
  const sourceUrl = source === "image" ? "pasted-image-text" : "pasted-text";
  const tableCandidates = source === "image" ? extractOcrTableRows(text, sourceUrl) : [];
  // Don't feed reconstructed table rows back through the flat-text pass: it
  // can combine a title and location into a second, misleading event.
  const supplementalText = tableCandidates.length ? text.split(/\r?\n/).filter((line) => extractOcrTableRows(line, sourceUrl).length === 0).join("\n") : text;
  const safeText = escapeTextForHtml(supplementalText.replace(/\r\n?/g, "\n"));
  const generalCandidates = extractEventsFromHtml(`<title>Pasted schedule</title>\n<main>${safeText}</main>`, sourceUrl);
  if (source !== "image") return generalCandidates;

  const normalized = normalizeOcrScheduleText(supplementalText);
  // Run the ordinary parser on the repaired text too: it catches useful
  // variants, while the row parser above anchors the primary OCR candidates.
  const normalizedCandidates = normalized === supplementalText ? [] : extractEventsFromHtml(`<title>Pasted schedule</title>\n<main>${escapeTextForHtml(normalized)}</main>`, sourceUrl);
  const ocrCandidates = [...tableCandidates, ...extractOcrScheduleBlocks(supplementalText, sourceUrl), ...extractOcrWeekdayRows(supplementalText, sourceUrl)];
  const ocrDates = new Set(ocrCandidates.map((event) => event.date));
  // Generic prose parsing remains a useful safety net, but it should not add a
  // second, weaker interpretation next to a date row we reconstructed already.
  const supplementalCandidates = [...generalCandidates, ...normalizedCandidates].filter((event) => {
    if (ocrDayOnly.test(cleanOcrLine(event.title))) return false;
    if (tableCandidates.length) return !tableCandidates.some((row) => row.date === event.date && identityText(row.title) === identityText(event.title));
    return !ocrDates.has(event.date);
  });
  return markAlternatives(reconcileCandidates([...ocrCandidates, ...supplementalCandidates]));
}

// This is deliberately a trace of the existing candidates, not a second event
// classifier. It answers only: which original OCR lines resemble data the
// successful scan actually used? Whole lines survive OCR repairs better than
// character offsets (for example, "Novis" becoming "Nov 15").
const genericInterfaceNoise = (value: string, repetitions: number) => {
  const line = cleanOcrLine(value).replace(/[()]/g, "").trim();
  const normalized = normalizeOcrScheduleText(line);
  const words = identityText(line).split(" ").filter(Boolean);
  // Never defocus lines that look like independently useful schedule data,
  // even if the current extraction did not form a candidate from them.
  if (dateParts(normalized) || timeMatches(normalized).length || looksLikeLocation(normalized)) return false;
  if (!line || /^[®©™#*•—–\-]+$/.test(line)) return true;
  if (/^(?:calendar|schedule|events?|upcoming events?|all events?|event details|date|time|location|venue|organizer|search results?)$/i.test(line)) return true;
  if (/^(?:(?:get|buy|find|view|see|show|learn|read)\s+(?:tickets?|more|details?|now|here)|register(?: now)?|rsvp(?: now)?|sign[ -]?up|log[ -]?in|tickets?(?:\s+available)?|limited seats?(?:\s+available)?|sold out|hot\s*event|share|print|save|add to calendar|follow|like|subscribe|contact us|privacy(?: policy)?|terms(?: of (?:use|service))?|cookie(?: policy| settings)?|copyright|all rights reserved|menu|home|close|back|next|previous)$/i.test(line)) return true;
  if (/\b(?:%\s*(?:off|discount)|guarantee(?:d)?|starting at|from \$|buy now|book now|advertisement|sponsored)\b/i.test(line)) return true;
  // Repeated short, non-schedule text is often a card control, badge, or site
  // chrome. It remains editable and visible—only visually de-emphasized.
  return repetitions > 1 && words.length > 0 && words.length <= 7;
};
const lineIncludesSignal = (line: string, value: string) => {
  const signal = identityText(value);
  const content = identityText(line);
  if (!signal || !content) return false;
  if (content.includes(signal)) return true;
  const tokens = meaningfulTokens(value);
  if (tokens.length < 2) return false;
  const contentTokens = new Set(meaningfulTokens(line));
  return tokens.filter((token) => contentTokens.has(token)).length / tokens.length >= 2 / 3;
};

export const buildImageTextReview = (text: string, events: ExtractedEvent[]): TextReview => {
  const rawLines = text.replace(/\r\n?/g, "\n").split("\n");
  const repetitions = new Map<string, number>();
  rawLines.forEach((line) => {
    const key = identityText(cleanOcrLine(line));
    if (key) repetitions.set(key, (repetitions.get(key) || 0) + 1);
  });
  return {
  lines: rawLines.map((rawLine, index) => {
    const line = normalizeOcrScheduleText(rawLine);
    const fields = new Set<string>();
    events.forEach((event) => {
      const parsedDate = dateParts(line)?.date;
      if (parsedDate === event.date || parsedDate === event.endDate) fields.add("date");
      const times = timeMatches(line);
      if (times.includes(event.startTime) || (!event.allDay && times.includes(event.endTime))) fields.add("time");
      if (lineIncludesSignal(line, event.title)) fields.add("title");
      if (event.location && lineIncludesSignal(line, event.location)) fields.add("location");
      if (event.notes && lineIncludesSignal(line, event.notes)) fields.add("notes");
    });
    const key = identityText(cleanOcrLine(rawLine));
    const isNoise = genericInterfaceNoise(rawLine, repetitions.get(key) || 0);
    const hasStrongEvidence = ["title", "date", "time", "location"].some((field) => fields.has(field));
    // A parser may carry a CTA into notes because it was physically near an
    // event card. Keep a genuine schedule field highlighted, but defocus that
    // generic note-only text so the review remains useful.
    return { index, status: isNoise && !hasStrongEvidence ? "noise" as const : fields.size ? "evidence" as const : "neutral" as const, fields: [...fields] };
  }),
  };
};
