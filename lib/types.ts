export type EventColor = "green" | "yellow" | "blue" | "coral";
import type { TimeZoneOptions } from "./event-time";

export type CalendarEvent = {
  id: string;
  title: string;
  date: string;
  endDate: string;
  startTime: string;
  endTime: string;
  allDay?: boolean;
  location: string;
  locationType?: "physical" | "online";
  locationUrl?: string;
  notes: string;
  color: EventColor;
  recurrenceRule?: string;
  // A one-hour display duration does not mean the source supplied an end.
  endTimeInferred?: boolean;
  status?: "cancelled" | "postponed" | "rescheduled";
  sourceUid?: string;
  recurrenceId?: string;
  timeZoneOptions?: TimeZoneOptions;
  timeZoneChoice?: "local" | "source";
  // These are local-only links to a monitored source. They are ignored by iCalendar export.
  monitorSourceId?: string;
  monitorEventKey?: string;
};

export const colorMap: Record<EventColor, { border: string; background: string }> = {
  green: { border: "#4b9477", background: "#e7f1eb" },
  yellow: { border: "#d6a72c", background: "#fbf2d9" },
  blue: { border: "#6e95b3", background: "#e8f0f6" },
  coral: { border: "#d67a69", background: "#f8e9e5" },
};

export const emptyEvent = (date: string): CalendarEvent => ({
  id: "",
  title: "",
  date,
  endDate: date,
  startTime: "09:00",
  endTime: "10:00",
  location: "",
  notes: "",
  color: "green",
});
