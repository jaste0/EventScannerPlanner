"use client";

import { ChangeEvent, FormEvent, RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { emptyEvent, CalendarEvent, colorMap, EventColor } from "../lib/types";
import { eventsToIcal, icalToEvents } from "../lib/ical";
import { ExtractedEvent, ExtractedFieldAlternative } from "../lib/extractor";
import { MonitorCadence, MonitoredCandidate, MonitoredSource, PendingMonitorReview, cadenceMilliseconds, displayCadence, prepareReview, selectedAlternatives, sourceCandidateKey } from "../lib/monitoring";

const monthFormatter = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric" });
const monthOnlyFormatter = new Intl.DateTimeFormat("en-US", { month: "long" });
const longDateFormatter = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" });
const shortDateFormatter = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const activityDateFormatter = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });
const today = new Date();
const analyticsEnabled = process.env.NEXT_PUBLIC_ANALYTICS_ENABLED === "true";
type UsageMetric = { action: "smart_import_scan" | "smart_import_complete" | "ics_import" | "ics_export" | "calendar_clear"; source?: "link" | "text" | "image" | "ics"; outcome: "success" | "empty" | "error"; candidateBucket?: "0" | "1" | "2-5" | "6+" };
const candidateBucket = (count: number): NonNullable<UsageMetric["candidateBucket"]> => count === 0 ? "0" : count === 1 ? "1" : count <= 5 ? "2-5" : "6+";
const MIN_CALENDAR_YEAR = 1000;
const MAX_CALENDAR_YEAR = 9999;
const isoDate = (date: Date) => {
  const y = date.getFullYear(); const m = String(date.getMonth() + 1).padStart(2, "0"); const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};
