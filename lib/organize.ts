import { isEventColor, type CalendarEvent, type EventColor, type EventLabel } from "./types";
import type { IcalCategory } from "./ical";

export type EventAppearance = { color?: EventColor; labelIds?: string[] };

// Personal choices are independent of whatever the scanner finds on a page.
export function applyEventAppearance<T extends CalendarEvent>(event: T, appearance: EventAppearance, existing?: CalendarEvent): T {
  return { ...event, color: appearance.color ?? existing?.color ?? event.color, labelIds: appearance.labelIds ?? existing?.labelIds ?? event.labelIds };
}

export function validEventLabel(value: unknown): value is EventLabel {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const label = value as Record<string, unknown>;
  return typeof label.id === "string" && label.id.length > 0 && typeof label.name === "string" && label.name.trim().length > 0 && label.name.length <= 60 && (label.color === undefined || isEventColor(label.color) || (typeof label.color === "string" && /^#[0-9a-f]{6}$/i.test(label.color)));
}

export const defaultLabelColor: EventColor = "steelblue";

export function matchingLabelEventIds(events: CalendarEvent[], selectedLabels: readonly string[]): string[] {
  if (!selectedLabels.length) return [];
  return events.filter((event) => matchesLabels(event, selectedLabels)).map((event) => event.id);
}

// Reuse an existing label by name without overwriting its personal color.
export function applyImportedCategories<T extends CalendarEvent>(events: T[], categoriesByEventId: Record<string, IcalCategory[]>, existing: EventLabel[], newId: () => string): { events: T[]; labels: EventLabel[] } {
  const labels = [...existing];
  const byName = new Map(labels.map((label) => [label.name.trim().toLocaleLowerCase(), label]));
  const mapped = events.map((event) => {
    const categories = categoriesByEventId[event.id] || [];
    if (!categories.length) return event;
    const ids = [...(event.labelIds || [])];
    for (const category of categories) {
      const key = category.name.trim().toLocaleLowerCase();
      if (!key) continue;
      let label = byName.get(key);
      if (!label) { label = { id: newId(), name: category.name.trim(), color: category.color || defaultLabelColor }; labels.push(label); byName.set(key, label); }
      if (!ids.includes(label.id)) ids.push(label.id);
    }
    return { ...event, labelIds: ids };
  });
  return { events: mapped, labels };
}

export function matchesLabels(event: CalendarEvent, selected: readonly string[]): boolean {
  return selected.length === 0 || selected.some((id) => event.labelIds?.includes(id));
}

// Labels are the user's annotations, not data supplied by the monitored page.
export function preserveEventLabels<T extends CalendarEvent>(existing: CalendarEvent, update: T): T {
  return { ...update, labelIds: existing.labelIds };
}

export function searchEvents(events: CalendarEvent[], query: string, sort: "date" | "name"): CalendarEvent[] {
  const term = query.trim().toLocaleLowerCase();
  return events.filter((event) => !term || [event.title, event.location, event.notes].some((value) => value.toLocaleLowerCase().includes(term))).slice().sort((a, b) => sort === "name" ? a.title.localeCompare(b.title) || a.date.localeCompare(b.date) : a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime) || a.title.localeCompare(b.title));
}
