import { ExtractedEvent } from "./extractor";

export type MonitorCadence = "daily" | "weekly" | "monthly";
type SelectableField = "title" | "date" | "endDate" | "startTime" | "endTime" | "location" | "locationUrl" | "recurrenceRule" | "notes" | "allDay";

export type MonitoredCandidate = {
  key: string;
  event: ExtractedEvent;
  included: boolean;
  calendarEventId?: string;
  selectedAlternatives: Partial<Record<SelectableField, string>>;
};

export type MonitoredSource = {
  id: string;
  url: string;
  cadence: MonitorCadence;
  candidates: MonitoredCandidate[];
  lastCheckedAt?: string;
  nextCheckAt: string;
  retryAt?: string;
  failureCount: number;
};

export type PendingMonitorReview = {
  id: string;
  sourceId: string;
  createdAt: string;
  events: ExtractedEvent[];
  newCount: number;
  changedCount: number;
  removedCount: number;
  conflictCount: number;
};

const monitoredFields: SelectableField[] = ["title", "date", "endDate", "startTime", "endTime", "location", "locationUrl", "recurrenceRule", "notes", "allDay"];
const normalize = (value: string) => value.toLowerCase().replace(/&[a-z#0-9]+;/gi, " ").replace(/[^a-z0-9]+/g, " ").trim();
const tokens = (value: string) => new Set(normalize(value).split(" ").filter((token) => token.length > 1));
const overlap = (left: string, right: string) => {
  const a = tokens(left); const b = tokens(right);
  if (!a.size || !b.size) return 0;
  let shared = 0; a.forEach((token) => { if (b.has(token)) shared += 1; });
  return shared / Math.max(a.size, b.size);
};

export const cadenceMilliseconds: Record<MonitorCadence, number> = { daily: 24 * 60 * 60 * 1000, weekly: 7 * 24 * 60 * 60 * 1000, monthly: 30 * 24 * 60 * 60 * 1000 };
export const sourceCandidateKey = (event: ExtractedEvent) => `${normalize(event.title)}|${event.date}|${event.endDate}|${event.startTime}|${event.endTime}|${normalize(event.location)}|${normalize(event.recurrenceRule || "")}`;
export const displayCadence = (cadence: MonitorCadence) => cadence === "daily" ? "Daily" : cadence === "weekly" ? "Weekly" : "Monthly";

const fieldValue = (event: ExtractedEvent, field: SelectableField) => field === "allDay" ? String(Boolean(event.allDay)) : String(event[field] || "");
const setField = (event: ExtractedEvent, field: SelectableField, value: string) => field === "allDay" ? { ...event, allDay: value === "true" } : { ...event, [field]: value };

export const selectedAlternatives = (event: ExtractedEvent) => monitoredFields.reduce<Partial<Record<SelectableField, string>>>((selected, field) => {
  const current = fieldValue(event, field);
  const defaultValue = event.fieldDefaults?.[field];
  const alternatives = event.fieldAlternatives?.[field] || [];
  if (defaultValue !== undefined && current !== defaultValue && alternatives.some((alternative) => alternative.value === current)) selected[field] = current;
  return selected;
}, {});

const availableValues = (event: ExtractedEvent, field: SelectableField) => new Set([fieldValue(event, field), event.fieldDefaults?.[field], ...(event.fieldAlternatives?.[field] || []).map((alternative) => alternative.value)].filter((value): value is string => value !== undefined));

export const applySelectedAlternatives = (event: ExtractedEvent, previous?: MonitoredCandidate) => {
  if (!previous) return { event, conflicts: 0 };
  let resolved = { ...event };
  let conflicts = 0;
  Object.entries(previous.selectedAlternatives).forEach(([field, value]) => {
    if (availableValues(resolved, field as SelectableField).has(value)) resolved = setField(resolved, field as SelectableField, value);
    else conflicts += 1;
  });
  return { event: resolved, conflicts };
};

const matchScore = (previous: MonitoredCandidate, current: ExtractedEvent) => {
  const old = previous.event;
  const title = overlap(old.title, current.title);
  if (title < 0.55) return 0;
  let score = title * 0.65;
  if (old.date === current.date) score += 0.2;
  if (old.startTime === current.startTime) score += 0.1;
  if (normalize(old.location) && normalize(old.location) === normalize(current.location)) score += 0.05;
  return score;
};

const comparable = (event: ExtractedEvent) => [event.title, event.date, event.endDate, event.startTime, event.endTime, String(Boolean(event.allDay)), event.location, event.locationUrl || "", event.recurrenceRule || "", event.notes].join("\u0001");

export function prepareReview(source: MonitoredSource, scanned: ExtractedEvent[]) {
  const unused = new Set(source.candidates.map((candidate) => candidate.key));
  let newCount = 0; let changedCount = 0; let conflicts = 0;
  const events = scanned.map((candidate) => {
    const exact = source.candidates.find((previous) => unused.has(previous.key) && previous.key === sourceCandidateKey(candidate));
    const nearest = source.candidates.filter((previous) => unused.has(previous.key)).map((previous) => ({ previous, score: matchScore(previous, candidate) })).sort((a, b) => b.score - a.score)[0];
    const previous = exact || nearest?.previous;
    if (!previous || (!exact && (nearest?.score || 0) < 0.72)) { newCount += 1; return candidate; }
    unused.delete(previous.key);
    const resolved = applySelectedAlternatives(candidate, previous);
    conflicts += resolved.conflicts;
    if (comparable(resolved.event) !== comparable(previous.event)) changedCount += 1;
    return { ...resolved.event, monitorPreviousKey: previous.key };
  });
  const removedCount = source.candidates.filter((candidate) => candidate.included && unused.has(candidate.key)).length;
  return { events, newCount, changedCount, removedCount, conflictCount: conflicts };
}
