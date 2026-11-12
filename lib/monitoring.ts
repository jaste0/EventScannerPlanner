import { ExtractedEvent } from "./extractor";

export type MonitorCadence = "daily" | "weekly" | "monthly";
type SelectableField = "title" | "date" | "endDate" | "startTime" | "endTime" | "location" | "locationUrl" | "recurrenceRule" | "notes" | "allDay";

export type MonitoredCandidate = {
  key: string;
  event: ExtractedEvent;
  included: boolean;
  calendarEventId?: string;
  selectedAlternatives: Partial<Record<SelectableField, string>>;
  listingEvent?: ExtractedEvent;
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

// A successful scan supersedes the previous review, including when the site
// has reverted and there are no longer any changes to review.
export function replacePendingReview(reviews: PendingMonitorReview[], sourceId: string, review: PendingMonitorReview): PendingMonitorReview[] {
  const remaining = reviews.filter((item) => item.sourceId !== sourceId);
  return review.newCount || review.changedCount || review.removedCount || review.conflictCount ? [review, ...remaining] : remaining;
}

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
  const listing = previous.listingEvent || previous.event;
  const old = listing.timeZoneChoice === "source" && listing.timeZoneOptions ? { ...listing, ...listing.timeZoneOptions.local } : listing;
  const title = overlap(old.title, current.title);
  if (title < 0.55) return 0;
  let score = title * 0.65;
  if (old.date === current.date) score += 0.2;
  if (old.startTime === current.startTime) score += 0.1;
  if (normalize(old.location) && normalize(old.location) === normalize(current.location)) score += 0.05;
  return score;
};

const comparable = (event: ExtractedEvent) => [event.title, event.date, event.endDate, event.startTime, event.endTime, String(Boolean(event.allDay)), event.location, event.locationUrl || "", event.recurrenceRule || "", event.notes, event.status || ""].join("\u0001");

export function prepareReview(source: MonitoredSource, scanned: ExtractedEvent[]) {
  const unused = new Set(source.candidates.map((candidate) => candidate.key));
  // Reserve exact matches before considering looser matches. Otherwise, a new
  // listing earlier in the page can consume the old event that exactly matches
  // a later listing.
  const reserved = new Set<string>();
  const exactMatches = scanned.map((event) => {
    const key = sourceCandidateKey(event);
    const previous = source.candidates.find((item) => item.key === key && !reserved.has(item.key));
    if (previous) reserved.add(previous.key);
    return previous;
  });
  const oldTitles = source.candidates.map((item) => normalize((item.listingEvent || item.event).title));
  const newTitles = scanned.map((item) => normalize(item.title));
  let newCount = 0; let changedCount = 0; let conflicts = 0;
  const events = scanned.map((candidate, index) => {
    const exact = exactMatches[index];
    const title = normalize(candidate.title);
    const repeatedTitle = oldTitles.filter((value) => value === title).length > 1 || newTitles.filter((value) => value === title).length > 1;
    const matches = exact ? [] : source.candidates.filter((previous) => unused.has(previous.key) && !reserved.has(previous.key) && !(repeatedTitle && (previous.listingEvent || previous.event).date !== candidate.date)).map((previous) => ({ previous, score: matchScore(previous, candidate) })).sort((a, b) => b.score - a.score);
    const nearest = matches[0];
    const tied = nearest && matches[1] && Math.abs(nearest.score - matches[1].score) < 1e-9;
    const previous = exact || (!tied && nearest?.score >= 0.72 ? nearest.previous : undefined);
    if (!previous) { newCount += 1; return candidate; }
    unused.delete(previous.key);
    const sourceChoice = previous.event.timeZoneChoice === "source";
    const adjusted = sourceChoice && candidate.timeZoneOptions ? { ...candidate, ...candidate.timeZoneOptions.source, timeZoneChoice: "source" as const } : candidate;
    const resolved = applySelectedAlternatives(adjusted, previous);
    if (sourceChoice && !candidate.timeZoneOptions) resolved.conflicts++;
    // Keep previously reviewed detail values when the listing has not changed
    // that field. A listing change remains visible for the next review.
    if (previous.listingEvent && previous.event.detailScanned) {
      for (const field of monitoredFields) {
        if (fieldValue(candidate, field) === fieldValue(previous.listingEvent, field)) resolved.event = setField(resolved.event, field, fieldValue(previous.event, field));
      }
      if (candidate.status === previous.listingEvent.status) resolved.event.status = previous.event.status;
      resolved.event = { ...resolved.event, previouslyDetailScanned: true, detailScanned: true, listingSnapshot: candidate, eventPageUrl: candidate.eventPageUrl || previous.event.eventPageUrl };
    }
    conflicts += resolved.conflicts;
    const priorListing = previous.listingEvent || previous.event;
    const priorComparable = priorListing.timeZoneChoice === "source" && priorListing.timeZoneOptions ? { ...priorListing, ...priorListing.timeZoneOptions.local } : priorListing;
    if (comparable(candidate) !== comparable(priorComparable)) changedCount += 1;
    return { ...resolved.event, monitorPreviousKey: previous.key };
  });
  const removedCount = source.candidates.filter((candidate) => candidate.included && unused.has(candidate.key)).length;
  return { events, newCount, changedCount, removedCount, conflictCount: conflicts };
}
