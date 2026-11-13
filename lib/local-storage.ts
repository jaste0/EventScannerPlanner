import { isEventColor, type CalendarEvent } from "./types";
import { eventTimeProblem } from "./event-time";

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const optionalString = (value: unknown) => value === undefined || typeof value === "string";
const stringMap = (value: unknown) => record(value) && Object.values(value).every((item) => typeof item === "string");
const timeOption = (value: unknown) => record(value) && ["date", "endDate", "startTime", "endTime"].every((key) => typeof value[key] === "string");

type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export function readLocalValue(storage: () => StorageAccess, key: string, failed: () => void): string | null {
  try { return storage().getItem(key); } catch { failed(); return null; }
}
export function writeLocalValue(storage: () => StorageAccess, key: string, value: string, failed: () => void): void {
  try { storage().setItem(key, value); } catch { failed(); }
}
export function probeLocalStorage(storage: () => StorageAccess, key: string, failed: () => void): void {
  try { const target = storage(); target.setItem(key, "1"); target.removeItem(key); } catch { failed(); }
}

function validEventShape(value: unknown): value is CalendarEvent {
  if (!record(value) || !["id", "title", "date", "endDate", "startTime", "endTime", "location", "notes"].every((key) => typeof value[key] === "string")) return false;
  if (!value.id || !isEventColor(value.color)) return false;
  if (value.allDay !== undefined && typeof value.allDay !== "boolean") return false;
  if (value.labelIds !== undefined && (!Array.isArray(value.labelIds) || !value.labelIds.every((id) => typeof id === "string"))) return false;
  if (!["locationUrl", "recurrenceRule", "sourceUid", "recurrenceId", "monitorSourceId", "monitorEventKey"].every((key) => optionalString(value[key]))) return false;
  if (value.locationType !== undefined && value.locationType !== "physical" && value.locationType !== "online") return false;
  if (value.status !== undefined && !["cancelled", "postponed", "rescheduled"].includes(String(value.status))) return false;
  if (value.timeZoneChoice !== undefined && value.timeZoneChoice !== "local" && value.timeZoneChoice !== "source") return false;
  if (value.timeZoneOptions !== undefined && (!record(value.timeZoneOptions) || typeof value.timeZoneOptions.sourceLabel !== "string" || typeof value.timeZoneOptions.localLabel !== "string" || !timeOption(value.timeZoneOptions.source) || !timeOption(value.timeZoneOptions.local))) return false;
  return true;
}

export function validStoredEvent(value: unknown): value is CalendarEvent { return validEventShape(value) && !eventTimeProblem(value); }

function validExtracted(value: unknown, depth = 0): boolean {
  // Skipped/import-review candidates may legitimately have an invalid or
  // incomplete date; they remain editable and must not corrupt the calendar.
  if (!validEventShape(value)) return false;
  const item = value as unknown as Record<string, unknown>;
  if (typeof item.evidence !== "string" || typeof item.sourceUrl !== "string" || !["low", "medium", "high"].includes(String(item.confidence))) return false;
  if (depth > 4) return false;
  if (item.mergedFrom !== undefined && (!Array.isArray(item.mergedFrom) || !item.mergedFrom.every((child) => validExtracted(child, depth + 1)))) return false;
  if (item.listingSnapshot !== undefined && !validExtracted(item.listingSnapshot, depth + 1)) return false;
  if (item.fieldDefaults !== undefined && !stringMap(item.fieldDefaults)) return false;
  if (item.fieldAlternatives !== undefined && (!record(item.fieldAlternatives) || !Object.values(item.fieldAlternatives).every((options) => Array.isArray(options) && options.every((option) => record(option) && typeof option.value === "string" && ["low", "medium", "high"].includes(String(option.confidence)))))) return false;
  return true;
}

export function validStoredSource(value: unknown): boolean {
  if (!record(value) || typeof value.id !== "string" || typeof value.url !== "string" || !["daily", "weekly", "monthly"].includes(String(value.cadence)) || typeof value.nextCheckAt !== "string" || !Number.isFinite(value.failureCount) || !Array.isArray(value.candidates)) return false;
  return value.candidates.every((candidate) => record(candidate) && typeof candidate.key === "string" && typeof candidate.included === "boolean" && validExtracted(candidate.event) && (candidate.listingEvent === undefined || validExtracted(candidate.listingEvent)) && stringMap(candidate.selectedAlternatives) && optionalString(candidate.calendarEventId));
}

export function validStoredReview(value: unknown): boolean {
  return record(value) && typeof value.id === "string" && typeof value.sourceId === "string" && typeof value.createdAt === "string" && ["newCount", "changedCount", "removedCount", "conflictCount"].every((key) => Number.isFinite(value[key])) && Array.isArray(value.events) && value.events.every((event) => validExtracted(event));
}

export function readStoredArray<T>(raw: string | null, validate: (value: unknown) => boolean): { values: T[]; damaged: boolean } {
  if (raw === null) return { values: [], damaged: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { values: [], damaged: true };
    const values = parsed.filter(validate) as T[];
    return { values, damaged: values.length !== parsed.length };
  } catch { return { values: [], damaged: true }; }
}
