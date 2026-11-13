export const cssEventColors = ["green", "yellow", "blue", "coral", "orchid", "seagreen", "mediumseagreen", "teal", "darkcyan", "steelblue", "cornflowerblue", "royalblue", "slateblue", "mediumpurple", "purple", "mediumvioletred", "deeppink", "hotpink", "indianred", "tomato", "darkorange", "goldenrod", "gold", "olive", "slategray"] as const;
export type EventColor = typeof cssEventColors[number];
export const primaryEventColors: EventColor[] = ["mediumseagreen", "goldenrod", "slateblue", "coral", "orchid"];
export const primaryLabelColors: EventColor[] = ["steelblue", "hotpink", "teal", "darkorange", "mediumpurple"];
export function isEventColor(value: unknown): value is EventColor { return typeof value === "string" && (cssEventColors as readonly string[]).includes(value); }
// Label colors are personal browser-local preferences, separate from event colors.
export type EventLabel = { id: string; name: string; color?: string };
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
  labelIds?: string[];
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

export const colorMap = Object.fromEntries(cssEventColors.map((color) => [color, { border: `color-mix(in srgb, ${color} 70%, #333)`, background: `color-mix(in srgb, ${color} 18%, white)` }])) as Record<EventColor, { border: string; background: string }>;

export const emptyEvent = (date: string): CalendarEvent => ({
  id: "",
  title: "",
  date,
  endDate: date,
  startTime: "09:00",
  endTime: "10:00",
  location: "",
  notes: "",
  color: "mediumseagreen",
});