// Date's numeric constructor treats years 0–99 as 1900–1999. Using
// setFullYear lets the calendar support the full four-digit ISO range.
const calendarDate = (year: number, month: number, day = 1) => { const date = new Date(0); date.setHours(0, 0, 0, 0); date.setFullYear(year, month, day); return date; };
const monthStart = (date: Date) => calendarDate(date.getFullYear(), date.getMonth(), 1);
const shiftMonth = (date: Date, amount: number) => { const candidate = calendarDate(date.getFullYear(), date.getMonth() + amount, 1); if (candidate.getFullYear() < MIN_CALENDAR_YEAR) return calendarDate(MIN_CALENDAR_YEAR, 0); if (candidate.getFullYear() > MAX_CALENDAR_YEAR) return calendarDate(MAX_CALENDAR_YEAR, 11); return candidate; };
const shiftYear = (date: Date, amount: number) => calendarDate(Math.min(MAX_CALENDAR_YEAR, Math.max(MIN_CALENDAR_YEAR, date.getFullYear() + amount)), date.getMonth(), 1);
const validIsoDate = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  if (year < MIN_CALENDAR_YEAR || year > MAX_CALENDAR_YEAR) return null;
  const date = calendarDate(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
};
// Date inputs are temporarily blank while someone types. Never pass that
// in-progress value to Intl.DateTimeFormat, which throws on Invalid Date.
const fromIso = (value: string) => validIsoDate(value) || new Date(today.getFullYear(), today.getMonth(), today.getDate());
const formatLongDate = (value: string) => { const date = validIsoDate(value); return date ? longDateFormatter.format(date) : "Choose a date"; };
const displayTime = (time: string) => { const [hour, minute] = time.split(":").map(Number); const suffix = hour >= 12 ? "PM" : "AM"; return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${suffix}`; };
const weekdayCodes = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
type SourceKind = "link" | "text" | "image";
type TextReview = { lines: { index: number; status: "evidence" | "noise" | "neutral"; fields: string[] }[] };
type StorageNotice = { reason: "import" | "reload" | "reminder"; autoDismiss: boolean };
type ImportSelection = { allCandidates: ExtractedEvent[]; includedIds: string[]; monitor?: { url: string; cadence: MonitorCadence } };
type Palette = "forest" | "ocean" | "plum" | "sunset" | "rose" | "indigo";
type Theme = "light" | "dark";
const threeDays = 3 * 24 * 60 * 60 * 1000;
const storageKey = (suffix: string) => `event-scanner-planner-${suffix}`;
const formatActivityDate = (value: string | null) => value ? activityDateFormatter.format(new Date(value)) : "Not yet";
const occursOnDate = (event: CalendarEvent, date: string) => {
  const endDate = event.endDate || event.date;
  if (date >= event.date && date <= endDate) return true;
  if (!event.recurrenceRule?.toUpperCase().includes("FREQ=WEEKLY")) return false;
  const byDay = event.recurrenceRule.match(/BYDAY=([A-Z]{2})/i)?.[1]?.toUpperCase();
  return Boolean(byDay && date >= event.date && weekdayCodes[fromIso(date).getDay()] === byDay);
};

function Icon({ name, size = 16 }: { name: "calendar" | "download" | "upload" | "plus" | "chevron" | "close" | "trash" | "clock" | "pin" | "spark" | "refresh"; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    calendar: <><rect x="3" y="4" width="14" height="14" rx="2"/><path d="M8 2v4M16 2v4M3 9h14"/></>,
    download: <><path d="M12 3v11M7 10l5 5 5-5"/><path d="M4 20h16"/></>,
    upload: <><path d="M12 15V4M7 9l5-5 5 5"/><path d="M4 20h16"/></>,
    plus: <><path d="M12 5v14M5 12h14"/></>,
    chevron: <path d="m9 18 6-6-6-6"/>,
    close: <><path d="m6 6 12 12M18 6 6 18"/></>,
    trash: <><path d="M4 7h16M10 11v5M14 11v5"/><path d="m7 7 1 13h8l1-13M9 7l1-3h4l1 3"/></>,
    clock: <><circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/></>,
    pin: <><path d="m8 4 8 0-1 5 2 2-5 1v7l-1 1-1-1v-7l-5-1 2-2z"/></>,
    spark: <><path d="m12 3 1.5 6.5L20 11l-6.5 1.5L12 19l-1.5-6.5L4 11l6.5-1.5z"/></>,
    refresh: <><path d="M20 11a8 8 0 1 0 2 5"/><path d="M20 4v7h-7"/></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

export default function Home() {
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [eventsReady, setEventsReady] = useState(false);
  const [viewDate, setViewDate] = useState(monthStart(today));
  const [calendarMode, setCalendarMode] = useState<"month" | "year">("month");
  const [dayViewDate, setDayViewDate] = useState<string | null>(null);
  const [editingYear, setEditingYear] = useState(false);
  const [yearInput, setYearInput] = useState(String(today.getFullYear()));
  const [selected, setSelected] = useState<CalendarEvent | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CalendarEvent | null>(null);
  const [clearIntent, setClearIntent] = useState<"calendar" | "import" | null>(null);
  const [openMenu, setOpenMenu] = useState<"import" | "export" | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [sourceKind, setSourceKind] = useState<SourceKind>("link");
  const [sourceUrl, setSourceUrl] = useState("");
  const [sourceText, setSourceText] = useState("");
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceError, setSourceError] = useState("");
  const [sourceEvents, setSourceEvents] = useState<ExtractedEvent[]>([]);
  const [sourceTextReview, setSourceTextReview] = useState<TextReview | null>(null);
  const [toast, setToast] = useState("");
  const [storageNotice, setStorageNotice] = useState<StorageNotice | null>(null);
  const [lastImportedAt, setLastImportedAt] = useState<string | null>(null);
  const [lastExportedAt, setLastExportedAt] = useState<string | null>(null);
  const [monitoredSources, setMonitoredSources] = useState<MonitoredSource[]>([]);
  const [pendingMonitorReviews, setPendingMonitorReviews] = useState<PendingMonitorReview[]>([]);
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [activeMonitorReviewId, setActiveMonitorReviewId] = useState<string | null>(null);
  const [monitorReady, setMonitorReady] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [palette, setPalette] = useState<Palette>("forest");
  const [theme, setTheme] = useState<Theme>("light");
  const monitoredSourcesRef = useRef<MonitoredSource[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const todayString = isoDate(today);

  useEffect(() => {
    const firstSeen = window.localStorage.getItem(storageKey("first-seen-at"));
    const now = Date.now();
    if (!firstSeen) window.localStorage.setItem(storageKey("first-seen-at"), String(now));
    setLastImportedAt(window.localStorage.getItem(storageKey("last-imported-at")));
    setLastExportedAt(window.localStorage.getItem(storageKey("last-exported-at")));
    const saved = window.localStorage.getItem(storageKey("events"));
    let hasEvents = false;
    if (saved) { try { const storedEvents = JSON.parse(saved) as CalendarEvent[]; if (!Array.isArray(storedEvents)) throw new Error("Invalid stored events"); hasEvents = storedEvents.length > 0; setEvents(storedEvents); } catch { window.localStorage.removeItem(storageKey("events")); } }
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (hasEvents && navigation?.type === "reload" && !window.localStorage.getItem(storageKey("reload-notice-seen"))) { window.localStorage.setItem(storageKey("reload-notice-seen"), "true"); setStorageNotice({ reason: "reload", autoDismiss: false }); }
    else if (hasEvents && firstSeen && now - Number(firstSeen) >= threeDays && !window.localStorage.getItem(storageKey("reminder-notice-seen"))) { window.localStorage.setItem(storageKey("reminder-notice-seen"), "true"); setStorageNotice({ reason: "reminder", autoDismiss: false }); }
    try { setMonitoredSources(JSON.parse(window.localStorage.getItem(storageKey("monitored-sources")) || "[]") as MonitoredSource[]); setPendingMonitorReviews(JSON.parse(window.localStorage.getItem(storageKey("monitor-reviews")) || "[]") as PendingMonitorReview[]); } catch { window.localStorage.removeItem(storageKey("monitored-sources")); window.localStorage.removeItem(storageKey("monitor-reviews")); }
    try { const preferences = JSON.parse(window.localStorage.getItem(storageKey("preferences")) || "{}"); if (["forest", "ocean", "plum", "sunset", "rose", "indigo"].includes(preferences.palette)) setPalette(preferences.palette as Palette); if (["light", "dark"].includes(preferences.theme)) setTheme(preferences.theme); } catch { window.localStorage.removeItem(storageKey("preferences")); }
    setMonitorReady(true);
    setEventsReady(true);
  }, []);
  useEffect(() => { if (eventsReady) window.localStorage.setItem(storageKey("events"), JSON.stringify(events)); }, [events, eventsReady]);
  useEffect(() => { monitoredSourcesRef.current = monitoredSources; if (monitorReady) window.localStorage.setItem(storageKey("monitored-sources"), JSON.stringify(monitoredSources)); }, [monitoredSources, monitorReady]);
  useEffect(() => { if (monitorReady) window.localStorage.setItem(storageKey("monitor-reviews"), JSON.stringify(pendingMonitorReviews)); }, [pendingMonitorReviews, monitorReady]);
  useEffect(() => { if (monitorReady) window.localStorage.setItem(storageKey("preferences"), JSON.stringify({ palette, theme })); }, [palette, theme, monitorReady]);
  useEffect(() => { if (!toast) return; const id = window.setTimeout(() => setToast(""), 2500); return () => window.clearTimeout(id); }, [toast]);
  useEffect(() => { if (!storageNotice?.autoDismiss) return; const id = window.setTimeout(() => setStorageNotice(null), 7500); return () => window.clearTimeout(id); }, [storageNotice]);

  const days = useMemo(() => {
    const first = monthStart(viewDate);
    const start = new Date(first); start.setDate(first.getDate() - first.getDay());
    return Array.from({ length: 42 }, (_, index) => { const date = new Date(start); date.setDate(start.getDate() + index); return date; });
  }, [viewDate]);
  const upcoming = useMemo(() => events.filter((event) => event.date >= todayString).sort((a, b) => `${a.date}${a.startTime}`.localeCompare(`${b.date}${b.startTime}`)).slice(0, 3), [events, todayString]);
  const eventsFor = (date: string) => events.filter((event) => occursOnDate(event, date)).map((event) => ({ ...event, date })).sort((a, b) => a.startTime.localeCompare(b.startTime));
  const recordUsage = (metric: UsageMetric) => { if (!analyticsEnabled) return; void fetch("/api/usage", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(metric) }).catch(() => undefined); };
  const markImported = () => { const importedAt = new Date().toISOString(); window.localStorage.setItem(storageKey("last-imported-at"), importedAt); setLastImportedAt(importedAt); setStorageNotice({ reason: "import", autoDismiss: true }); };
  const markExported = () => { const exportedAt = new Date().toISOString(); window.localStorage.setItem(storageKey("last-exported-at"), exportedAt); setLastExportedAt(exportedAt); };
  const monitorCheckInProgress = useRef(false);
  const checkMonitoredSources = useCallback(async (automatic: boolean) => {
    if (monitorCheckInProgress.current) return;
    const now = Date.now();
    const due = monitoredSourcesRef.current.filter((source) => !automatic || new Date(source.retryAt || source.nextCheckAt).getTime() <= now).slice(0, automatic ? 5 : 20);
    if (!due.length) return;
    monitorCheckInProgress.current = true;
    let failed = 0;
    try {
      for (const source of due) {
        try {
          const response = await fetch("/api/extract", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: source.url }) });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || "Could not check this source");
          const review = prepareReview(source, result.events || []);
          const checkedAt = new Date().toISOString();
          setMonitoredSources((current) => current.map((item) => item.id === source.id ? { ...item, lastCheckedAt: checkedAt, nextCheckAt: new Date(Date.now() + cadenceMilliseconds[item.cadence]).toISOString(), retryAt: undefined, failureCount: 0 } : item));
          if (review.newCount || review.changedCount || review.removedCount || review.conflictCount) setPendingMonitorReviews((current) => [{ id: crypto.randomUUID(), sourceId: source.id, createdAt: checkedAt, ...review }, ...current.filter((item) => item.sourceId !== source.id)]);
        } catch {
          failed += 1;
          setMonitoredSources((current) => current.map((item) => {
            if (item.id !== source.id) return item;
            const failureCount = item.failureCount + 1;
            const retryHours = Math.min(24, 2 ** Math.min(failureCount - 1, 4));
            return { ...item, failureCount, retryAt: new Date(Date.now() + retryHours * 60 * 60 * 1000).toISOString() };
          }));
        }
      }
    } finally {
      monitorCheckInProgress.current = false;
      if (failed) setToast(`${failed} monitored source${failed === 1 ? "" : "s"} could not be checked and will retry later`);
    }
  }, []);
  useEffect(() => {
    if (!monitorReady) return;
    void checkMonitoredSources(true);
    const hourly = window.setInterval(() => { if (document.visibilityState === "visible") void checkMonitoredSources(true); }, 60 * 60 * 1000);
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      const key = storageKey("last-monitor-visibility-check"); const last = Number(window.localStorage.getItem(key) || "0");
      if (Date.now() - last < 60 * 60 * 1000) return;
      window.localStorage.setItem(key, String(Date.now())); void checkMonitoredSources(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.clearInterval(hourly); document.removeEventListener("visibilitychange", onVisibility); };
  }, [checkMonitoredSources, monitorReady]);

  const saveEvent = (event: CalendarEvent) => {
    event = { ...event, endDate: event.endDate || event.date };
    if (!validIsoDate(event.date) || !validIsoDate(event.endDate)) { setToast("Choose a complete, valid date before saving"); return; }
    if (event.endDate < event.date) { setToast("The end date cannot be before the start date"); return; }
    if (!event.allDay && event.endDate === event.date && event.endTime <= event.startTime) { setToast("The end time must be after the start time"); return; }
    setEvents((current) => current.some((item) => item.id === event.id) ? current.map((item) => item.id === event.id ? event : item) : [...current, event]);
    setSelected(null); setToast(event.id.startsWith("imported") ? "Events imported" : "Event saved");
  };
  const deleteEvent = (id: string) => { setEvents((current) => current.filter((event) => event.id !== id)); setDeleteTarget(null); setSelected(null); setToast("Event removed"); };
  const requestDelete = (id: string) => { const event = events.find((candidate) => candidate.id === id) || selected; if (!event) return; setSelected(null); setDeleteTarget(event); };
  const requestClearCalendar = (intent: "calendar" | "import") => { setOpenMenu(null); setClearIntent(intent); };
  const clearCalendar = () => {
    const eventCount = events.length;
    setEvents([]); setSelected(null); setDayViewDate(null); setClearIntent(null);
    recordUsage({ action: "calendar_clear", outcome: eventCount ? "success" : "empty" });
    setToast(eventCount ? `Cleared ${eventCount} event${eventCount === 1 ? "" : "s"}` : "Calendar is already empty");
  };
  const confirmClearCalendar = () => {
    const shouldImport = clearIntent === "import";
    clearCalendar();
    if (shouldImport) fileInput.current?.click();
  };
  const exportEvents = () => {
    const blob = new Blob([eventsToIcal(events)], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = "event-scanner-planner.ics"; link.click(); URL.revokeObjectURL(url); setToast(`${events.length} event${events.length === 1 ? "" : "s"} exported`);
    if (events.length) markExported();
    recordUsage({ action: "ics_export", source: "ics", outcome: events.length ? "success" : "empty", candidateBucket: candidateBucket(events.length) });
  };
  const importEvents = async (change: ChangeEvent<HTMLInputElement>) => {
    const file = change.target.files?.[0]; if (!file) return; const text = await file.text(); const incoming = icalToEvents(text); setEvents((current) => [...current, ...incoming]); setToast(`${incoming.length} event${incoming.length === 1 ? "" : "s"} imported`); if (incoming.length) markImported(); recordUsage({ action: "ics_import", source: "ics", outcome: incoming.length ? "success" : "empty", candidateBucket: candidateBucket(incoming.length) }); change.target.value = "";
  };
  const extractSource = async (input: { url?: string; text?: string }, source: SourceKind = input.url ? "link" : "text") => {
    setSourceLoading(true); setSourceError(""); setSourceEvents([]); setSourceTextReview(null);
    try {
      const response = await fetch("/api/extract", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...input, source }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not extract events");
      const found = result.events || []; setSourceEvents(found); setSourceTextReview(result.textReview || null); recordUsage({ action: "smart_import_scan", source, outcome: found.length ? "success" : "empty", candidateBucket: candidateBucket(found.length) });
    } catch (error) { setSourceError(error instanceof Error ? error.message : "Could not extract events"); recordUsage({ action: "smart_import_scan", source, outcome: "error" }); }
    finally { setSourceLoading(false); }
  };
  const importExtracted = (incoming: ExtractedEvent[], selection?: ImportSelection) => {
    const activeReview = activeMonitorReviewId ? pendingMonitorReviews.find((review) => review.id === activeMonitorReviewId) : undefined;
    if (activeReview) {
      const source = monitoredSourcesRef.current.find((item) => item.id === activeReview.sourceId);
      if (source && selection) {
        const selectedIds = new Set(selection.includedIds);
        const previousByKey = new Map(source.candidates.map((candidate) => [candidate.key, candidate]));
        const nextCandidates = selection.allCandidates.map((event) => {
          const previous = event.monitorPreviousKey ? previousByKey.get(event.monitorPreviousKey) : undefined;
          const included = selectedIds.has(event.id);
          return { key: sourceCandidateKey(event), event, included, calendarEventId: included ? previous?.calendarEventId || crypto.randomUUID() : undefined, selectedAlternatives: selectedAlternatives(event) } satisfies MonitoredCandidate;
        });
        const updates = nextCandidates.filter((candidate) => candidate.included && candidate.calendarEventId).map((candidate) => ({ ...candidate.event, id: candidate.calendarEventId!, monitorSourceId: source.id, monitorEventKey: candidate.key }));
        const retainedIds = new Set(updates.map((event) => event.id));
        setEvents((current) => {
          const next = current.map((event) => event.monitorSourceId === source.id && !retainedIds.has(event.id) ? { ...event, monitorSourceId: undefined, monitorEventKey: undefined } : event);
          updates.forEach((update) => { const index = next.findIndex((event) => event.id === update.id); if (index >= 0) next[index] = update; else next.push(update); });
          return next;
        });
        setMonitoredSources((current) => current.map((item) => item.id === source.id ? { ...item, candidates: nextCandidates } : item));
        setPendingMonitorReviews((current) => current.filter((review) => review.id !== activeReview.id));
        setToast("Monitored source updates applied");
      }
      setActiveMonitorReviewId(null);
    } else {
      const monitor = selection?.monitor;
      const sourceId = monitor ? crypto.randomUUID() : undefined;
      const imported = sourceId ? incoming.map((event) => ({ ...event, monitorSourceId: sourceId, monitorEventKey: sourceCandidateKey(event) })) : incoming;
      setEvents((current) => [...current, ...imported]);
      if (monitor && sourceId && selection) {
        const includedIds = new Set(selection.includedIds);
        const importedByKey = new Map(imported.map((event) => [sourceCandidateKey(event), event.id]));
        const startedAt = new Date().toISOString();
        setMonitoredSources((current) => [...current, { id: sourceId, url: monitor.url, cadence: monitor.cadence, lastCheckedAt: startedAt, nextCheckAt: new Date(Date.now() + cadenceMilliseconds[monitor.cadence]).toISOString(), failureCount: 0, candidates: selection.allCandidates.map((event) => ({ key: sourceCandidateKey(event), event, included: includedIds.has(event.id), calendarEventId: includedIds.has(event.id) ? importedByKey.get(sourceCandidateKey(event)) : undefined, selectedAlternatives: selectedAlternatives(event) })) }]);
      }
      recordUsage({ action: "smart_import_complete", source: sourceKind, outcome: incoming.length ? "success" : "empty", candidateBucket: candidateBucket(incoming.length) });
      setToast(`${incoming.length} event${incoming.length === 1 ? "" : "s"} imported`);
    }
    setSourceOpen(false); setSourceKind("link"); setSourceUrl(""); setSourceText(""); setSourceEvents([]); setSourceError("");
  };
  const openMonitorReview = (review: PendingMonitorReview) => {
    const source = monitoredSourcesRef.current.find((item) => item.id === review.sourceId);
    if (!source) return;
    setActiveMonitorReviewId(review.id); setSourceKind("link"); setSourceUrl(source.url); setSourceText(""); setSourceEvents(review.events); setSourceError(""); setSourceOpen(true); setMonitorOpen(false);
  };
  const openSourceImport = () => { setActiveMonitorReviewId(null); setSourceKind("link"); setSourceUrl(""); setSourceText(""); setSourceEvents([]); setSourceTextReview(null); setSourceError(""); setSourceLoading(false); setSourceOpen(true); };
  const closeSourceImport = () => { setSourceOpen(false); setSourceKind("link"); setSourceUrl(""); setSourceText(""); setSourceEvents([]); setSourceTextReview(null); setSourceError(""); setSourceLoading(false); };
  const changeSourceKind = (kind: SourceKind) => { setSourceKind(kind); setSourceEvents([]); setSourceTextReview(null); setSourceError(""); setSourceLoading(false); };
const openNew = (date = todayString) => {
  if (!validIsoDate(date)) { setToast(`Choose a date from ${MIN_CALENDAR_YEAR} to ${MAX_CALENDAR_YEAR}`); return; }
  setSelected({ ...emptyEvent(date), id: `event-${Date.now()}` });
};
  const goToday = () => setViewDate(monthStart(today));
  const goToDate = (date: string) => { const parsed = validIsoDate(date); if (parsed) setViewDate(monthStart(parsed)); };
  const openDayView = (date: string) => { if (!validIsoDate(date)) return; goToDate(date); setDayViewDate(date); };
  const submitYear = () => {
    const year = Number(yearInput);
    if (!Number.isInteger(year) || year < MIN_CALENDAR_YEAR || year > MAX_CALENDAR_YEAR) { setYearInput(String(viewDate.getFullYear())); setEditingYear(false); setToast(`Enter a year from ${MIN_CALENDAR_YEAR} to ${MAX_CALENDAR_YEAR}`); return; }
    setViewDate(calendarDate(year, viewDate.getMonth(), 1)); setEditingYear(false);
  };

  return <div className="app-shell" data-palette={palette} data-theme={theme}>
    <header className="topbar"><div className="mx-auto flex h-full max-w-[1440px] items-center justify-between px-[42px] max-[620px]:px-[18px]">
      <div className="flex items-center gap-3"><div className="brand-mark">E</div><div><div className="serif text-[18px] tracking-[-.03em]">EventScannerPlanner</div><div className="hide-mobile text-[9px] uppercase tracking-[.17em] text-[#91a098]">Easy Calendar Builder + Importer</div></div></div>
    </div></header>
    {storageNotice && <div className="storage-notice" role="status"><div className="storage-notice-inner"><div><strong>{storageNotice.reason === "import" ? "Saved in this browser" : "Your calendar is local to this browser"}</strong><span>{storageNotice.reason === "import" ? "Export an .ics backup whenever you want a copy outside this browser." : storageNotice.reason === "reload" ? "Your events were restored after this refresh. Export a backup if you need to move or protect them." : "Export an .ics backup to keep a copy outside this browser."}</span></div><div className="storage-notice-actions"><button type="button" className="storage-backup" onClick={exportEvents}>Export backup</button><button type="button" className="storage-notice-close" aria-label="Dismiss storage reminder" onClick={() => setStorageNotice(null)}><Icon name="close" size={15}/></button></div></div></div>}
    <main className="page-grid">
      <aside className="sidebar">
        <div className="sidebar-nav"><div className="nav-label mb-3">Workspace</div><button className="sidebar-link active"><Icon name="calendar" size={15}/> My calendar</button><button className="sidebar-link" onClick={openSourceImport}><Icon name="spark" size={15}/> Smart import</button><button className="sidebar-link" onClick={() => setMonitorOpen(true)}><Icon name="refresh" size={15}/> Monitored sources{pendingMonitorReviews.length ? <span className="monitor-count">{pendingMonitorReviews.length}</span> : null}</button><button className="sidebar-link"><Icon name="pin" size={15}/> Saved places</button><button className="sidebar-link sidebar-details" onClick={() => setDetailsOpen(true)}>Details</button></div>
        <div className="calendar-mini"><div className="mb-3 flex items-center justify-between"><span className="serif text-[15px]">{monthFormatter.format(viewDate)}</span><div className="flex gap-1"><button className="button icon !min-h-[25px] !h-[25px] !w-[25px]" aria-label="Previous month" onClick={() => setViewDate(shiftMonth(viewDate, -1))}><span className="rotate-180"><Icon name="chevron" size={12}/></span></button><button className="button icon !min-h-[25px] !h-[25px] !w-[25px]" aria-label="Next month" onClick={() => setViewDate(shiftMonth(viewDate, 1))}><Icon name="chevron" size={12}/></button></div></div><MiniCalendar viewDate={viewDate} todayString={todayString} onChoose={openDayView}/></div>
        <div className="sidebar-note mt-9 pt-5"><div className="nav-label mb-3">Quick notes</div><p className="text-[12px] leading-[1.6]">Import an <strong className="font-bold">.ics</strong> file from any calendar app to bring your plans into this calendar.</p></div>
      </aside>
      <section className="content">
        <div className="content-head"><div><h1 className="title serif">Make room for what matters.</h1></div><div className="actions"><input ref={fileInput} type="file" accept=".ics,text/calendar" className="hidden" onChange={importEvents}/><button className="button smart-import" onClick={openSourceImport}><Icon name="spark" size={14}/> Smart import <span className="smart-import-dot"/></button><div className="split-action"><button className="button split-main" onClick={() => { setOpenMenu(null); fileInput.current?.click(); }}><Icon name="download" size={14}/> Import .ics</button><button type="button" className="button split-caret" aria-label="More import options" aria-expanded={openMenu === "import"} onClick={() => setOpenMenu((menu) => menu === "import" ? null : "import")}><Icon name="chevron" size={13}/></button>{openMenu === "import" && <div className="action-menu"><button type="button" onClick={() => requestClearCalendar("import")}>Clear and import</button></div>}</div><div className="split-action"><button className="button split-main" onClick={() => { setOpenMenu(null); exportEvents(); }}><Icon name="upload" size={14}/> Export .ics</button><button type="button" className="button split-caret" aria-label="More export options" aria-expanded={openMenu === "export"} onClick={() => setOpenMenu((menu) => menu === "export" ? null : "export")}><Icon name="chevron" size={13}/></button>{openMenu === "export" && <div className="action-menu"><button type="button" onClick={() => setOpenMenu(null)}>Select events</button></div>}</div><button className="button clear-calendar" onClick={() => requestClearCalendar("calendar")}><Icon name="trash" size={14}/> Clear calendar</button><button className="button primary" onClick={() => openNew()}><Icon name="plus" size={15}/> Add event</button></div></div>
        <div className="calendar-card"><div className="calendar-toolbar"><div className="flex items-center gap-3"><button className="button icon" aria-label={calendarMode === "month" ? "Previous month" : "Previous year"} onClick={() => setViewDate(calendarMode === "month" ? shiftMonth(viewDate, -1) : shiftYear(viewDate, -1))}><span className="rotate-180"><Icon name="chevron" size={15}/></span></button><button className="button icon" aria-label={calendarMode === "month" ? "Next month" : "Next year"} onClick={() => setViewDate(calendarMode === "month" ? shiftMonth(viewDate, 1) : shiftYear(viewDate, 1))}><Icon name="chevron" size={15}/></button><button className="button !min-h-[33px] !px-3" onClick={goToday}>Today</button></div><div className="month-name">{calendarMode === "month" && <span>{monthOnlyFormatter.format(viewDate)} </span>}{editingYear ? <input className="year-jump" type="number" min={MIN_CALENDAR_YEAR} max={MAX_CALENDAR_YEAR} value={yearInput} autoFocus aria-label="Jump to year" onChange={(e) => setYearInput(e.target.value)} onBlur={submitYear} onKeyDown={(e) => { if (e.key === "Enter") submitYear(); if (e.key === "Escape") { setYearInput(String(viewDate.getFullYear())); setEditingYear(false); } }}/> : <button type="button" className="year-button" onClick={() => { setYearInput(String(viewDate.getFullYear())); setEditingYear(true); }} aria-label="Type a year to jump to">{viewDate.getFullYear()}</button>}</div><div className="toolbar-actions"><span className="hidden text-[11px] text-[#84918a] sm:inline">{calendarMode === "month" ? "Month view" : "Year view"}</span><button className="button icon" aria-label={calendarMode === "month" ? "Switch to year view" : "Switch to month view"} onClick={() => setCalendarMode((mode) => mode === "month" ? "year" : "month")}><Icon name="calendar" size={15}/></button></div></div>{calendarMode === "month" ? <><div className="week-head">{["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].map((day) => <div key={day}>{day}</div>)}</div><div className="month-grid">{days.map((date) => { const dateString = isoDate(date); const dayEvents = eventsFor(dateString); return <div className={`day-cell ${date.getMonth() !== viewDate.getMonth() ? "outside" : ""} ${dateString === todayString ? "today" : ""}`} key={dateString} onClick={() => openDayView(dateString)}><div className="day-number"><button type="button" className={`day-date ${dateString === todayString ? "today-dot" : ""}`} onClick={(e) => { e.stopPropagation(); openDayView(dateString); }} aria-label={`Show day view for ${dateString}`}>{date.getDate()}</button><button className="day-add" onClick={(e) => { e.stopPropagation(); openNew(dateString); }} aria-label={`Add event on ${dateString}`}>+</button></div>{dayEvents.map((event) => <button key={`${event.id}-${dateString}`} className="event-chip" style={{ borderColor: colorMap[event.color].border, background: colorMap[event.color].background }} onClick={(e) => { e.stopPropagation(); const original = events.find((item) => item.id === event.id) || event; setSelected({ ...original, endDate: original.endDate || original.date }); }}><span className="event-time">{event.allDay ? "All day" : displayTime(event.startTime)}</span>{event.title}</button>)}</div>; })}</div></> : <YearView year={viewDate.getFullYear()} events={events} todayString={todayString} onChoose={(date) => { setCalendarMode("month"); openDayView(date); }}/>}</div>
        <div className="legend"><span className="legend-future" aria-hidden="true"><i className="legend-dot bg-[#4b9477]"/> Personal</span><span className="legend-future" aria-hidden="true"><i className="legend-dot bg-[#d6a72c]"/> Important</span><span className="ml-auto">{events.length} total event{events.length === 1 ? "" : "s"}</span></div>
        <section className="upcoming"><div className="section-heading"><h2>Coming up</h2><span>Next on your calendar</span></div>{upcoming.length ? <div className="upcoming-list">{upcoming.map((event) => <button key={event.id} className="upcoming-card text-left" onClick={() => { setSelected(event); setViewDate(monthStart(fromIso(event.date))); }}><div className="upcoming-date">{shortDateFormatter.format(fromIso(event.date))} · {displayTime(event.startTime)}</div><h3>{event.title}</h3><p>{event.location || "No location added"}</p></button>)}</div> : <div className="empty">No upcoming events yet. Add one to start shaping your week.</div>}</section>
      </section>
    </main>
    <footer className="app-footer"><div className="app-footer-inner"><p>Your events are stored in this browser and are not saved without exporting.</p><div className="footer-status"><span>Last import <strong>{formatActivityDate(lastImportedAt)}</strong></span><span>Last backup <strong>{formatActivityDate(lastExportedAt)}</strong></span></div><button type="button" className="details-button" onClick={() => setDetailsOpen(true)}>Details</button></div></footer>
    {pendingMonitorReviews.length > 0 && <button type="button" className="fixed bottom-5 right-5 z-30 rounded-lg border border-[#b9d8c1] bg-white px-4 py-3 text-left shadow-lg" onClick={() => setMonitorOpen(true)}><span className="block text-[12px] font-bold text-[#315c48]">{pendingMonitorReviews.length} source{pendingMonitorReviews.length === 1 ? " has" : "s have"} changes</span><span className="mt-1 block text-[11px] text-[#718078]">Review before updating your calendar</span></button>}
    {detailsOpen && <DetailsModal palette={palette} theme={theme} onPaletteChange={setPalette} onThemeChange={setTheme} onClose={() => setDetailsOpen(false)}/>} {selected && <EventModal event={selected} onClose={() => setSelected(null)} onSave={saveEvent} onDelete={requestDelete}/>} {deleteTarget && <DeleteConfirmation event={deleteTarget} onCancel={() => setDeleteTarget(null)} onConfirm={() => deleteEvent(deleteTarget.id)}/>} {clearIntent && <ClearCalendarConfirmation eventCount={events.length} intent={clearIntent} onCancel={() => setClearIntent(null)} onConfirm={confirmClearCalendar}/>} {dayViewDate && <DayView date={dayViewDate} events={eventsFor(dayViewDate)} onClose={() => setDayViewDate(null)} onAdd={() => { setDayViewDate(null); openNew(dayViewDate); }} onSelect={(id) => { const event = events.find((item) => item.id === id); if (event) { setDayViewDate(null); setSelected({ ...event, endDate: event.endDate || event.date }); } }}/>} {monitorOpen && <MonitorModal sources={monitoredSources} reviews={pendingMonitorReviews} onClose={() => setMonitorOpen(false)} onReview={openMonitorReview} onCheck={() => void checkMonitoredSources(false)}/>} {sourceOpen && <SourceModal kind={sourceKind} url={sourceUrl} text={sourceText} textReview={sourceTextReview} events={sourceEvents} loading={sourceLoading} error={sourceError} reviewing={Boolean(activeMonitorReviewId)} previouslyIncludedKeys={activeMonitorReviewId ? (monitoredSources.find((source) => source.id === pendingMonitorReviews.find((review) => review.id === activeMonitorReviewId)?.sourceId)?.candidates.filter((candidate) => candidate.included).map((candidate) => candidate.key) || []) : []} previouslyExcludedKeys={activeMonitorReviewId ? (monitoredSources.find((source) => source.id === pendingMonitorReviews.find((review) => review.id === activeMonitorReviewId)?.sourceId)?.candidates.filter((candidate) => !candidate.included).map((candidate) => candidate.key) || []) : []} onKindChange={changeSourceKind} onUrlChange={setSourceUrl} onTextChange={setSourceText} onTextReviewChange={setSourceTextReview} onExtract={extractSource} onClose={() => { setActiveMonitorReviewId(null); closeSourceImport(); }} onImport={importExtracted} onEventsChange={setSourceEvents}/>} {toast && <div className="toast">{toast}</div>}
  </div>;
}

function MiniCalendar({ viewDate, todayString, onChoose }: { viewDate: Date; todayString: string; onChoose: (date: string) => void }) {
  const first = monthStart(viewDate); const start = new Date(first); start.setDate(1 - first.getDay());
  return <div className="mini-grid"><div className="col-span-7 mb-1 grid grid-cols-7">{["S","M","T","W","T","F","S"].map((day, i) => <span key={`${day}-${i}`}>{day}</span>)}</div>{Array.from({ length: 35 }, (_, i) => { const date = new Date(start); date.setDate(start.getDate() + i); const value = isoDate(date); return <button type="button" key={value} className={`mini-day ${value === todayString ? "today" : ""} ${date.getMonth() !== viewDate.getMonth() ? "opacity-40" : ""}`} aria-label={`Show ${value}`} onClick={() => onChoose(value)}>{date.getDate()}</button>; })}</div>;
}

function YearView({ year, events, todayString, onChoose }: { year: number; events: CalendarEvent[]; todayString: string; onChoose: (date: string) => void }) {
  return <div className="year-grid">{Array.from({ length: 12 }, (_, month) => { const first = calendarDate(year, month); const start = new Date(first); start.setDate(1 - first.getDay()); return <section className="year-month" key={month}><h3>{monthOnlyFormatter.format(first)}</h3><div className="year-weekdays">{["S", "M", "T", "W", "T", "F", "S"].map((day, index) => <span key={`${day}-${index}`}>{day}</span>)}</div><div className="year-days">{Array.from({ length: 42 }, (_, index) => { const date = new Date(start); date.setDate(start.getDate() + index); const value = isoDate(date); const count = events.filter((event) => occursOnDate(event, value)).length; return <button type="button" className={`${date.getMonth() !== month ? "outside" : ""} ${value === todayString ? "today" : ""}`} key={value} aria-label={`Show ${value}${count ? `, ${count} event${count === 1 ? "" : "s"}` : ""}`} onClick={() => onChoose(value)}>{date.getDate()}{count > 0 && <i/>}</button>; })}</div></section>; })}</div>;
}

function DayView({ date, events, onClose, onAdd, onSelect }: { date: string; events: CalendarEvent[]; onClose: () => void; onAdd: () => void; onSelect: (id: string) => void }) {
  const sortedEvents = [...events].sort((left, right) => Number(Boolean(right.allDay)) - Number(Boolean(left.allDay)) || left.startTime.localeCompare(right.startTime));
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}><div className="modal day-modal"><div className="modal-head"><div><h2>{formatLongDate(date)}</h2><p>{events.length} event{events.length === 1 ? "" : "s"} scheduled</p></div><button type="button" className="button icon !border-0" onClick={onClose}><Icon name="close" size={17}/></button></div><div className="modal-body"><div className="mb-4 flex justify-end"><button type="button" className="button primary" onClick={onAdd}><Icon name="plus" size={14}/> Add event</button></div>{sortedEvents.length ? <div className="day-event-list">{sortedEvents.map((event) => <button type="button" key={event.id} className="day-event" style={{ borderLeftColor: colorMap[event.color].border }} onClick={() => onSelect(event.id)}><div className="day-event-time">{event.allDay ? "All day" : <>{displayTime(event.startTime)}<span>–{displayTime(event.endTime)}</span></>}</div><div><h3>{event.title}</h3>{event.location && <p><Icon name="pin" size={12}/>{event.location}</p>}{event.notes && <p className="day-event-notes">{event.notes}</p>}</div></button>)}</div> : <div className="empty">Nothing scheduled for this day yet.</div>}</div></div></div>;
}

function DeleteConfirmation({ event, onCancel, onConfirm }: { event: CalendarEvent; onCancel: () => void; onConfirm: () => void }) {
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
    <div className="modal delete-modal" role="alertdialog" aria-modal="true" aria-labelledby="delete-event-title">
      <div className="modal-head"><div><h2 id="delete-event-title">Remove event?</h2><p>“{event.title}” will be permanently removed.</p></div><button type="button" className="button icon !border-0" aria-label="Cancel removal" onClick={onCancel}><Icon name="close" size={17}/></button></div>
      <div className="modal-body"><p className="delete-copy">This action cannot be undone.</p><div className="modal-footer"><button type="button" className="button" onClick={onCancel}>Keep event</button><button type="button" className="button delete-confirm" onClick={onConfirm}><Icon name="trash" size={13}/> Remove event</button></div></div>
    </div>
  </div>;
}

function ClearCalendarConfirmation({ eventCount, intent, onCancel, onConfirm }: { eventCount: number; intent: "calendar" | "import"; onCancel: () => void; onConfirm: () => void }) {
  const isImport = intent === "import";
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
    <div className="modal delete-modal" role="alertdialog" aria-modal="true" aria-labelledby="clear-calendar-title">
      <div className="modal-head"><div><h2 id="clear-calendar-title">{isImport ? "Clear and import?" : "Clear calendar?"}</h2><p>{eventCount ? `${eventCount} event${eventCount === 1 ? " will" : "s will"} be permanently removed.` : "Your calendar is already empty."}</p></div><button type="button" className="button icon !border-0" aria-label="Cancel clearing calendar" onClick={onCancel}><Icon name="close" size={17}/></button></div>
      <div className="modal-body"><p className="delete-copy">{isImport ? "After clearing, you can choose an .ics file to add as a fresh calendar." : "This action cannot be undone."}</p><div className="modal-footer"><button type="button" className="button" onClick={onCancel}>Cancel</button><button type="button" className="button delete-confirm" onClick={onConfirm}><Icon name="trash" size={13}/>{isImport ? "Clear and choose file" : "Clear calendar"}</button></div></div>
    </div>
  </div>;
}

function EventModal({ event, onClose, onSave, onDelete }: { event: CalendarEvent; onClose: () => void; onSave: (event: CalendarEvent) => void; onDelete: (id: string) => void }) {
  const [draft, setDraft] = useState({ ...event, endDate: event.endDate || event.date });
  const update = <K extends keyof CalendarEvent>(key: K, value: CalendarEvent[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const monitored = Boolean(event.monitorSourceId);
  const submit = (e: FormEvent) => { e.preventDefault(); if (monitored || !draft.title.trim()) return; onSave({ ...draft, title: draft.title.trim() }); };
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <form className="modal" onSubmit={submit}>
      <div className="modal-head"><div><h2>{monitored ? "Monitored event" : event.title ? "Edit event" : "New event"}</h2><p>{monitored ? "Managed by a source. Review that source to change its data." : formatLongDate(draft.date)}</p></div><button type="button" className="button icon !border-0" onClick={onClose}><Icon name="close" size={17}/></button></div>
      <div className="modal-body">
        <fieldset disabled={monitored} className={monitored ? "opacity-60" : ""}>
        <div className="field"><label htmlFor="title">Event name</label><input id="title" autoFocus value={draft.title} onChange={(e) => update("title", e.target.value)} placeholder="What are you making time for?" required/></div>
        <label className="event-all-day mb-4 flex items-center gap-2 text-[12px]"><input type="checkbox" checked={Boolean(draft.allDay)} onChange={(e) => update("allDay", e.target.checked)}/> All-day event</label>
        <div className="field-row"><div className="field"><label htmlFor="date">Start date</label><input id="date" type="date" min={`${MIN_CALENDAR_YEAR}-01-01`} max={`${MAX_CALENDAR_YEAR}-12-31`} value={draft.date} onChange={(e) => update("date", e.target.value)}/></div><div className={`field ${draft.allDay ? "pointer-events-none opacity-45" : ""}`} aria-disabled={Boolean(draft.allDay)}><label htmlFor="start">Start time</label><input id="start" type="time" disabled={Boolean(draft.allDay)} value={draft.startTime} onChange={(e) => update("startTime", e.target.value)}/></div></div>
        <div className="field-row"><div className="field"><label htmlFor="endDate">End date</label><input id="endDate" type="date" min={`${MIN_CALENDAR_YEAR}-01-01`} max={`${MAX_CALENDAR_YEAR}-12-31`} value={draft.endDate} onChange={(e) => update("endDate", e.target.value)}/></div><div className={`field ${draft.allDay ? "pointer-events-none opacity-45" : ""}`} aria-disabled={Boolean(draft.allDay)}><label htmlFor="end">End time</label><input id="end" type="time" disabled={Boolean(draft.allDay)} value={draft.endTime} onChange={(e) => update("endTime", e.target.value)}/></div></div>
        <div className="field"><label htmlFor="repeat">Repeats</label><select id="repeat" value={draft.recurrenceRule || ""} onChange={(e) => update("recurrenceRule", e.target.value || undefined)}><option value="">Does not repeat</option><option value="FREQ=WEEKLY;BYDAY=SU">Every Sunday</option><option value="FREQ=WEEKLY;BYDAY=MO">Every Monday</option><option value="FREQ=WEEKLY;BYDAY=TU">Every Tuesday</option><option value="FREQ=WEEKLY;BYDAY=WE">Every Wednesday</option><option value="FREQ=WEEKLY;BYDAY=TH">Every Thursday</option><option value="FREQ=WEEKLY;BYDAY=FR">Every Friday</option><option value="FREQ=WEEKLY;BYDAY=SA">Every Saturday</option></select></div>
        <div className="field"><label htmlFor="color">Color</label><div className="swatches pt-2">{(Object.keys(colorMap) as EventColor[]).map((color) => <button type="button" key={color} aria-label={`${color} color`} className={`swatch ${draft.color === color ? "selected" : ""}`} style={{ background: colorMap[color].border }} onClick={() => update("color", color)}/>)}</div></div>
        <div className="field-row"><div className="field"><label htmlFor="locationType">Location type</label><select id="locationType" value={draft.locationType || ""} onChange={(e) => update("locationType", (e.target.value || undefined) as CalendarEvent["locationType"])}><option value="">Unspecified</option><option value="physical">Physical</option><option value="online">Online</option></select></div><div className="field"><label htmlFor="location">Location</label><input id="location" value={draft.location} onChange={(e) => update("location", e.target.value)} placeholder="Room, address, or meeting name"/></div></div>
        <div className="field"><label htmlFor="locationUrl">Location link</label><input id="locationUrl" type="url" value={draft.locationUrl || ""} onChange={(e) => update("locationUrl", e.target.value || undefined)} placeholder="https://… (optional)"/></div>
        <div className="field"><label htmlFor="notes">Notes</label><textarea id="notes" value={draft.notes} onChange={(e) => update("notes", e.target.value)} placeholder="Anything else to remember?"/></div>
        </fieldset>
        <div className="modal-footer">{monitored ? <span className="text-[11px] text-[#68786f]">Edit alternatives in Monitored sources</span> : event.title ? <button type="button" className="danger" onClick={() => onDelete(event.id)}><Icon name="trash" size={13}/> Remove event</button> : <span/>}<div className="footer-actions"><button type="button" className="button" onClick={onClose}>{monitored ? "Close" : "Cancel"}</button>{!monitored && <button type="submit" className="button primary">Save event</button>}</div></div>
      </div>
    </form>
  </div>;
}

function AlternativeChooser({ candidates, onChoose }: { candidates: ExtractedEvent[]; onChoose: (candidate: ExtractedEvent) => void }) {
  return <div className="candidate-interpretations"><div className="candidate-interpretations-label">Possible interpretations</div><div className="flex flex-wrap gap-2">{candidates.map((candidate, index) => <button type="button" className="candidate-interpretation" key={candidate.id} onClick={() => onChoose(candidate)}><span className="font-bold">Use option {index + 1}</span><span className="ml-1">{candidate.date}{candidate.endDate !== candidate.date ? ` → ${candidate.endDate}` : ""} · {displayTime(candidate.startTime)}–{displayTime(candidate.endTime)}{candidate.location ? ` · ${candidate.location}` : ""}</span></button>)}</div></div>;
}

type AlternativeField = "title" | "date" | "endDate" | "startTime" | "endTime" | "allDay" | "location" | "locationUrl" | "recurrenceRule" | "notes";
const alternativeFieldLabel: Record<AlternativeField, string> = { title: "Event name", date: "Start date", endDate: "End date", startTime: "Start time", endTime: "End time", allDay: "Event type", location: "Location", locationUrl: "Location link", recurrenceRule: "Repeats", notes: "Notes" };
const confidenceButtonClass: Record<ExtractedFieldAlternative["confidence"], string> = { high: "confidence-choice high", medium: "confidence-choice medium", low: "confidence-choice low" };
const formatAlternativeValue = (field: AlternativeField, value: string) => {
  if (field.includes("Time")) return displayTime(value);
  if (field === "allDay") return value === "true" ? "All-day" : "Timed";
  if (field === "notes" && value.length > 110) return `${value.slice(0, 107).trim()}…`;
  return value || "None";
};
function FieldAlternativeChooser({ field, currentValue, currentConfidence, alternatives, defaultValue, onChoose }: { field: AlternativeField; currentValue: string; currentConfidence: ExtractedFieldAlternative["confidence"]; alternatives: ExtractedFieldAlternative[]; defaultValue?: string; onChoose: (value: string) => void }) {
  if (!alternatives.length) return null;
  const savedDefault = defaultValue ?? currentValue;
  const choices = [{ value: savedDefault, confidence: currentConfidence, isDefault: true }, ...alternatives.map((alternative) => ({ ...alternative, isDefault: false }))].filter((choice, index, all) => all.findIndex((other) => other.value === choice.value) === index);
  if (!choices.some((choice) => choice.value === currentValue)) choices.push({ value: currentValue, confidence: currentConfidence, isDefault: false });
  return <div className="alternative-chooser"><div className="alternative-label">Possible {alternativeFieldLabel[field]} values</div><div className="alternative-options">{choices.map((choice, index) => { const selected = choice.value === currentValue; return <button type="button" aria-pressed={selected} className={`alternative-choice rounded border text-left transition ${confidenceButtonClass[choice.confidence]} ${selected ? "is-selected" : "hover:brightness-95"}`} key={`${choice.value}-${index}`} onClick={() => onChoose(choice.value)}>{formatAlternativeValue(field, choice.value)}<span className="alternative-meta">{choice.isDefault ? "default" : choice.confidence}{selected ? " · selected" : ""}</span></button>; })}</div></div>;
}

function MonitorModal({ sources, reviews, onClose, onReview, onCheck }: { sources: MonitoredSource[]; reviews: PendingMonitorReview[]; onClose: () => void; onReview: (review: PendingMonitorReview) => void; onCheck: () => void }) {
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><div className="modal source-modal"><div className="modal-head"><div><h2>Monitored sources</h2><p>Sources are checked only while this app is open. Calendar changes always require your review.</p></div><button type="button" className="button icon !border-0" onClick={onClose}><Icon name="close" size={17}/></button></div><div className="modal-body"><div className="mb-4 flex justify-end"><button type="button" className="button" onClick={onCheck}><Icon name="refresh" size={13}/> Check now</button></div>{reviews.length > 0 && <section className="mb-5"><div className="mb-2 text-[11px] font-bold uppercase tracking-[.1em] text-[#486a57]">Changes to review</div><div className="space-y-2">{reviews.map((review) => { const source = sourceById.get(review.sourceId); if (!source) return null; return <div key={review.id} className="rounded-md border border-[#cfe1d3] bg-[#f6fbf7] px-3 py-3"><div className="flex items-start justify-between gap-3"><div><div className="text-[12px] font-bold text-[#315c48]">{source.url}</div><div className="mt-1 text-[11px] text-[#64756b]">{review.newCount} new · {review.changedCount} changed · {review.removedCount} no longer listed{review.conflictCount ? ` · ${review.conflictCount} choice conflict${review.conflictCount === 1 ? "" : "s"}` : ""}</div></div><button type="button" className="button primary !px-3 !py-1.5 !text-[11px]" onClick={() => onReview(review)}>Review</button></div></div>; })}</div></section>}{sources.length ? <section><div className="mb-2 text-[11px] font-bold uppercase tracking-[.1em] text-[#66766d]">Active sources</div><div className="space-y-2">{sources.map((source) => <div key={source.id} className="rounded-md border border-[#dfe7e0] px-3 py-2"><div className="truncate text-[12px] font-semibold text-[#42584b]">{source.url}</div><div className="mt-1 text-[10px] text-[#7b8a81]">{displayCadence(source.cadence)} · {source.retryAt ? `Retrying after ${new Date(source.retryAt).toLocaleString()}` : source.lastCheckedAt ? `Last checked ${new Date(source.lastCheckedAt).toLocaleString()}` : "Waiting for first check"}</div></div>)}</div></section> : <div className="empty">No monitored sources yet. Enable checking while importing a public page.</div>}</div></div></div>;
}

function DetailsModal({ palette, theme, onPaletteChange, onThemeChange, onClose }: { palette: Palette; theme: Theme; onPaletteChange: (palette: Palette) => void; onThemeChange: (theme: Theme) => void; onClose: () => void }) {
  const palettes: { id: Palette; label: string; color: string }[] = [
    { id: "forest", label: "Forest", color: "#16654e" }, { id: "ocean", label: "Ocean", color: "#196b82" }, { id: "plum", label: "Plum", color: "#6c4d82" }, { id: "sunset", label: "Sunset", color: "#a04f42" }, { id: "rose", label: "Rose", color: "#b74772" }, { id: "indigo", label: "Indigo", color: "#4e5ca8" },
  ];
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="modal details-modal" role="dialog" aria-modal="true" aria-labelledby="details-title"><div className="modal-head"><div><h2 id="details-title">Details</h2><p>Personalize your calendar’s appearance.</p></div><button type="button" className="button icon !border-0" aria-label="Close details" onClick={onClose}><Icon name="close" size={17}/></button></div><div className="modal-body"><section className="details-section"><h3>Accent color</h3><p>Choose the main color used for actions, highlights, and the current day.</p><div className="palette-options">{palettes.map((option) => <button type="button" key={option.id} aria-pressed={palette === option.id} className={`palette-choice ${palette === option.id ? "selected" : ""}`} onClick={() => onPaletteChange(option.id)}><span className="palette-dot" style={{ background: option.color }}/>{option.label}</button>)}</div></section><section className="details-section"><h3>Appearance</h3><p>Dark mode adjusts the workspace while keeping your chosen accent color.</p><div className="theme-options"><button type="button" aria-pressed={theme === "light"} className={`theme-choice ${theme === "light" ? "selected" : ""}`} onClick={() => onThemeChange("light")}>Light</button><button type="button" aria-pressed={theme === "dark"} className={`theme-choice ${theme === "dark" ? "selected" : ""}`} onClick={() => onThemeChange("dark")}>Dark</button></div></section></div></section></div>;
}

const imageReviewValue = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>(":scope > .image-text-line"))
  .map((line) => Array.from(line.childNodes)
    .filter((node) => !(node instanceof HTMLElement && node.classList.contains("image-text-fields")))
    .map((node) => node.textContent || "")
    .join("")
    .replace(/\u00a0/g, " "))
  .join("\n");

// A deliberately small quality check: it does not judge event correctness,
// only whether OCR produced readable schedule-like text instead of mostly
// decorative-image noise. A weak sparse pass earns one AUTO fallback pass.
const ocrTranscriptQuality = (text: string) => {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const dateClues = (text.match(/\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s*\d{1,2}\b|\b\d{1,2}[/.\-]\d{1,2}(?:[/.\-]\d{2,4})?\b/gi) || []).length;
  const timeClues = (text.match(/\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\b/gi) || []).length;
  const garbledLines = lines.filter((line) => {
    const words = line.match(/[A-Za-z]{3,}/g) || [];
    const letters = (line.match(/[A-Za-z]/g) || []).length;
    const symbols = (line.match(/[^A-Za-z0-9\s]/g) || []).length;
    return (line.length >= 12 && words.length === 0) || (letters > 0 && symbols > letters * 0.55) || (line.length >= 18 && words.length <= 1 && (line.match(/\b[A-Za-z]{1,2}\b/g) || []).length >= 4);
  }).length;
  const score = dateClues * 4 + timeClues * 2 + Math.min(lines.length, 12) - garbledLines * 3;
  return { weak: !text.trim() || dateClues + timeClues === 0 || (garbledLines >= 4 && garbledLines * 2 >= lines.length), score };
};

function ImageTextReview({ text, review, editorRef, onChange }: { text: string; review: TextReview | null; editorRef: RefObject<HTMLDivElement | null>; onChange: (value: string) => void }) {
  const byLine = new Map(review?.lines.map((line) => [line.index, line]) || []);
  const reviewKey = `${text}:${review?.lines.map((line) => `${line.index}-${line.status}`).join(",") || "unscanned"}`;
  return <div className="image-text-review-wrap"><div className="image-text-review-legend"><span className="evidence">Used by scan</span><span className="noise">Likely interface text</span><span>Everything else is preserved</span></div><div key={reviewKey} ref={editorRef} className="image-text-review" contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label="Recognized image text" onBlur={(event) => onChange(imageReviewValue(event.currentTarget))}>{text.split("\n").map((line, index) => { const state = byLine.get(index); const status = state?.status || "neutral"; return <div className={`image-text-line ${status}`} key={index} title={state?.fields.length ? `Used for ${state.fields.join(", ")}` : status === "noise" ? "Likely interface text; still preserved" : undefined}>{line || " "}{state?.fields.length ? <span className="image-text-fields" contentEditable={false}>{state.fields.join(" · ")}</span> : null}</div>; })}</div></div>;
}

function SourceModal({ kind, url, text, textReview, events, loading, error, reviewing, previouslyIncludedKeys = [], previouslyExcludedKeys = [], onKindChange, onUrlChange, onTextChange, onTextReviewChange, onExtract, onClose, onImport, onEventsChange }: { kind: SourceKind; url: string; text: string; textReview: TextReview | null; events: ExtractedEvent[]; loading: boolean; error: string; reviewing?: boolean; previouslyIncludedKeys?: string[]; previouslyExcludedKeys?: string[]; onKindChange: (kind: SourceKind) => void; onUrlChange: (value: string) => void; onTextChange: (value: string) => void; onTextReviewChange: (review: TextReview | null) => void; onExtract: (input: { url?: string; text?: string }, source?: SourceKind) => void; onClose: () => void; onImport: (events: ExtractedEvent[], selection: ImportSelection) => void; onEventsChange: (events: ExtractedEvent[]) => void }) {
  const [includedLowIds, setIncludedLowIds] = useState<string[]>([]);
  const [skippedIds, setSkippedIds] = useState<string[]>([]);
  const [monitorEnabled, setMonitorEnabled] = useState(false);
  const [monitorCadence, setMonitorCadence] = useState<MonitorCadence>("weekly");
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrError, setOcrError] = useState("");
  const [imageName, setImageName] = useState("");
  const [imageReviewReady, setImageReviewReady] = useState(false);
  const [scannedImageText, setScannedImageText] = useState("");
  const imageInput = useRef<HTMLInputElement>(null);
  const imageTextEditor = useRef<HTMLDivElement>(null);
  const sourceLocked = Boolean(reviewing || monitorEnabled);
  const update = <K extends keyof ExtractedEvent>(index: number, key: K, value: ExtractedEvent[K]) => { if (sourceLocked) return; onEventsChange(events.map((event, eventIndex) => eventIndex === index ? { ...event, [key]: value } : event)); };
  const [hasScanned, setHasScanned] = useState(false);
  useEffect(() => { setHasScanned(false); setIncludedLowIds([]); setSkippedIds([]); setMonitorEnabled(false); setOcrBusy(false); setOcrError(""); setImageName(""); setImageReviewReady(false); setScannedImageText(""); }, [kind]);
  useEffect(() => {
    if (!reviewing) return;
    setIncludedLowIds(events.filter((event) => event.confidence === "low" && event.monitorPreviousKey && previouslyIncludedKeys.includes(event.monitorPreviousKey)).map((event) => event.id));
    setSkippedIds(events.filter((event) => event.monitorPreviousKey && previouslyExcludedKeys.includes(event.monitorPreviousKey)).map((event) => event.id));
  }, [reviewing]);
  const changeInput = (value: string) => {
    setHasScanned(false); setIncludedLowIds([]); setSkippedIds([]); setImageReviewReady(false); setScannedImageText(""); onEventsChange([]); onTextReviewChange(null);
    if (kind === "link") onUrlChange(value); else onTextChange(value);
  };
  const readImage = async (file?: File) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) { setOcrError("Choose a PNG, JPEG, WebP, or other image file."); return; }
    if (file.size > 10 * 1024 * 1024) { setOcrError("Choose an image smaller than 10 MB."); return; }
    setOcrBusy(true); setOcrError(""); setImageName(file.name);
    try {
      const { createWorker, PSM } = await import("tesseract.js");
      const worker = await createWorker("eng");
      try {
        // Calendar screenshots are usually a collection of cards around photos,
        // not one continuous document. Sparse-text mode asks Tesseract to find
        // separate text islands instead of forcing a single-column reading order.
        await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, preserve_interword_spaces: "1" });
        const sparse = await worker.recognize(file);
        let recognized = sparse.data.text.trim();
        const sparseQuality = ocrTranscriptQuality(recognized);
        if (sparseQuality.weak) {
          // AUTO is useful for presentation-like or document-like layouts. We
          // never merge transcripts: one cleaner reading order is preferable.
          await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO, preserve_interword_spaces: "1" });
          const automatic = await worker.recognize(file);
          const automaticText = automatic.data.text.trim();
          const automaticQuality = ocrTranscriptQuality(automaticText);
          if (automaticQuality.weak) throw new Error("This image layout could not be read reliably. Try a tighter screenshot, a clearer crop, or the Text import option.");
          recognized = automaticText;
        }
        if (!recognized) throw new Error("No readable text was found. Try a sharper screenshot or a clearer, front-facing photo.");
        changeInput(recognized);
        setScannedImageText(recognized);
        // Reuse the normal image parser immediately. Its candidates stay hidden
        // while the person reviews the highlighted OCR document below.
        onExtract({ text: recognized }, "image");
      } finally { await worker.terminate(); }
    } catch (reason) { setOcrError(reason instanceof Error ? reason.message : "Could not read text from that image."); }
    finally { setOcrBusy(false); if (imageInput.current) imageInput.current.value = ""; }
  };
  useEffect(() => {
    if (kind !== "image") return;
    const pasteImageFromClipboard = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      // Once OCR text is displayed, ordinary text pasting must remain available
      // for correcting it. Outside editable fields, Ctrl+V can mean an image.
      if (target?.matches("input, textarea, [contenteditable='true']")) return;
      const clipboardItems = event.clipboardData?.items;
      if (!clipboardItems) return;
      const imageItem = Array.from(clipboardItems).find((item) => item.type.startsWith("image/"));
      const image = imageItem?.getAsFile();
      if (!image) return;
      event.preventDefault();
      void readImage(image);
    };
    window.addEventListener("paste", pasteImageFromClipboard);
    return () => window.removeEventListener("paste", pasteImageFromClipboard);
  }, [kind]);
  const updateImageReviewText = (value: string) => {
    const revised = value.replace(/\r\n?/g, "\n").trim();
    if (revised === text) return;
    changeInput(revised);
  };
  const showImageCandidates = () => {
    const revised = (imageTextEditor.current ? imageReviewValue(imageTextEditor.current) : text).replace(/\r\n?/g, "\n").trim();
    setHasScanned(true);
    if (revised && revised !== scannedImageText) {
      changeInput(revised);
      setScannedImageText(revised);
      onExtract({ text: revised }, "image");
    }
    setImageReviewReady(true);
  };
  const chooseFieldAlternative = (index: number, field: AlternativeField, value: string) => onEventsChange(events.map((event, eventIndex) => {
    if (eventIndex !== index) return event;
    // Alternatives are evidence, not a queue: choosing one must not reorder it,
    // relabel its confidence, or erase the original default.
    return field === "allDay" ? { ...event, allDay: value === "true" } : { ...event, [field]: value };
  }));
  const mainEvents = events.filter((event) => !skippedIds.includes(event.id) && (event.confidence !== "low" || includedLowIds.includes(event.id)));
  const lowEvents = events.filter((event) => !skippedIds.includes(event.id) && event.confidence === "low" && !includedLowIds.includes(event.id));
  const visibleMainEvents = kind === "image" && !imageReviewReady ? [] : mainEvents;
  const visibleLowEvents = kind === "image" && !imageReviewReady ? [] : lowEvents;
  const alternativeGroups = Array.from(events.reduce((groups, event) => { if (event.candidateGroupId) groups.set(event.candidateGroupId, [...(groups.get(event.candidateGroupId) || []), event]); return groups; }, new Map<string, ExtractedEvent[]>()).entries());
  const chooseAlternative = (groupId: string, chosen: ExtractedEvent) => {
    const primary = events.find((event) => event.candidateGroupId === groupId);
    if (!primary) return;
    const selected = { ...primary, ...chosen, id: primary.id, candidateGroupId: undefined, alternativeReason: undefined };
    onEventsChange(events.filter((event) => event.candidateGroupId !== groupId || event.id === primary.id).map((event) => event.id === primary.id ? selected : event));
  };
  const splitMergedCandidate = (event: ExtractedEvent) => {
    const originals = event.mergedFrom?.map((candidate) => ({ ...candidate, mergedFrom: undefined })) || [];
    if (originals.length < 2) return;
    onEventsChange(events.flatMap((candidate) => candidate.id === event.id ? originals : [candidate]));
  };
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal source-modal">
      <div className="modal-head"><div><h2>Import events</h2><p>{kind === "link" ? "We only inspect public page content—no login or browser automation." : "Paste a schedule, calendar listing, or event details for review."}</p></div><button type="button" className="button icon !border-0" onClick={onClose}><Icon name="close" size={17}/></button></div>
      <div className="modal-body">
        <div className="mb-4"><span className="mb-2 block text-[11px] font-bold uppercase tracking-[.1em] text-[#66766d]">Import from:</span><div className="source-kind-tabs"><button type="button" className={`source-kind-tab ${kind === "link" ? "selected" : ""}`} aria-pressed={kind === "link"} onClick={() => onKindChange("link")}>Link</button><button type="button" className={`source-kind-tab ${kind === "text" ? "selected" : ""}`} aria-pressed={kind === "text"} onClick={() => onKindChange("text")}>Text</button><button type="button" className={`source-kind-tab ${kind === "image" ? "selected" : ""}`} aria-pressed={kind === "image"} onClick={() => { onKindChange("image"); onTextChange(""); }}>Image</button></div></div>
        {kind === "link" ? <><div className="field"><label htmlFor="source-url">Public page URL</label><div className="flex gap-2"><input id="source-url" type="url" value={url} onChange={(e) => changeInput(e.target.value)} placeholder="https://example.com/events"/><button className="button primary shrink-0" type="button" disabled={loading || !url.trim()} onClick={() => { setHasScanned(true); onExtract({ url }, "link"); }}>{loading ? "Scanning…" : "Scan page"}</button></div></div>{!reviewing && <div className="source-monitor-option mb-4 flex items-center justify-between px-3 py-2"><label className="flex items-center gap-2 text-[12px] font-semibold"><input type="checkbox" checked={monitorEnabled} onChange={(e) => setMonitorEnabled(e.target.checked)}/> Check this source for updates</label>{monitorEnabled && <select className="!w-auto !py-1 text-[11px]" value={monitorCadence} onChange={(e) => setMonitorCadence(e.target.value as MonitorCadence)}><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option></select>}</div>}</> : kind === "text" ? <div className="field"><label htmlFor="source-text">Schedule or event text</label><textarea id="source-text" className="source-textarea" value={text} onChange={(e) => changeInput(e.target.value)} placeholder={"Sunday, October 18, 2026\nMen's Tennis ITA Regionals\nMalibu, CA\n\nWednesday, October 21, 2026\nWomen's Soccer vs UC Santa Barbara · 6 PM"}/><div className="mt-2 flex justify-end"><button className="button primary" type="button" disabled={loading || !text.trim()} onClick={() => { setHasScanned(true); onExtract({ text }, "text"); }}>{loading ? "Analyzing…" : "Analyze text"}</button></div></div> : <div className="field"><label htmlFor="source-image">Screenshot or clear photo</label><input ref={imageInput} id="source-image" type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="image-input" disabled={ocrBusy || loading} onChange={(e) => void readImage(e.target.files?.[0])}/><div className="image-paste-zone">Or press Ctrl+V anywhere in this Image import view to paste a screenshot.</div><p className="image-help">Text recognition runs in this browser. The image is not uploaded; the text below is editable before candidates are shown.</p>{ocrBusy && <div className="image-progress">Reading image locally… this may take a moment the first time.</div>}{ocrError && <div className="image-error">{ocrError}</div>}{imageName && !ocrBusy && <p className="image-file">Read from {imageName}</p>}{text && !ocrBusy && <><ImageTextReview text={text} review={textReview} editorRef={imageTextEditor} onChange={updateImageReviewText}/><div className="mt-2 flex items-center justify-between gap-3"><span className="text-[11px] text-[var(--muted)]">{loading ? "Finding event signals…" : textReview ? "Review the marked text, then continue." : "Preparing text review…"}</span><button className="button primary" type="button" disabled={loading || !text.trim()} onClick={showImageCandidates}>{loading ? "Scanning…" : "Find candidates"}</button></div></>}</div>}
        {error && <div className="mb-4 rounded-md border border-[#efd0c9] bg-[#fff6f3] px-3 py-2 text-[12px] text-[#9c554c]">{error}</div>}
        {loading && <div className="rounded-md bg-[#f3f8f4] px-3 py-3 text-[12px] text-[#63766b]">{kind === "link" ? "Running structured-data and HTML passes…" : "Analyzing dates, times, and schedule patterns…"}</div>}
        {hasScanned && !loading && !error && !events.length && <div className="rounded-md border border-dashed border-[#ccd8cf] px-3 py-4 text-[12px] leading-relaxed text-[#718078]">{kind === "link" ? "No event candidates yet. Try a public page that contains an event, schedule, or calendar feed. Pages requiring login or JavaScript-only rendering may not be accessible." : "No event candidates yet. Include dates with event names, and times or locations where available."}</div>}
        {visibleMainEvents.length > 0 && <>
          <div className="mb-3 flex items-center justify-between"><span className="text-[12px] font-bold text-[#314d3e]">Review candidates</span><span className="text-[11px] text-[#8b9790]">Edit or skip before importing</span></div>
          <div className="max-h-[58vh] space-y-3 overflow-y-auto pr-1">
            {visibleMainEvents.map((event) => { const index = events.findIndex((candidate) => candidate.id === event.id); return <div className={`candidate-card rounded-lg border p-3 ${sourceLocked ? "monitor-locked" : ""}`} key={event.id}>
              <div className="mb-3 flex items-center justify-between"><div className="flex items-center gap-2"><span className={`rounded px-2 py-1 text-[9px] font-bold uppercase tracking-[.08em] ${event.confidence === "high" ? "bg-[#e4f2e8] text-[#397355]" : "bg-[#fbf1d8] text-[#8a6b20]"}`}>{event.confidence} confidence</span>{event.candidateGroupId && <span className="rounded bg-[#f1e6c5] px-2 py-1 text-[9px] font-bold uppercase tracking-[.08em] text-[#806b32]">Alternative {((alternativeGroups.find(([groupId]) => groupId === event.candidateGroupId)?.[1].findIndex((candidate) => candidate.id === event.id) || 0) + 1)}</span>}{event.mergedFrom && <span className="rounded bg-[#e8eef7] px-2 py-1 text-[9px] font-bold uppercase tracking-[.08em] text-[#4d6784]">Combined {event.mergedFrom.length} sources</span>}</div><div className="flex items-center gap-2">{event.mergedFrom && <button type="button" className="button !px-2 !py-1 !text-[10px]" onClick={() => splitMergedCandidate(event)}>Split</button>}<button type="button" className="danger" onClick={() => setSkippedIds((ids) => [...ids, event.id])}>Skip</button></div></div>
              <div className="candidate-title-row"><div className="field"><label>Event name</label><input value={event.title} onChange={(e) => update(index, "title", e.target.value)}/><FieldAlternativeChooser field="title" currentValue={event.title} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.title || []} defaultValue={event.fieldDefaults?.title} onChoose={(value) => chooseFieldAlternative(index, "title", value)}/></div><label className="candidate-all-day"><input type="checkbox" checked={Boolean(event.allDay)} onChange={(e) => update(index, "allDay", e.target.checked)}/> All-day event</label></div>
              <div className="field-row"><div className="field"><label>Start date</label><input type="date" min={`${MIN_CALENDAR_YEAR}-01-01`} max={`${MAX_CALENDAR_YEAR}-12-31`} value={event.date} onChange={(e) => update(index, "date", e.target.value)}/><FieldAlternativeChooser field="date" currentValue={event.date} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.date || []} defaultValue={event.fieldDefaults?.date} onChoose={(value) => chooseFieldAlternative(index, "date", value)}/></div><div className={`field ${event.allDay ? "pointer-events-none opacity-45" : ""}`} aria-disabled={Boolean(event.allDay)}><label>Start time</label><input type="time" disabled={Boolean(event.allDay)} value={event.startTime} onChange={(e) => update(index, "startTime", e.target.value)}/>{!event.allDay && <FieldAlternativeChooser field="startTime" currentValue={event.startTime} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.startTime || []} defaultValue={event.fieldDefaults?.startTime} onChoose={(value) => chooseFieldAlternative(index, "startTime", value)}/>}</div></div>
              <div className="field-row"><div className="field"><label>End date</label><input type="date" min={`${MIN_CALENDAR_YEAR}-01-01`} max={`${MAX_CALENDAR_YEAR}-12-31`} value={event.endDate || event.date} onChange={(e) => update(index, "endDate", e.target.value)}/><FieldAlternativeChooser field="endDate" currentValue={event.endDate || event.date} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.endDate || []} defaultValue={event.fieldDefaults?.endDate} onChoose={(value) => chooseFieldAlternative(index, "endDate", value)}/></div><div className={`field ${event.allDay ? "pointer-events-none opacity-45" : ""}`} aria-disabled={Boolean(event.allDay)}><label>End time</label><input type="time" disabled={Boolean(event.allDay)} value={event.endTime} onChange={(e) => update(index, "endTime", e.target.value)}/>{!event.allDay && <FieldAlternativeChooser field="endTime" currentValue={event.endTime} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.endTime || []} defaultValue={event.fieldDefaults?.endTime} onChoose={(value) => chooseFieldAlternative(index, "endTime", value)}/>}</div></div>
              {event.candidateGroupId && alternativeGroups.find(([groupId]) => groupId === event.candidateGroupId)?.[1][0]?.id === event.id && <AlternativeChooser candidates={alternativeGroups.find(([groupId]) => groupId === event.candidateGroupId)?.[1] || []} onChoose={(candidate) => chooseAlternative(event.candidateGroupId!, candidate)}/>} 
              <div className="field-row"><div className="field"><label>Repeats</label><select value={event.recurrenceRule || ""} onChange={(e) => update(index, "recurrenceRule", e.target.value || undefined)}><option value="">Does not repeat</option><option value="FREQ=WEEKLY;BYDAY=SU">Every Sunday</option><option value="FREQ=WEEKLY;BYDAY=MO">Every Monday</option><option value="FREQ=WEEKLY;BYDAY=TU">Every Tuesday</option><option value="FREQ=WEEKLY;BYDAY=WE">Every Wednesday</option><option value="FREQ=WEEKLY;BYDAY=TH">Every Thursday</option><option value="FREQ=WEEKLY;BYDAY=FR">Every Friday</option><option value="FREQ=WEEKLY;BYDAY=SA">Every Saturday</option></select><FieldAlternativeChooser field="recurrenceRule" currentValue={event.recurrenceRule || ""} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.recurrenceRule || []} defaultValue={event.fieldDefaults?.recurrenceRule} onChoose={(value) => chooseFieldAlternative(index, "recurrenceRule", value)}/></div><div className="field"><label>Location type</label><select value={event.locationType || ""} onChange={(e) => update(index, "locationType", (e.target.value || undefined) as ExtractedEvent["locationType"])}><option value="">Unspecified</option><option value="physical">Physical</option><option value="online">Online</option></select></div></div>
              <div className="field-row"><div className="field"><label>Location</label><input value={event.location} onChange={(e) => update(index, "location", e.target.value)} placeholder="Room, address, or meeting name"/><FieldAlternativeChooser field="location" currentValue={event.location} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.location || []} defaultValue={event.fieldDefaults?.location} onChoose={(value) => chooseFieldAlternative(index, "location", value)}/></div><div className="field"><label>Location link</label><input type="url" value={event.locationUrl || ""} onChange={(e) => update(index, "locationUrl", e.target.value || undefined)} placeholder="https://… (optional)"/><FieldAlternativeChooser field="locationUrl" currentValue={event.locationUrl || ""} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.locationUrl || []} defaultValue={event.fieldDefaults?.locationUrl} onChoose={(value) => chooseFieldAlternative(index, "locationUrl", value)}/></div></div>
              <div className="field"><label>Notes</label><textarea value={event.notes} onChange={(e) => update(index, "notes", e.target.value)} placeholder="Description, instructions, or other useful context"/><FieldAlternativeChooser field="notes" currentValue={event.notes} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.notes || []} defaultValue={event.fieldDefaults?.notes} onChoose={(value) => chooseFieldAlternative(index, "notes", value)}/></div>
              <div className="candidate-evidence text-[10px]">Found by {event.evidence}{event.notes ? ` · ${event.notes.slice(0, 140)}` : ""}</div>
            </div>; })}
          </div>
        </>}
        {visibleLowEvents.length > 0 && <details className="low-candidates mt-4"><summary className="cursor-pointer text-[12px] font-bold">Low confidence candidates ({visibleLowEvents.length}) <span className="font-normal">— not included by default</span></summary><div className="mt-3 space-y-2">{visibleLowEvents.map((event) => <div className="low-candidate flex items-center justify-between gap-3" key={event.id}><div className="min-w-0"><div className="truncate text-[12px] font-semibold">{event.title}</div><div className="truncate text-[10px] text-[var(--muted)]">{event.date} · {event.allDay ? "All day" : `${displayTime(event.startTime)}–${displayTime(event.endTime)}`}{event.location ? ` · ${event.location}` : ""}</div></div><div className="flex shrink-0 gap-2"><button type="button" className="button !px-2 !py-1 !text-[10px]" onClick={() => setIncludedLowIds((ids) => [...ids, event.id])}>Review</button><button type="button" className="danger" onClick={() => setSkippedIds((ids) => [...ids, event.id])}>Skip</button></div></div>)}</div></details>}
        <div className="modal-footer"><span className="text-[11px] text-[#7c8981]">{visibleMainEvents.length ? `${visibleMainEvents.length} candidate${visibleMainEvents.length === 1 ? "" : "s"}` : kind === "image" && !imageReviewReady ? "Review OCR text first" : "No candidates"}</span><div className="footer-actions"><button type="button" className="button" onClick={onClose}>Cancel</button><button type="button" className="button primary" disabled={!visibleMainEvents.length} onClick={() => onImport(visibleMainEvents, { allCandidates: events, includedIds: visibleMainEvents.map((event) => event.id), monitor: kind === "link" && monitorEnabled ? { url, cadence: monitorCadence } : undefined })}>{reviewing ? "Apply updates" : `Import ${visibleMainEvents.length || ""} event${visibleMainEvents.length === 1 ? "" : "s"}`}</button></div></div>
      </div>
    </div>
  </div>;
}
