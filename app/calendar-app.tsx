"use client";

import { ChangeEvent, FormEvent, RefObject, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { emptyEvent, CalendarEvent, colorMap, cssEventColors, isEventColor, primaryEventColors, primaryLabelColors, EventColor, EventLabel } from "../lib/types";
import { applyEventAppearance, applyImportedCategories, defaultLabelColor, matchesLabels, matchingLabelEventIds, searchEvents, validEventLabel, type EventAppearance } from "../lib/organize";
import { canReplaceCalendar, completeIcalendar, eventsToIcal, parseIcal, withoutIcalDuplicates } from "../lib/ical";
import { ExtractedEvent, ExtractedFieldAlternative } from "../lib/extractor";
import { matchDetailEvent, withDetailOptions, toggleDetailPreservingEdits } from "../lib/event-detail";
import { adjustEventRange, eventTimeProblem, estimatedEnd, validCalendarDate, validClock } from "../lib/event-time";
import { parseRecurrence, recurrenceProblem, setRecurrenceUntil, weekdays } from "../lib/recurrence";
import { displayEventsForDay, upcomingEvents, formatDisplayOffset } from "../lib/calendar-display";
import { DEFAULT_TAGLINE, selectTagline, TaglineTrigger } from "../lib/taglines";
import { reconstructOcrTable, OcrWord } from "../lib/ocr-layout";
import { candidateImportProblem, isPoorImportResult } from "../lib/import-quality";
import { probeLocalStorage, readLocalValue, readStoredArray, validStoredEvent, validStoredReview, validStoredSource, writeLocalValue } from "../lib/local-storage";
import { MonitorCadence, MonitoredCandidate, MonitoredSource, PendingMonitorReview, cadenceMilliseconds, displayCadence, prepareReview, replacePendingReview, selectedAlternatives, sourceCandidateKey } from "../lib/monitoring";
import { normalizeImportUrl, siteNoticeFor, type SiteNotice } from "../lib/import-url";

const monthFormatter = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric" });
const monthOnlyFormatter = new Intl.DateTimeFormat("en-US", { month: "long" });
const longDateFormatter = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" });
const shortDateFormatter = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const activityDateFormatter = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });
const analyticsEnabled = process.env.NEXT_PUBLIC_ANALYTICS_ENABLED === "true";
// The hosting firewall can reject a request before the API returns its usual JSON.
async function readScanResponse(response: Response) {
  try { return await response.json(); }
  catch {
    if (response.status === 429) return { error: "Too many scan requests. Please try again later." };
    if (!response.ok) return { error: "The scanner is temporarily unavailable. Please try again later." };
    throw new Error("The scanner returned an unreadable response. Please try again.");
  }
}
type UsageMetric = { action: "smart_import_scan" | "smart_import_complete" | "ics_import" | "ics_export" | "calendar_clear" | "calendar_event_save"; source?: "link" | "text" | "image" | "ics"; outcome: "success" | "empty" | "error"; candidateBucket?: "0" | "1" | "2-5" | "6+" };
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
const fromIso = (value: string) => validIsoDate(value) || new Date();
const formatLongDate = (value: string) => { const date = validIsoDate(value); return date ? longDateFormatter.format(date) : "Choose a date"; };
const displayTime = (time: string) => { const [hour, minute] = time.split(":").map(Number); const suffix = hour >= 12 ? "PM" : "AM"; return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${suffix}`; };
type SourceKind = "link" | "text" | "image";
type TextReview = { lines: { index: number; status: "evidence" | "noise" | "neutral"; fields: string[] }[] };
type StorageNotice = { reason: "import" | "reload" | "reminder"; autoDismiss: boolean };
type ImportSelection = { allCandidates: ExtractedEvent[]; includedIds: string[]; appearances?: Record<string, EventAppearance>; monitor?: { url: string; cadence: MonitorCadence } };
type IcalImportReview = { mode: "append" | "replace"; filename: string; events: CalendarEvent[]; categories: ReturnType<typeof parseIcal>["categoriesByEventId"]; duplicates: number; unsupported: number; invalid: number };
type Palette = "forest" | "ocean" | "plum" | "sunset" | "rose" | "indigo";
type Theme = "light" | "dark";
const threeDays = 3 * 24 * 60 * 60 * 1000;
const storageKey = (suffix: string) => `event-scanner-planner-${suffix}`;
const RecheckContext = createContext<(() => void) | null>(null);
const TaglineSettingsContext = createContext<{ enabled: boolean; setEnabled: (enabled: boolean) => void }>({ enabled: false, setEnabled: () => undefined });
const formatActivityDate = (value: string | null) => { const date = value ? new Date(value) : null; return date && Number.isFinite(date.getTime()) ? activityDateFormatter.format(date) : "Not yet"; };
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
  const [tabState, setTabState] = useState<"checking" | "active" | "waiting" | "unsupported">("checking");
  const [storageFailure, setStorageFailure] = useState("");
  const storageReadOnly = useRef(false);
  // A deterministic initial date keeps the server and first browser render
  // identical; the browser supplies the actual local date after mounting.
  const [today, setToday] = useState(() => calendarDate(2000, 0, 1));
  const [viewDate, setViewDate] = useState(() => calendarDate(2000, 0, 1));
  const [displayOffset, setDisplayOffset] = useState(0);
  const [calendarMode, setCalendarMode] = useState<"month" | "year">("month");
  const [dayViewDate, setDayViewDate] = useState<string | null>(null);
  const [editingYear, setEditingYear] = useState(false);
  const [yearInput, setYearInput] = useState("2000");
  const [selected, setSelected] = useState<CalendarEvent | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CalendarEvent | null>(null);
  const [clearIntent, setClearIntent] = useState<"calendar" | "import" | null>(null);
  const [replacementEvents, setReplacementEvents] = useState<CalendarEvent[] | null>(null);
  const [replacementCategories, setReplacementCategories] = useState<ReturnType<typeof parseIcal>["categoriesByEventId"]>({});
  const [icalImportReview, setIcalImportReview] = useState<IcalImportReview | null>(null);
  const [openMenu, setOpenMenu] = useState<"import" | "export" | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [sourceKind, setSourceKind] = useState<SourceKind>("link");
  const [sourceUrl, setSourceUrl] = useState("");
  const [sourceText, setSourceText] = useState("");
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceError, setSourceError] = useState("");
  const [sourceEvents, setSourceEvents] = useState<ExtractedEvent[]>([]);
  const [sourceTruncated, setSourceTruncated] = useState(false);
  const [sourceWarning, setSourceWarning] = useState("");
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
  const [helpOpen, setHelpOpen] = useState(false);
  const [organizeOpen, setOrganizeOpen] = useState(false);
  const [labels, setLabels] = useState<EventLabel[]>([]);
  const [labelFilter, setLabelFilter] = useState<string[]>([]);
  const [exportSelectionOpen, setExportSelectionOpen] = useState(false);
  const detailsChanged = useRef(false);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [palette, setPalette] = useState<Palette>("forest");
  const [theme, setTheme] = useState<Theme>("light");
  const [changingTagline, setChangingTagline] = useState(false);
  const [tagline, setTagline] = useState(DEFAULT_TAGLINE);
  const changingTaglineRef = useRef(false);
  const lastTaglineId = useRef<string | undefined>(undefined);
  const hiddenAt = useRef<number | null>(null);
  const startupTaglineDone = useRef(false);
  changingTaglineRef.current = changingTagline;
  const rotateTagline = useCallback((trigger: TaglineTrigger) => {
    if (!changingTaglineRef.current) return;
    const next = selectTagline(trigger, lastTaglineId.current);
    lastTaglineId.current = next.id;
    setTagline(next.text);
  }, []);
  const monitoredSourcesRef = useRef<MonitoredSource[]>([]);
  const monitorGeneration = useRef(0);
  const scanRequest = useRef<AbortController | null>(null);
  const visitorRegistration = useRef(false);
  const activeReviewSourceRef = useRef<string | undefined>(undefined);
  activeReviewSourceRef.current = pendingMonitorReviews.find((review) => review.id === activeMonitorReviewId)?.sourceId;
  const fileInput = useRef<HTMLInputElement>(null);
  const fileImportMode = useRef<"append" | "replace">("append");
  const todayString = isoDate(today);

  useEffect(() => {
    let timer: number;
    const update = () => {
      window.clearTimeout(timer);
      const now = new Date();
      setToday((previous) => isoDate(previous) === isoDate(now) ? previous : now);
      const midnight = new Date(now); midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(update, midnight.getTime() - now.getTime() + 50);
    };
    const now = new Date(); setViewDate(monthStart(now)); setYearInput(String(now.getFullYear())); update();
    const visible = () => { if (document.visibilityState === "visible") update(); };
    document.addEventListener("visibilitychange", visible);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", visible); };
  }, []);
  useEffect(() => () => { scanRequest.current?.abort(); }, []);

  const storageFailed = useCallback((message: string) => { storageReadOnly.current = true; setStorageFailure((current) => current || message); }, []);
  const readStorage = useCallback((key: string) => readLocalValue(() => window.localStorage, key, () => storageFailed("Browser storage is unavailable. Changes are only in memory; export your calendar before closing this tab.")), [storageFailed]);
  const writeStorage = useCallback((key: string, value: string) => {
    if (storageReadOnly.current) return;
    writeLocalValue(() => window.localStorage, key, value, () => storageFailed("Browser storage could not save your changes. It may be full or disabled. Export your calendar before closing this tab."));
  }, [storageFailed]);

  // One browser tab owns all calendar writes. Waiting tabs acquire the lock
  // automatically after the owner closes; no expiring lease can steal it.
  useEffect(() => {
    if (!navigator.locks) { storageReadOnly.current = true; setTabState("unsupported"); return; }
    const controller = new AbortController(); let cancelled = false; let release: (() => void) | undefined;
    const timer = window.setTimeout(() => { if (!cancelled) setTabState((state) => state === "checking" ? "waiting" : state); }, 300);
    void navigator.locks.request(storageKey("calendar-writer"), { signal: controller.signal }, async () => {
      if (cancelled) return;
      window.clearTimeout(timer); setTabState("active");
      await new Promise<void>((resolve) => { release = resolve; });
    }).catch(() => { if (!cancelled) { storageReadOnly.current = true; setTabState("unsupported"); } });
    return () => { cancelled = true; window.clearTimeout(timer); controller.abort(); release?.(); };
  }, []);

  useEffect(() => {
    if (tabState !== "active" && tabState !== "unsupported") return;
    const firstSeen = readStorage(storageKey("first-seen-at"));
    const now = Date.now();
    setLastImportedAt(readStorage(storageKey("last-imported-at")));
    setLastExportedAt(readStorage(storageKey("last-exported-at")));
    const saved = readStoredArray<CalendarEvent>(readStorage(storageKey("events")), validStoredEvent);
    const sources = readStoredArray<MonitoredSource>(readStorage(storageKey("monitored-sources")), validStoredSource);
    const reviews = readStoredArray<PendingMonitorReview>(readStorage(storageKey("monitor-reviews")), validStoredReview);
    if (saved.damaged || sources.damaged || reviews.damaged) storageFailed("Some stored calendar data could not be read safely. The original data has been left untouched; export the recoverable events before closing this tab. New changes will not be saved.");
    setEvents(saved.values); setMonitoredSources(sources.values); setPendingMonitorReviews(reviews.values);
    const hasEvents = saved.values.length > 0;
    if (tabState === "active" && !storageReadOnly.current) {
      probeLocalStorage(() => window.localStorage, storageKey("storage-test"), () => storageFailed("Browser storage is unavailable or full. Changes are only in memory; export your calendar before closing this tab."));
    }
    if (!firstSeen) writeStorage(storageKey("first-seen-at"), String(now));
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (hasEvents && navigation?.type === "reload" && !readStorage(storageKey("reload-notice-seen"))) { writeStorage(storageKey("reload-notice-seen"), "true"); setStorageNotice({ reason: "reload", autoDismiss: false }); }
    else if (hasEvents && firstSeen && now - Number(firstSeen) >= threeDays && !readStorage(storageKey("reminder-notice-seen"))) { writeStorage(storageKey("reminder-notice-seen"), "true"); setStorageNotice({ reason: "reminder", autoDismiss: false }); }
    try { const preferences = JSON.parse(readStorage(storageKey("preferences")) || "{}"); if (["forest", "ocean", "plum", "sunset", "rose", "indigo"].includes(preferences.palette)) setPalette(preferences.palette as Palette); if (["light", "dark"].includes(preferences.theme)) setTheme(preferences.theme); setChangingTagline(preferences.changingTagline === true); if (preferences.labels !== undefined) { if (!Array.isArray(preferences.labels) || !preferences.labels.every(validEventLabel) || new Set(preferences.labels.map((label: EventLabel) => label.id)).size !== preferences.labels.length) throw new Error("Invalid labels"); setLabels(preferences.labels); } } catch { storageFailed("Stored settings could not be read. Original data has been left untouched; export your calendar before closing this tab."); }
    setMonitorReady(true);
    setEventsReady(true);
  }, [tabState, readStorage, writeStorage, storageFailed]);
  useEffect(() => { if (eventsReady && tabState === "active") writeStorage(storageKey("events"), JSON.stringify(events)); }, [events, eventsReady, tabState, writeStorage]);
  useEffect(() => { monitoredSourcesRef.current = monitoredSources; if (monitorReady && tabState === "active") writeStorage(storageKey("monitored-sources"), JSON.stringify(monitoredSources)); }, [monitoredSources, monitorReady, tabState, writeStorage]);
  useEffect(() => { if (monitorReady && tabState === "active") writeStorage(storageKey("monitor-reviews"), JSON.stringify(pendingMonitorReviews)); }, [pendingMonitorReviews, monitorReady, tabState, writeStorage]);
  useEffect(() => { if (monitorReady && tabState === "active") writeStorage(storageKey("preferences"), JSON.stringify({ palette, theme, changingTagline, labels })); }, [palette, theme, changingTagline, labels, monitorReady, tabState, writeStorage]);
  useEffect(() => {
    if (tabState !== "active") return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || ["events", "monitored-sources", "monitor-reviews", "preferences"].some((suffix) => event.key === storageKey(suffix))) storageFailed("Another page changed the stored calendar unexpectedly. Saving has stopped to avoid overwriting it; export the events visible here before reloading.");
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [tabState, storageFailed]);
  useEffect(() => { if (monitorReady && !startupTaglineDone.current) { startupTaglineDone.current = true; rotateTagline("startup"); } }, [monitorReady, rotateTagline]);
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") hiddenAt.current = Date.now();
      else { if (hiddenAt.current !== null && Date.now() - hiddenAt.current > 5 * 60 * 1000) rotateTagline("startup"); hiddenAt.current = null; }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [rotateTagline]);
  useEffect(() => { if (!toast) return; const id = window.setTimeout(() => setToast(""), 2500); return () => window.clearTimeout(id); }, [toast]);
  useEffect(() => { if (!storageNotice?.autoDismiss) return; const id = window.setTimeout(() => setStorageNotice(null), 7500); return () => window.clearTimeout(id); }, [storageNotice]);

  const days = useMemo(() => {
    const first = monthStart(viewDate);
    const start = new Date(first); start.setDate(first.getDate() - first.getDay());
    return Array.from({ length: 42 }, (_, index) => { const date = new Date(start); date.setDate(start.getDate() + index); return date; });
  }, [viewDate]);
  const visibleEvents = useMemo(() => events.filter((event) => matchesLabels(event, labelFilter)), [events, labelFilter]);
  const upcoming = useMemo(() => upcomingEvents(visibleEvents, todayString, displayOffset), [visibleEvents, todayString, displayOffset]);
  const eventsFor = (date: string) => displayEventsForDay(visibleEvents, date, displayOffset).sort((a, b) => a.startTime.localeCompare(b.startTime));
  const recordUsage = (metric: UsageMetric) => {
    if (!analyticsEnabled) return;
    let visitorId: string | undefined;
    if (!visitorRegistration.current && !readStorage(storageKey("visitor-counted"))) {
      visitorId = readStorage(storageKey("visitor-id")) || crypto.randomUUID();
      writeStorage(storageKey("visitor-id"), visitorId);
      visitorRegistration.current = true;
    }
    void fetch("/api/usage", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...metric, ...(visitorId ? { visitorId } : {}) }) }).then((response) => { if (visitorId && response.ok) writeStorage(storageKey("visitor-counted"), "true"); }).catch(() => undefined).finally(() => { if (visitorId) visitorRegistration.current = false; });
  };
  const markImported = () => { const importedAt = new Date().toISOString(); writeStorage(storageKey("last-imported-at"), importedAt); setLastImportedAt(importedAt); if (!storageReadOnly.current) setStorageNotice({ reason: "import", autoDismiss: true }); };
  const markExported = () => { const exportedAt = new Date().toISOString(); writeStorage(storageKey("last-exported-at"), exportedAt); setLastExportedAt(exportedAt); };
  const monitorCheckInProgress = useRef(false);
  const checkMonitoredSources = useCallback(async (automatic: boolean) => {
    if (monitorCheckInProgress.current) return;
    const now = Date.now();
    const due = monitoredSourcesRef.current.filter((source) => source.id !== activeReviewSourceRef.current && (!automatic || new Date(source.retryAt || source.nextCheckAt).getTime() <= now)).slice(0, automatic ? 5 : 20);
    if (!due.length) { if (!automatic) rotateTagline("monitor-check"); return; }
    monitorCheckInProgress.current = true;
    const generation = monitorGeneration.current;
    let failed = 0; let incomplete = 0;
    try {
      for (const source of due) {
        if (generation !== monitorGeneration.current || !monitoredSourcesRef.current.some((item) => item.id === source.id)) continue;
        try {
          const response = await fetch("/api/extract", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: source.url, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) });
          const result = await readScanResponse(response);
          if (generation !== monitorGeneration.current || activeReviewSourceRef.current === source.id || !monitoredSourcesRef.current.some((item) => item.id === source.id)) continue;
          if (!response.ok) { if (response.status === 429) throw new Error("rate-limit"); throw new Error(result.error || "Could not check this source"); }
          if (result.truncated || result.incomplete) { incomplete += 1; throw new Error("incomplete-scan"); }
          const review = prepareReview(source, result.events || []);
          const checkedAt = new Date().toISOString();
          setMonitoredSources((current) => current.map((item) => item.id === source.id ? { ...item, lastCheckedAt: checkedAt, nextCheckAt: new Date(Date.now() + cadenceMilliseconds[item.cadence]).toISOString(), retryAt: undefined, failureCount: 0 } : item));
          const newReview = { id: crypto.randomUUID(), sourceId: source.id, createdAt: checkedAt, ...review };
          setPendingMonitorReviews((current) => replacePendingReview(current, source.id, newReview));
        } catch (error) {
          if (generation !== monitorGeneration.current || !monitoredSourcesRef.current.some((item) => item.id === source.id)) continue;
          failed += 1;
          setMonitoredSources((current) => current.map((item) => {
            if (item.id !== source.id) return item;
            const failureCount = item.failureCount + 1;
            const retryHours = error instanceof Error && error.message === "rate-limit" ? 1 : Math.min(24, 2 ** Math.min(failureCount - 1, 4));
            return { ...item, failureCount, retryAt: new Date(Date.now() + retryHours * 60 * 60 * 1000).toISOString() };
          }));
        }
      }
    } finally {
      monitorCheckInProgress.current = false;
      if (failed) setToast(`${failed} monitored source${failed === 1 ? "" : "s"} could not be checked; retry scheduled (rate limits retry in an hour)`);
      if (incomplete) setToast(`${incomplete} monitored source${incomplete === 1 ? "" : "s"} returned incomplete results; existing events were kept and a retry was scheduled`);
      rotateTagline("monitor-check");
    }
  }, [rotateTagline]);
  useEffect(() => {
    if (!monitorReady) return;
    void checkMonitoredSources(true);
    const hourly = window.setInterval(() => { if (document.visibilityState === "visible") void checkMonitoredSources(true); }, 60 * 60 * 1000);
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      const key = storageKey("last-monitor-visibility-check"); const last = Number(readStorage(key) || "0");
      if (Date.now() - last < 60 * 60 * 1000) return;
      writeStorage(key, String(Date.now())); void checkMonitoredSources(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.clearInterval(hourly); document.removeEventListener("visibilitychange", onVisibility); };
  }, [checkMonitoredSources, monitorReady]);
  useEffect(() => {
    if (!monitorReady) return;
    const retries = monitoredSources.map((source) => source.retryAt ? Date.parse(source.retryAt) : NaN).filter(Number.isFinite);
    if (!retries.length) return;
    const delay = Math.max(0, Math.min(...retries) - Date.now());
    const timer = window.setTimeout(() => { if (document.visibilityState === "visible") void checkMonitoredSources(true); }, Math.min(delay, 2_147_483_647));
    const onVisible = () => { if (document.visibilityState === "visible" && Math.min(...retries) <= Date.now()) void checkMonitoredSources(true); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [monitorReady, monitoredSources, activeMonitorReviewId, checkMonitoredSources]);

  const saveEvent = (event: CalendarEvent) => {
    event = { ...event, endDate: event.endDate || event.date };
    const problem = eventTimeProblem(event) || recurrenceProblem(event.recurrenceRule, event.date, event.endDate);
    if (problem) { setToast(problem); return; }
    setEvents((current) => current.some((item) => item.id === event.id) ? current.map((item) => item.id === event.id ? event : item) : [...current, event]);
    recordUsage({ action: "calendar_event_save", outcome: "success" });
    rotateTagline("calendar-change");
    setSelected(null); setToast(storageReadOnly.current ? "Changed in this tab; not saved" : event.id.startsWith("imported") ? "Events imported" : "Event saved");
  };
  const deleteEvent = (id: string) => { setEvents((current) => current.filter((event) => event.id !== id)); setDeleteTarget(null); setSelected(null); setToast("Event removed"); rotateTagline("calendar-change"); };
  const requestDelete = (id: string) => { const event = events.find((candidate) => candidate.id === id) || selected; if (!event) return; setSelected(null); setDeleteTarget(event); };
  const stopMonitoring = (id: string) => {
    if (!window.confirm("Stop checking this source? Its events will stay on your calendar and become editable. Pending reviews for this source will be removed.")) return;
    monitorGeneration.current++;
    const remaining = monitoredSourcesRef.current.filter((source) => source.id !== id);
    monitoredSourcesRef.current = remaining; setMonitoredSources(remaining);
    setPendingMonitorReviews((current) => current.filter((review) => review.sourceId !== id));
    setEvents((current) => current.map((event) => event.monitorSourceId === id ? { ...event, monitorSourceId: undefined, monitorEventKey: undefined } : event));
    rotateTagline("calendar-change");
    setToast("Monitoring stopped; events are now editable");
  };
  const detachEvent = (event: CalendarEvent) => {
    if (!event.monitorSourceId || !window.confirm("Detach this event from its source? It will stay on your calendar and become editable. A future source review may offer it again.")) return;
    monitorGeneration.current++;
    const sources = monitoredSourcesRef.current.map((source) => source.id === event.monitorSourceId ? { ...source, candidates: source.candidates.map((candidate) => candidate.calendarEventId === event.id ? { ...candidate, included: false, calendarEventId: undefined } : candidate) } : source);
    monitoredSourcesRef.current = sources; setMonitoredSources(sources);
    setPendingMonitorReviews((current) => current.filter((review) => review.sourceId !== event.monitorSourceId));
    const detached = { ...event, monitorSourceId: undefined, monitorEventKey: undefined };
    setEvents((current) => current.map((item) => item.id === event.id ? detached : item)); setSelected(detached);
    setToast("Event detached; it can now be edited");
  };
  const requestClearCalendar = (intent: "calendar" | "import") => { setOpenMenu(null); if (intent === "import") { fileImportMode.current = "replace"; fileInput.current?.click(); } else setClearIntent(intent); };
  const resetMonitoring = (keep: boolean) => {
    monitorGeneration.current++;
    const sources = keep ? monitoredSourcesRef.current.map((source) => ({ ...source, candidates: source.candidates.map((candidate) => ({ ...candidate, included: false, calendarEventId: undefined })) })) : [];
    monitoredSourcesRef.current = sources; setMonitoredSources(sources); setPendingMonitorReviews([]);
  };
  const clearCalendar = (keepMonitoring: boolean) => {
    const eventCount = events.length;
    resetMonitoring(keepMonitoring);
    setEvents([]); setSelected(null); setDayViewDate(null); setClearIntent(null);
    if (eventCount) rotateTagline("calendar-change");
    recordUsage({ action: "calendar_clear", outcome: eventCount ? "success" : "empty" });
    setToast(eventCount ? `Cleared ${eventCount} event${eventCount === 1 ? "" : "s"}` : "Calendar is already empty");
  };
  const confirmClearCalendar = (keepMonitoring: boolean) => {
    if (clearIntent !== "import") { clearCalendar(keepMonitoring); return; }
    if (!replacementEvents?.length) { setClearIntent(null); return; }
    const imported = applyImportedCategories(replacementEvents, replacementCategories, labels, () => crypto.randomUUID());
    setEvents(imported.events); setLabels(imported.labels);
    resetMonitoring(keepMonitoring);
    setSelected(null); setDayViewDate(null); setClearIntent(null); setReplacementEvents(null); setReplacementCategories({});
    markImported(); rotateTagline("import"); setToast(`Replaced calendar with ${replacementEvents.length} event${replacementEvents.length === 1 ? "" : "s"}`);
  };
  const exportEvents = (selectedEvents: CalendarEvent[] = events) => {
    const requested = window.prompt("Name your calendar export:", "esp-export.ics");
    if (requested === null) return false;
    const safeName = requested.trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/[. ]+$/, "") || "esp-export";
    const filename = /\.ics$/i.test(safeName) ? safeName : `${safeName}.ics`;
    const blob = new Blob([eventsToIcal(selectedEvents, labels)], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = filename; link.click(); URL.revokeObjectURL(url); setToast(`${selectedEvents.length} event${selectedEvents.length === 1 ? "" : "s"} exported`);
    if (selectedEvents.length) markExported();
    rotateTagline("export");
    recordUsage({ action: "ics_export", source: "ics", outcome: selectedEvents.length ? "success" : "empty", candidateBucket: candidateBucket(selectedEvents.length) });
    return true;
  };
  const importEvents = async (change: ChangeEvent<HTMLInputElement>) => {
    const file = change.target.files?.[0]; const mode = fileImportMode.current; fileImportMode.current = "append"; change.target.value = "";
    if (!file) return;
    let input: string;
    try { if (file.size > 2_000_000) throw new Error("This file is larger than the 2 MB import limit."); input = await file.text(); }
    catch (error) { window.alert(error instanceof Error ? error.message : "Could not read this file. Your calendar was not changed."); return; }
    if (!completeIcalendar(input)) { window.alert("This is not a complete iCalendar file. Your calendar was not changed."); return; }
    let parsed: ReturnType<typeof parseIcal>;
    try { parsed = parseIcal(input); } catch { window.alert("Could not read the calendar file. Your calendar was not changed."); return; }
    if (mode === "replace" && !canReplaceCalendar(parsed)) { window.alert("The replacement was not applied. The file has no usable events or contains invalid or unsupported entries. Your current calendar is unchanged."); return; }
    const unique = mode === "replace" ? withoutIcalDuplicates([], parsed.events) : withoutIcalDuplicates(events, parsed.events);
    setIcalImportReview({ mode, filename: file.name, events: unique, categories: parsed.categoriesByEventId, duplicates: parsed.events.length - unique.length, unsupported: parsed.unsupported, invalid: parsed.invalid });
  };
  const finishIcalImport = (chosen: CalendarEvent[]) => {
    if (!icalImportReview || !chosen.length) return;
    const flagged = chosen.filter((event) => event.status === "cancelled" || event.status === "postponed");
    if (flagged.length && !window.confirm(`${flagged.length} selected event${flagged.length === 1 ? " is" : "s are"} marked cancelled or postponed. Include ${flagged.length === 1 ? "it" : "them"} in your calendar?`)) return;
    if (icalImportReview.mode === "replace") { setReplacementEvents(chosen); setReplacementCategories(icalImportReview.categories); setIcalImportReview(null); setClearIntent("import"); return; }
    const incoming = withoutIcalDuplicates(events, chosen);
    const imported = applyImportedCategories(incoming, icalImportReview.categories, labels, () => crypto.randomUUID());
    setLabels(imported.labels); setEvents((current) => [...current, ...withoutIcalDuplicates(current, imported.events)]);
    const skipped = icalImportReview.duplicates + chosen.length - incoming.length;
    setIcalImportReview(null);
    setToast(`${incoming.length} event${incoming.length === 1 ? "" : "s"} imported${skipped ? `; ${skipped} already present` : ""}`);
    if (incoming.length) { markImported(); rotateTagline("import"); }
    recordUsage({ action: "ics_import", source: "ics", outcome: incoming.length ? "success" : "empty", candidateBucket: candidateBucket(incoming.length) });
  };
  const extractSource = async (input: { url?: string; text?: string }, source: SourceKind = input.url ? "link" : "text") => {
    scanRequest.current?.abort();
    const controller = new AbortController(); scanRequest.current = controller;
    setSourceLoading(true); setSourceError(""); setSourceTruncated(false); setSourceWarning(""); if (!activeMonitorReviewId) { setSourceEvents([]); setSourceTextReview(null); }
    try {
      const response = await fetch("/api/extract", { method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...input, source, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) });
      const result = await readScanResponse(response);
      if (scanRequest.current !== controller || controller.signal.aborted) return;
      if (!response.ok) throw new Error(result.error || "Could not extract events");
      const found = result.events || []; setSourceEvents(found); setSourceTruncated(Boolean(result.truncated)); setSourceWarning(result.warning || ""); setSourceTextReview(result.textReview || null); recordUsage({ action: "smart_import_scan", source, outcome: found.length ? "success" : "empty", candidateBucket: candidateBucket(found.length) });
    } catch (error) { if (scanRequest.current === controller && !controller.signal.aborted) { setSourceError(error instanceof Error ? error.message : "Could not extract events"); recordUsage({ action: "smart_import_scan", source, outcome: "error" }); } }
    finally { if (scanRequest.current === controller) { scanRequest.current = null; setSourceLoading(false); } }
  };
  const importExtracted = (incoming: ExtractedEvent[], selection?: ImportSelection) => {
    const activeReview = activeMonitorReviewId ? pendingMonitorReviews.find((review) => review.id === activeMonitorReviewId) : undefined;
    if (activeMonitorReviewId && !activeReview) { setToast("This review is no longer current. Check the source again."); return; }
    if (activeReview) {
      const source = monitoredSourcesRef.current.find((item) => item.id === activeReview.sourceId);
      if (source && selection) {
        const selectedIds = new Set(selection.includedIds);
        const previousByKey = new Map(source.candidates.map((candidate) => [candidate.key, candidate]));
        const nextCandidates = selection.allCandidates.map((event) => {
          const previous = event.monitorPreviousKey ? previousByKey.get(event.monitorPreviousKey) : undefined;
          const included = selectedIds.has(event.id);
          return { key: sourceCandidateKey(event), event, listingEvent: event.listingSnapshot || event, included, calendarEventId: included ? previous?.calendarEventId || crypto.randomUUID() : undefined, selectedAlternatives: selectedAlternatives(event) } satisfies MonitoredCandidate;
        });
        const updates = nextCandidates.filter((candidate) => candidate.included && candidate.calendarEventId).map((candidate) => ({ ...candidate.event, id: candidate.calendarEventId!, monitorSourceId: source.id, monitorEventKey: candidate.key }));
        const newCategories = Object.fromEntries(updates.filter((update) => !events.some((item) => item.id === update.id) && update.importedCategories?.length).map((update) => [update.id, update.importedCategories!]));
        const categoryResolution = applyImportedCategories(updates, newCategories, labels, () => crypto.randomUUID());
        setLabels(categoryResolution.labels);
        const retainedIds = new Set(updates.map((event) => event.id));
        setEvents((current) => {
          const next = current.map((event) => event.monitorSourceId === source.id && !retainedIds.has(event.id) ? { ...event, monitorSourceId: undefined, monitorEventKey: undefined } : event);
          categoryResolution.events.forEach((update) => { const index = next.findIndex((event) => event.id === update.id); const originalId = nextCandidates.find((candidate) => candidate.calendarEventId === update.id)?.event.id || ""; const styled = applyEventAppearance(update, selection.appearances?.[originalId] || {}, index >= 0 ? next[index] : undefined); if (index < 0 && update.labelIds?.length) styled.labelIds = Array.from(new Set([...(styled.labelIds || []), ...update.labelIds])); if (index >= 0) next[index] = styled; else next.push(styled); });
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
      const styledIncoming = incoming.map((event) => applyEventAppearance(event, selection?.appearances?.[event.id] || {}));
      const accepted = sourceId ? styledIncoming.map((event) => ({ ...event, monitorSourceId: sourceId, monitorEventKey: sourceCandidateKey(event) })) : withoutIcalDuplicates(events, styledIncoming);
      const importedCategories = Object.fromEntries(accepted.filter((event) => event.importedCategories?.length).map((event) => [event.id, event.importedCategories!]));
      const resolved = applyImportedCategories(accepted, importedCategories, labels, () => crypto.randomUUID());
      const imported = resolved.events;
      setLabels(resolved.labels);
      setEvents((current) => [...current, ...imported]);
      if (monitor && sourceId && selection) {
        const includedIds = new Set(selection.includedIds);
        const importedByKey = new Map(imported.map((event) => [sourceCandidateKey(event), event.id]));
        const startedAt = new Date().toISOString();
        setMonitoredSources((current) => [...current, { id: sourceId, url: monitor.url, cadence: monitor.cadence, lastCheckedAt: startedAt, nextCheckAt: new Date(Date.now() + cadenceMilliseconds[monitor.cadence]).toISOString(), failureCount: 0, candidates: selection.allCandidates.map((event) => ({ key: sourceCandidateKey(event), event, listingEvent: event.listingSnapshot || event, included: includedIds.has(event.id), calendarEventId: includedIds.has(event.id) ? importedByKey.get(sourceCandidateKey(event)) : undefined, selectedAlternatives: selectedAlternatives(event) })) }]);
      }
      recordUsage({ action: "smart_import_complete", source: sourceKind, outcome: incoming.length ? "success" : "empty", candidateBucket: candidateBucket(incoming.length) });
      setToast(`${imported.length} event${imported.length === 1 ? "" : "s"} imported${incoming.length > imported.length ? `; ${incoming.length - imported.length} already present` : ""}`);
    }
    if (incoming.length || activeReview) rotateTagline("smart-import");
    setSourceOpen(false); setSourceKind("link"); setSourceUrl(""); setSourceText(""); setSourceEvents([]); setSourceError("");
  };
  const cancelScan = () => { scanRequest.current?.abort(); scanRequest.current = null; };
  const openMonitorReview = (review: PendingMonitorReview) => {
    cancelScan();
    const source = monitoredSourcesRef.current.find((item) => item.id === review.sourceId);
    if (!source) return;
    setActiveMonitorReviewId(review.id); setSourceKind("link"); setSourceUrl(source.url); setSourceText(""); setSourceEvents(review.events); setSourceTruncated(false); setSourceWarning(""); setSourceError(""); setSourceOpen(true); setMonitorOpen(false);
  };
  const openSourceImport = () => { cancelScan(); setActiveMonitorReviewId(null); setSourceKind("link"); setSourceUrl(""); setSourceText(""); setSourceEvents([]); setSourceTextReview(null); setSourceTruncated(false); setSourceWarning(""); setSourceError(""); setSourceLoading(false); setSourceOpen(true); };
  const closeSourceImport = () => { cancelScan(); setSourceOpen(false); setSourceKind("link"); setSourceUrl(""); setSourceText(""); setSourceEvents([]); setSourceTextReview(null); setSourceTruncated(false); setSourceWarning(""); setSourceError(""); setSourceLoading(false); };
  const changeSourceKind = (kind: SourceKind) => { cancelScan(); setSourceKind(kind); setSourceEvents([]); setSourceTextReview(null); setSourceTruncated(false); setSourceWarning(""); setSourceError(""); setSourceLoading(false); };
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

  const recheckActiveSourceInHour = () => {
    const review = pendingMonitorReviews.find((item) => item.id === activeMonitorReviewId);
    if (!review) return;
    const retryAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    setPendingMonitorReviews((current) => current.map((item) => item.id === review.id ? { ...item, events: sourceEvents } : item));
    setMonitoredSources((current) => current.map((item) => item.id === review.sourceId ? { ...item, retryAt } : item));
    setToast("Source recheck scheduled for an hour from now");
  };

  const setTaglinePreference = (enabled: boolean) => { detailsChanged.current = true; changingTaglineRef.current = enabled; setChangingTagline(enabled); if (!enabled) { lastTaglineId.current = undefined; setTagline(DEFAULT_TAGLINE); } };
  const closeDetails = () => { setDetailsOpen(false); if (detailsChanged.current) rotateTagline("settings"); detailsChanged.current = false; };
  const createLabel = (name: string, onCreated?: (id: string) => void): string | undefined => {
    const cleaned = name.trim();
    if (!cleaned || cleaned.length > 60) return "Enter a label name of up to 60 characters.";
    if (labels.some((label) => label.name.toLocaleLowerCase() === cleaned.toLocaleLowerCase())) return "That label already exists.";
    const id = crypto.randomUUID();
    setLabels((current) => [...current, { id, name: cleaned, color: defaultLabelColor }]);
    onCreated?.(id);
  };
  const renameLabel = (id: string, name: string): string | undefined => {
    const cleaned = name.trim();
    if (!cleaned || cleaned.length > 60) return "Enter a label name of up to 60 characters.";
    if (labels.some((label) => label.id !== id && label.name.toLocaleLowerCase() === cleaned.toLocaleLowerCase())) return "That label already exists.";
    setLabels((current) => current.map((label) => label.id === id ? { ...label, name: cleaned } : label));
  };
  const setLabelColor = (id: string, color: string) => {
    if (!isEventColor(color)) return;
    setLabels((current) => current.map((label) => label.id === id ? { ...label, color: color.toLowerCase() } : label));
  };
  const removeLabel = (id: string) => {
    const label = labels.find((item) => item.id === id);
    if (!label || !window.confirm(`Remove the label “${label.name}”? Events will remain on your calendar.`)) return;
    setLabels((current) => current.filter((item) => item.id !== id));
    setLabelFilter((current) => current.filter((item) => item !== id));
    setEvents((current) => current.map((event) => event.labelIds?.includes(id) ? { ...event, labelIds: event.labelIds.filter((item) => item !== id) } : event));
  };
  const toggleEventLabel = (eventId: string, labelId: string) => {
    setEvents((current) => current.map((event) => {
      if (event.id !== eventId) return event;
      const existing = event.labelIds || [];
      return { ...event, labelIds: existing.includes(labelId) ? existing.filter((id) => id !== labelId) : [...existing, labelId] };
    }));
  };
  const activeReviewSource = monitoredSources.find((source) => source.id === pendingMonitorReviews.find((review) => review.id === activeMonitorReviewId)?.sourceId);
  const previousAppearance = Object.fromEntries((activeReviewSource?.candidates || []).flatMap((candidate) => { const event = events.find((item) => item.id === candidate.calendarEventId); return event ? [[candidate.key, event]] : []; }));
  return <TaglineSettingsContext.Provider value={{ enabled: changingTagline, setEnabled: setTaglinePreference }}><RecheckContext.Provider value={activeMonitorReviewId ? recheckActiveSourceInHour : null}><div className="app-shell" data-palette={palette} data-theme={theme} style={{ visibility: monitorReady || tabState === "waiting" || tabState === "unsupported" ? "visible" : "hidden" }}>
    <header className={`topbar ${workspaceMenuOpen ? "workspace-menu-open" : ""}`}><div className="mx-auto flex h-full max-w-[1440px] items-center justify-between px-[42px] max-[620px]:px-[18px]">
      <div className="flex items-center gap-3"><div className="brand-mark">E</div><div><div className="serif text-[18px] tracking-[-.03em]">EventScannerPlanner</div><div className="hide-mobile text-[9px] uppercase tracking-[.17em] text-[#91a098]">Easy Calendar Builder + Importer</div></div></div>
      <div className="mobile-workspace"><button type="button" className="button workspace-toggle" aria-expanded={workspaceMenuOpen} aria-controls="mobile-workspace-navigation" onClick={() => setWorkspaceMenuOpen((open) => !open)}>Workspace <span aria-hidden="true">{workspaceMenuOpen ? "▴" : "▾"}</span>{pendingMonitorReviews.length > 0 && <span className="monitor-count">{pendingMonitorReviews.length}</span>}</button>{workspaceMenuOpen && <nav id="mobile-workspace-navigation" className="mobile-workspace-menu" aria-label="Workspace"><button className="sidebar-link active" onClick={() => setWorkspaceMenuOpen(false)}><Icon name="calendar" size={15}/> My calendar</button><button className="sidebar-link" onClick={() => { setWorkspaceMenuOpen(false); openSourceImport(); }}><Icon name="spark" size={15}/> Smart import</button><button className="sidebar-link" onClick={() => { setWorkspaceMenuOpen(false); setMonitorOpen(true); }}><Icon name="refresh" size={15}/> Monitored sources{pendingMonitorReviews.length ? <span className="monitor-count">{pendingMonitorReviews.length}</span> : null}</button><button className="sidebar-link" onClick={() => { setWorkspaceMenuOpen(false); setOrganizeOpen(true); }}><Icon name="pin" size={15}/> Organize</button><button className="sidebar-link sidebar-details" onClick={() => { setWorkspaceMenuOpen(false); setDetailsOpen(true); }}>More</button><button className="sidebar-link sidebar-details sidebar-help" onClick={() => { setWorkspaceMenuOpen(false); setHelpOpen(true); }}><span className="sidebar-help-label">How to use</span> *</button></nav>}</div>
    </div></header>
    <StorageMessages failure={storageFailure} notice={storageNotice} onExport={() => exportEvents()} onDismiss={() => setStorageNotice(null)}/>
    <main className="page-grid">
      <aside className="sidebar">
        <div className="sidebar-nav"><div className="nav-label mb-3">Workspace</div><button className="sidebar-link active"><Icon name="calendar" size={15}/> My calendar</button><button className="sidebar-link" onClick={openSourceImport}><Icon name="spark" size={15}/> Smart import</button><button className="sidebar-link" onClick={() => setMonitorOpen(true)}><Icon name="refresh" size={15}/> Monitored sources{pendingMonitorReviews.length ? <span className="monitor-count">{pendingMonitorReviews.length}</span> : null}</button><button className="sidebar-link" onClick={() => setOrganizeOpen(true)}><Icon name="pin" size={15}/> Organize</button><button className="sidebar-link sidebar-details" onClick={() => setDetailsOpen(true)}>More</button><button className="sidebar-link sidebar-details sidebar-help" onClick={() => setHelpOpen(true)}><span className="sidebar-help-label">How to use</span> *</button></div>
        <div className="calendar-mini"><div className="mb-3 flex items-center justify-between"><span className="serif text-[15px]">{monthFormatter.format(viewDate)}</span><div className="flex gap-1"><button className="button icon !min-h-[25px] !h-[25px] !w-[25px]" aria-label="Previous month" onClick={() => setViewDate(shiftMonth(viewDate, -1))}><span className="rotate-180"><Icon name="chevron" size={12}/></span></button><button className="button icon !min-h-[25px] !h-[25px] !w-[25px]" aria-label="Next month" onClick={() => setViewDate(shiftMonth(viewDate, 1))}><Icon name="chevron" size={12}/></button></div></div><MiniCalendar viewDate={viewDate} todayString={todayString} onChoose={openDayView}/></div>
        <div className="sidebar-note mt-9 pt-5"><div className="nav-label mb-3">Quick notes</div><p className="text-[12px] leading-[1.6]">Import an <strong className="font-bold">.ics</strong> file from any calendar app to bring your plans into this calendar.</p></div>
      </aside>
      <section className="content">
        <div className="content-head"><TaglineDisplay text={tagline}/><div className="actions"><input ref={fileInput} type="file" accept=".ics,text/calendar" className="hidden" onChange={importEvents}/><button className="button smart-import" onClick={openSourceImport}><Icon name="spark" size={14}/> Smart import <span className="smart-import-dot"/></button><div className="split-action"><button className="button split-main" onClick={() => { setOpenMenu(null); fileImportMode.current = "append"; fileInput.current?.click(); }}><Icon name="download" size={14}/> Import .ics</button><button type="button" className="button split-caret" aria-label="More import options" aria-expanded={openMenu === "import"} onClick={() => setOpenMenu((menu) => menu === "import" ? null : "import")}><Icon name="chevron" size={13}/></button>{openMenu === "import" && <div className="action-menu"><button type="button" onClick={() => requestClearCalendar("import")}>Clear and import</button></div>}</div><div className="split-action"><button className="button split-main" onClick={() => { setOpenMenu(null); exportEvents(); }}><Icon name="upload" size={14}/> Export .ics</button><button type="button" className="button split-caret" aria-label="More export options" aria-expanded={openMenu === "export"} onClick={() => setOpenMenu((menu) => menu === "export" ? null : "export")}><Icon name="chevron" size={13}/></button>{openMenu === "export" && <div className="action-menu"><button type="button" onClick={() => { setOpenMenu(null); setExportSelectionOpen(true); }}>Select events</button></div>}</div><button className="button clear-calendar" onClick={() => requestClearCalendar("calendar")}><Icon name="trash" size={14}/> Clear calendar</button><button className="button primary" onClick={() => openNew()}><Icon name="plus" size={15}/> Add event</button></div></div>
        {labelFilter.length > 0 && <div className="import-quality-notice" role="status">Calendar filtered by {labelFilter.length} label{labelFilter.length === 1 ? "" : "s"}. <button type="button" className="underline" onClick={() => setLabelFilter([])}>Show all events</button></div>} {displayOffset !== 0 && <div className="import-quality-notice" role="status">Calendar display shifted {formatDisplayOffset(displayOffset)}. Saved times and exports are unchanged. <button type="button" onClick={() => setDisplayOffset(0)}>Reset</button></div>}<div className="calendar-card"><div className="calendar-toolbar"><div className="flex items-center gap-3"><button className="button icon" aria-label={calendarMode === "month" ? "Previous month" : "Previous year"} onClick={() => setViewDate(calendarMode === "month" ? shiftMonth(viewDate, -1) : shiftYear(viewDate, -1))}><span className="rotate-180"><Icon name="chevron" size={15}/></span></button><button className="button icon" aria-label={calendarMode === "month" ? "Next month" : "Next year"} onClick={() => setViewDate(calendarMode === "month" ? shiftMonth(viewDate, 1) : shiftYear(viewDate, 1))}><Icon name="chevron" size={15}/></button><button className="button !min-h-[33px] !px-3" onClick={goToday}>Today</button></div><div className="month-name">{calendarMode === "month" && <span>{monthOnlyFormatter.format(viewDate)} </span>}{editingYear ? <input className="year-jump" type="number" min={MIN_CALENDAR_YEAR} max={MAX_CALENDAR_YEAR} value={yearInput} autoFocus aria-label="Jump to year" onChange={(e) => setYearInput(e.target.value)} onBlur={submitYear} onKeyDown={(e) => { if (e.key === "Enter") submitYear(); if (e.key === "Escape") { setYearInput(String(viewDate.getFullYear())); setEditingYear(false); } }}/> : <button type="button" className="year-button" onClick={() => { setYearInput(String(viewDate.getFullYear())); setEditingYear(true); }} aria-label="Type a year to jump to">{viewDate.getFullYear()}</button>}</div><div className="toolbar-actions"><span className="hidden text-[11px] text-[#84918a] sm:inline">{calendarMode === "month" ? "Month view" : "Year view"}</span><button className="button icon" aria-label={calendarMode === "month" ? "Switch to year view" : "Switch to month view"} onClick={() => setCalendarMode((mode) => mode === "month" ? "year" : "month")}><Icon name="calendar" size={15}/></button></div></div>{calendarMode === "month" ? <><div className="week-head">{["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].map((day) => <div key={day}>{day}</div>)}</div><div className="month-grid">{days.map((date) => { const dateString = isoDate(date); const dayEvents = eventsFor(dateString); return <div className={`day-cell ${date.getMonth() !== viewDate.getMonth() ? "outside" : ""} ${dateString === todayString ? "today" : ""}`} key={dateString} onClick={() => openDayView(dateString)}><div className="day-number"><button type="button" className={`day-date ${dateString === todayString ? "today-dot" : ""}`} onClick={(e) => { e.stopPropagation(); openDayView(dateString); }} aria-label={`Show day view for ${dateString}`}>{date.getDate()}</button><button className="day-add" onClick={(e) => { e.stopPropagation(); openNew(dateString); }} aria-label={`Add event on ${dateString}`}>+</button></div>{dayEvents.slice(0, 3).map((event) => <button key={`${event.id}-${dateString}`} className="event-chip" style={{ borderColor: colorMap[event.color].border, backgroundColor: colorMap[event.color].background, backgroundImage: labelBackground(event, labels), backgroundSize: "45% 100%", backgroundPosition: "right 6px center", backgroundRepeat: "no-repeat" }} title={[event.title, ...labels.filter((label) => event.labelIds?.includes(label.id)).map((label) => label.name)].join(" · ")} onClick={(e) => { e.stopPropagation(); const original = events.find((item) => item.id === event.id) || event; setSelected({ ...original, endDate: original.endDate || original.date }); }}><span className="event-time">{event.allDay ? "All day" : displayTime(event.startTime)}</span>{event.status ? `[${event.status}] ` : ""}{event.title}</button>)}{dayEvents.length > 3 && <button type="button" className="event-overflow" aria-label={`Show ${dayEvents.length - 3} more event${dayEvents.length - 3 === 1 ? "" : "s"} on ${dateString}`} title={`Show ${dayEvents.length - 3} more event${dayEvents.length - 3 === 1 ? "" : "s"}`} onClick={(e) => { e.stopPropagation(); openDayView(dateString); }}><span aria-hidden="true">+</span><span className="event-overflow-dots" aria-hidden="true">{dayEvents.slice(3, 6).map((event) => <span className="event-overflow-dot" key={event.id} style={{ backgroundColor: event.color }}/>)}</span></button>}</div>; })}</div></> : <YearView year={viewDate.getFullYear()} eventsFor={eventsFor} todayString={todayString} onChoose={(date) => { setCalendarMode("month"); openDayView(date); }}/>}</div>
        <div className="legend"><span className="legend-future" aria-hidden="true"><i className="legend-dot bg-[#4b9477]"/> Personal</span><span className="legend-future" aria-hidden="true"><i className="legend-dot bg-[#d6a72c]"/> Important</span><span className="ml-auto">{events.length} total event{events.length === 1 ? "" : "s"}</span></div>
        <section className="upcoming"><div className="section-heading"><h2>Coming up</h2><span>Next on your calendar</span></div>{upcoming.length ? <div className="upcoming-list">{upcoming.map((event) => <button key={event.id} className="upcoming-card text-left" onClick={() => { setSelected(events.find((item) => item.id === event.id) || event); setViewDate(monthStart(fromIso(event.date))); }}><div className="upcoming-date">{event.date < todayString ? "Ongoing" : shortDateFormatter.format(fromIso(event.date))} · {event.allDay ? "All day" : displayTime(event.startTime)}</div><h3>{event.status ? `[${event.status}] ` : ""}{event.title}</h3><p>{event.location || "No location added"}</p></button>)}</div> : <div className="empty">No upcoming events yet. Add one to start shaping your week.</div>}</section>
      </section>
    </main>
    <footer className="app-footer"><div className="app-footer-inner"><p>Your events are stored in this browser and are not saved without exporting.</p><div className="footer-status"><span>Last import <strong>{formatActivityDate(lastImportedAt)}</strong></span><span>Last .ics export <strong>{formatActivityDate(lastExportedAt)}</strong></span></div><div className="footer-links"><button type="button" className="details-button" onClick={() => setDetailsOpen(true)}>More</button><button type="button" className="details-button footer-help" onClick={() => setHelpOpen(true)}><span className="sidebar-help-label">How to use</span> *</button></div></div></footer>
    {pendingMonitorReviews.length > 0 && <button type="button" className="fixed bottom-5 right-5 z-30 rounded-lg border border-[#b9d8c1] bg-white px-4 py-3 text-left shadow-lg" onClick={() => setMonitorOpen(true)}><span className="block text-[12px] font-bold text-[#315c48]">{pendingMonitorReviews.length} source{pendingMonitorReviews.length === 1 ? " has" : "s have"} changes</span><span className="mt-1 block text-[11px] text-[#718078]">Review before updating your calendar</span></button>}
    {icalImportReview && <IcalImportReviewModal review={icalImportReview} onClose={() => setIcalImportReview(null)} onImport={finishIcalImport}/>} {organizeOpen && <OrganizeModal labels={labels} events={events} selectedLabels={labelFilter} onFilter={setLabelFilter} onCreate={createLabel} onRename={renameLabel} onColor={setLabelColor} onDelete={removeLabel} onToggleEvent={toggleEventLabel} onSelectEvent={(event) => { setOrganizeOpen(false); setSelected(event); }} onClose={() => setOrganizeOpen(false)}/>} {helpOpen && <HelpModal onClose={() => setHelpOpen(false)}/>} {exportSelectionOpen && <ExportSelectionModal events={events} labels={labels} onClose={() => setExportSelectionOpen(false)} onExport={(items) => { if (exportEvents(items)) setExportSelectionOpen(false); }}/>} {detailsOpen && <DetailsModal displayOffset={displayOffset} onDisplayOffsetChange={(value) => { if (value !== displayOffset) { detailsChanged.current = true; setDisplayOffset(value); } }} palette={palette} theme={theme} onPaletteChange={(value) => { if (value !== palette) { detailsChanged.current = true; setPalette(value); } }} onThemeChange={(value) => { if (value !== theme) { detailsChanged.current = true; setTheme(value); } }} onClose={closeDetails}/>} {selected && <EventModal key={`${selected.id}-${selected.monitorSourceId || "detached"}`} event={selected} labels={labels} onCreateLabel={createLabel} onMonitoredLabels={(id, labelIds) => setEvents((current) => current.map((item) => item.id === id ? { ...item, labelIds } : item))} onDetach={detachEvent} displayOffset={displayOffset} onClose={() => setSelected(null)} onSave={saveEvent} onDelete={requestDelete}/>} {deleteTarget && <DeleteConfirmation event={deleteTarget} onCancel={() => setDeleteTarget(null)} onConfirm={() => deleteEvent(deleteTarget.id)}/>} {clearIntent && <ClearCalendarConfirmation eventCount={events.length} sourceCount={monitoredSources.length} replacementCount={replacementEvents?.length || 0} intent={clearIntent} onCancel={() => { setClearIntent(null); setReplacementEvents(null); setReplacementCategories({}); }} onConfirm={confirmClearCalendar}/>} {dayViewDate && <DayView date={dayViewDate} events={eventsFor(dayViewDate)} labels={labels} onClose={() => setDayViewDate(null)} onAdd={() => { setDayViewDate(null); openNew(dayViewDate); }} onSelect={(id) => { const event = events.find((item) => item.id === id); if (event) { setDayViewDate(null); setSelected({ ...event, endDate: event.endDate || event.date }); } }}/>} {monitorOpen && <MonitorModal sources={monitoredSources} reviews={pendingMonitorReviews} onStop={stopMonitoring} onClose={() => setMonitorOpen(false)} onReview={openMonitorReview} onCheck={() => void checkMonitoredSources(false)}/>} {sourceOpen && <SourceModal labels={labels} onCreateLabel={createLabel} previousAppearance={previousAppearance} kind={sourceKind} url={sourceUrl} text={sourceText} textReview={sourceTextReview} truncated={sourceTruncated} warning={sourceWarning} removedCount={activeMonitorReviewId ? (pendingMonitorReviews.find((review) => review.id === activeMonitorReviewId)?.removedCount || 0) : 0} events={sourceEvents} loading={sourceLoading} error={sourceError} reviewing={Boolean(activeMonitorReviewId)} reviewTime={pendingMonitorReviews.find((review) => review.id === activeMonitorReviewId)?.createdAt} previouslyIncludedKeys={activeMonitorReviewId ? (monitoredSources.find((source) => source.id === pendingMonitorReviews.find((review) => review.id === activeMonitorReviewId)?.sourceId)?.candidates.filter((candidate) => candidate.included).map((candidate) => candidate.key) || []) : []} previouslyExcludedKeys={activeMonitorReviewId ? (monitoredSources.find((source) => source.id === pendingMonitorReviews.find((review) => review.id === activeMonitorReviewId)?.sourceId)?.candidates.filter((candidate) => !candidate.included).map((candidate) => candidate.key) || []) : []} onKindChange={changeSourceKind} onUrlChange={(value) => { cancelScan(); setSourceLoading(false); setSourceError(""); setSourceWarning(""); setSourceTruncated(false); setSourceUrl(value); }} onTextChange={(value) => { cancelScan(); setSourceLoading(false); setSourceText(value); }} onTextReviewChange={setSourceTextReview} onExtract={extractSource} onClose={() => { setActiveMonitorReviewId(null); closeSourceImport(); }} onImport={importExtracted} onEventsChange={setSourceEvents}/>} {toast && <div className="toast">{toast}</div>}
    {(tabState === "waiting" || tabState === "unsupported") && <div className="modal-backdrop tab-lock-backdrop"><section className="modal delete-modal" role="alertdialog" aria-modal="true"><div className="modal-head"><h2>{tabState === "waiting" ? "Calendar open in another tab" : "Browser coordination unavailable"}</h2></div><div className="modal-body"><p>{tabState === "waiting" ? "Close the other tab to edit here. This tab will open automatically when it is safe." : "This browser cannot safely coordinate calendar changes across tabs. Your existing events are read-only here; use a current browser to edit them."}</p>{tabState === "unsupported" && eventsReady && <button type="button" className="button" onClick={() => exportEvents()}>Export recoverable events (.ics)</button>}</div></section></div>}
  </div></RecheckContext.Provider></TaglineSettingsContext.Provider>;
}

export function StorageMessages({ failure, notice, onExport, onDismiss }: { failure: string; notice: StorageNotice | null; onExport: () => void; onDismiss: () => void }) {
  return <>{failure && <div className="storage-failure" role="alert"><strong>Changes are not being saved.</strong> {failure} <button type="button" onClick={onExport}>Export recoverable events (.ics)</button></div>}
    {!failure && notice && <div className="storage-notice" role="status"><div className="storage-notice-inner"><div><strong>{notice.reason === "import" ? "Saved in this browser" : "Your calendar is local to this browser"}</strong><span>{notice.reason === "import" ? "Export an .ics copy whenever you want a copy outside this browser." : notice.reason === "reload" ? "Your events were restored after this refresh. Export a copy if you need to move or protect them." : "Export an .ics copy to keep events outside this browser."}</span></div><div className="storage-notice-actions"><button type="button" className="storage-backup" onClick={onExport}>Export .ics</button><button type="button" className="storage-notice-close" aria-label="Dismiss storage reminder" onClick={onDismiss}><Icon name="close" size={15}/></button></div></div></div>}</>;
}

function labelBackground(event: CalendarEvent, labels: EventLabel[]): string | undefined {
  const colors = (event.labelIds || []).flatMap((id) => { const label = labels.find((item) => item.id === id); return label ? [label.color || defaultLabelColor] : []; }).slice(0, 3);
  if (!colors.length) return undefined;
  const stops = colors.map((color, index) => `color-mix(in srgb, ${color} 18%, white) ${index * 100 / colors.length}% ${(index + 1) * 100 / colors.length}%`).join(", ");
  return `linear-gradient(to right, ${stops})`;
}

function LabelColorMenu({ label, onChange }: { label: EventLabel; onChange: (color: string) => void }) {
  const color = label.color || defaultLabelColor;
  return <details className="label-color-menu"><summary aria-label={`Change color for ${label.name}`}><span className="label-color-sample" style={{ backgroundColor: color }}/><span>Color</span></summary><div className="label-color-options"><ColorPicker label={`Colors for ${label.name}`} color={color} primaryColors={primaryLabelColors} onChange={onChange}/></div></details>;
}

function OrganizeModal({ labels, events, selectedLabels, onFilter, onCreate, onRename, onColor, onDelete, onToggleEvent, onSelectEvent, onClose }: { labels: EventLabel[]; events: CalendarEvent[]; selectedLabels: string[]; onFilter: (ids: string[]) => void; onCreate: (name: string) => string | undefined; onRename: (id: string, name: string) => string | undefined; onColor: (id: string, color: string) => void; onDelete: (id: string) => void; onToggleEvent: (eventId: string, labelId: string) => void; onSelectEvent: (event: CalendarEvent) => void; onClose: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"date" | "name">("date");
  const [grouped, setGrouped] = useState(false);
  // Keep all events reachable here, including unlabeled events hidden by the
  // calendar filter, so a user can assign them a label without clearing it.
  const found = searchEvents(events, query, sort);
  const groups = grouped ? [...labels.map((label) => ({ id: label.id, title: label.name, events: found.filter((event) => event.labelIds?.includes(label.id)) })), { id: "unlabeled", title: "No label", events: found.filter((event) => !event.labelIds?.some((id) => labels.some((label) => label.id === id))) }].filter((group) => group.events.length) : [{ id: "all", title: "", events: found }];
  const toggleFilter = (id: string) => onFilter(selectedLabels.includes(id) ? selectedLabels.filter((item) => item !== id) : [...selectedLabels, id]);
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}><section className="modal source-modal" role="dialog" aria-modal="true" aria-labelledby="organize-title"><div className="modal-head"><div><h2 id="organize-title">Organize</h2><p>Label, find and filter your events.</p></div><button type="button" className="button icon !border-0" aria-label="Close organize" onClick={onClose}><Icon name="close"/></button></div><div className="modal-body organize-body">
    <section><h3>Labels</h3><p>Create labels, assign them to events, and choose their colors. The first three label colors appear behind an event on the calendar.</p><form className="organize-create" onSubmit={(e) => { e.preventDefault(); const problem = onCreate(name); setError(problem || ""); if (!problem) setName(""); }}><input aria-label="New label name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="New label, e.g. School"/><button className="button primary" type="submit">Add label</button></form>{error && <p role="alert">{error}</p>}
      {labels.length > 0 && <div className="organize-labels">{labels.map((label) => <div className="organize-label-row" key={label.id}>{editingId === label.id ? <form className="organize-create" onSubmit={(e) => { e.preventDefault(); const problem = onRename(label.id, editingName); setError(problem || ""); if (!problem) setEditingId(null); }}><input aria-label={`Rename ${label.name}`} maxLength={60} value={editingName} onChange={(e) => setEditingName(e.target.value)}/><button type="submit" className="button">Save</button><button type="button" className="button" onClick={() => { setEditingId(null); setError(""); }}>Cancel</button></form> : <><span>{label.name}</span><LabelColorMenu label={label} onChange={(color) => onColor(label.id, color)}/><button type="button" className="button" onClick={() => { setEditingId(label.id); setEditingName(label.name); setError(""); }}>Rename</button><button type="button" className="button" onClick={() => onDelete(label.id)}>Remove</button></>}</div>)}</div>}</section>
    <section><h3>Filter calendar by label</h3><p>{selectedLabels.length ? "Showing events with any selected label. Exports still include all events unless you select specific ones." : "No filter: all events are visible."}</p>{labels.length ? <div className="organize-checks">{labels.map((label) => <label key={label.id}><input type="checkbox" checked={selectedLabels.includes(label.id)} onChange={() => toggleFilter(label.id)}/> {label.name}</label>)}{selectedLabels.length > 0 && <button type="button" className="button" onClick={() => onFilter([])}>Show all</button>}</div> : <p>Add a label to filter your calendar.</p>}</section>
    <section><h3>Find and label events</h3><div className="organize-search"><input aria-label="Search events" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name, location or notes"/><label>Sort by <select value={sort} onChange={(e) => setSort(e.target.value as "date" | "name")}><option value="date">Date</option><option value="name">Name</option></select></label><label><input type="checkbox" checked={grouped} onChange={(e) => setGrouped(e.target.checked)}/> Group by label</label></div><p>{found.length} event{found.length === 1 ? "" : "s"}. Search includes events hidden by the calendar filter. Repeating events appear once as a series.</p>
      {found.length ? groups.map((group) => <div key={group.id} className="organize-group">{group.title && <h4>{group.title}</h4>}{group.events.map((event) => <div className="organize-event" key={event.id}><button type="button" className="organize-event-open" onClick={() => onSelectEvent(event)}><strong>{event.title}</strong><span>{event.date} · {event.allDay ? "All day" : displayTime(event.startTime)}{event.recurrenceRule ? " · Repeats" : ""}{event.location ? ` · ${event.location}` : ""}</span></button>{labels.length > 0 && <details><summary>Labels{event.labelIds?.length ? ` (${event.labelIds.filter((id) => labels.some((label) => label.id === id)).length})` : ""}</summary><div className="organize-checks">{labels.map((label) => <label key={label.id}><input type="checkbox" checked={Boolean(event.labelIds?.includes(label.id))} onChange={() => onToggleEvent(event.id, label.id)}/> {label.name}</label>)}</div></details>}</div>)}</div>) : <div className="empty">No matching events.</div>}
    </section><div className="modal-footer"><span/><button type="button" className="button primary" onClick={onClose}>Done</button></div>
  </div></section></div>;
}

function HelpModal({ onClose }: { onClose: () => void }) {
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="modal source-modal help-modal" role="dialog" aria-modal="true" aria-labelledby="help-title">
      <div className="modal-head"><div><h2 id="help-title">Make a calendar from almost anywhere</h2><p>Collect events, review the details, and make a plan that works for you.</p></div><button type="button" className="button icon !border-0" aria-label="Close help" onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body help-content">
        <section className="help-start"><h3>Give it a spin</h3><ol><li><strong>Choose Smart import.</strong> Start with a public event page, paste a schedule, or add a screenshot.</li><li><strong>Review what we find.</strong> Check the dates and details, choose between possible values, and skip anything you don’t want.</li><li><strong>Monitor updating sources.</strong> Optionally check a public link for changes while the app is open, then review any updates.</li><li><strong>Import and make it yours.</strong> Add events to your calendar, make changes, and export an .ics file when you’re ready.</li></ol></section>
        <p className="help-intro">Build a calendar from more than one place, keep an eye on a changing schedule, and take your events with you to another calendar app.</p>
        <div className="help-details">
          <details><summary>Scan a link, text, or image</summary><div><p>Smart import looks for event names, dates, times, locations and other details in public pages. Paste text from an email, schedule or website, or upload or paste a clear screenshot.</p><p>The scanner makes its best guesses; always review the results. Low-confidence candidates are tucked into a separate section where you can choose to include them. Some pages block scans, require sign-in or load their content in ways the scanner can’t read; text or image import may help.</p><p>Image recognition runs in your browser. Recognized text is sent to the server for event processing, and you can edit it before importing.</p></div></details>
          <details><summary>Compare and adjust candidates</summary><div><p>Pick between possible values for a field, edit event details, or skip a candidate. Some link results offer an event-page scan for more details; you can undo it if the result isn’t helpful.</p><p>When monitoring is enabled, select from the source’s available choices. To make a manual edit later, detach the event from its monitored source.</p></div></details>
          <details><summary>Keep up with a changing source</summary><div><p>While importing a link, choose <strong>Check this source for updates</strong> and a schedule. When the app is open, it checks for overdue sources and lets you review new, changed or no-longer-listed events before applying updates.</p><p>Use Monitored sources to check manually or stop monitoring. Checking doesn’t run while the app is closed.</p></div></details>
          <details><summary>Plan, repeat, and personalize</summary><div><p>Click a day to see its events, or use Add event. Click an event to edit or remove it. Repeat options include daily, weekly, every other week, monthly and yearly, with an optional end date.</p><p>Use Organize to create labels, assign them to events, search, and filter the calendar. Use More to change colors or dark mode, enable changing messages, or temporarily shift the displayed times for time-zone math. The shift doesn’t change saved events or exports.</p></div></details>
          <details><summary>Import, export, and keep a copy</summary><div><p>Import an .ics file from another calendar, or export all or selected events to use in a compatible calendar app. Repeating events are exported as complete series.</p><p>Your events are stored in this browser. Clearing browser data or using a different browser can leave them unavailable, so export an .ics copy when you need one elsewhere. Our .ics exports include label names and colors, but other calendar apps may ignore or remove them. Monitored sources and some app-specific settings are not preserved.</p>{analyticsEnabled && <p>A random browser identifier helps estimate how many browsers use the app. Clearing browser data resets it.</p>}</div></details>
        </div>
        <div className="modal-footer"><span/><button type="button" className="button primary" onClick={onClose}>Done</button></div>
      </div>
    </section>
  </div>;
}

function IcalImportReviewModal({ review, onClose, onImport }: { review: IcalImportReview; onClose: () => void; onImport: (events: CalendarEvent[]) => void }) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(review.events.map((event) => event.id)));
  const toggle = (id: string) => setSelected((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const events = [...review.events].sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime));
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}><section className="modal source-modal" role="dialog" aria-modal="true" aria-labelledby="select-import-title"><div className="modal-head"><div><h2 id="select-import-title">Select events to import</h2><p>{review.filename} · Repeating events import as a complete series.</p></div><button type="button" className="button icon !border-0" aria-label="Close" onClick={onClose}><Icon name="close"/></button></div><div className="modal-body">{review.mode === "replace" && <div className="import-quality-notice">After choosing events, you’ll confirm before replacing your calendar.</div>}{(review.duplicates > 0 || review.unsupported > 0 || review.invalid > 0) && <div className="import-quality-notice" role="status">{review.duplicates > 0 && <p>{review.duplicates} duplicate event{review.duplicates === 1 ? " was" : "s were"} skipped.</p>}{review.unsupported > 0 && <p>{review.unsupported} event{review.unsupported === 1 ? " uses" : "s use"} recurrence or exceptions this calendar cannot display safely and {review.unsupported === 1 ? "was" : "were"} skipped.</p>}{review.invalid > 0 && <p>{review.invalid} event{review.invalid === 1 ? " has" : "s have"} invalid or unsupported dates and {review.invalid === 1 ? "was" : "were"} skipped.</p>}</div>}<div className="mb-4 flex gap-2"><button type="button" className="button" onClick={() => setSelected(new Set(review.events.map((event) => event.id)))}>Select all</button><button type="button" className="button" onClick={() => setSelected(new Set())}>Clear selection</button></div>{events.length ? <div className="space-y-2">{events.map((event) => <label key={event.id} className="flex items-center gap-3 rounded border p-3"><input type="checkbox" checked={selected.has(event.id)} onChange={() => toggle(event.id)}/><span><strong>{event.title}</strong><span className="block text-xs">{event.date}{event.endDate !== event.date ? ` – ${event.endDate}` : ""} · {event.allDay ? "All day" : displayTime(event.startTime)}{event.recurrenceRule ? " · Repeats" : ""}{event.location ? ` · ${event.location}` : ""}</span>{event.status && <span className="ical-import-status">Source status: {event.status}</span>}</span></label>)}</div> : <div className="empty">There are no new, usable events to import.</div>}<div className="modal-footer"><span>{selected.size} selected</span><div className="footer-actions"><button type="button" className="button" onClick={onClose}>Cancel</button><button type="button" className="button primary" disabled={!selected.size} onClick={() => onImport(review.events.filter((event) => selected.has(event.id)))}>{review.mode === "replace" ? "Continue" : "Import selected"}</button></div></div></div></section></div>;
}

function ExportSelectionModal({ events, labels, onClose, onExport }: { events: CalendarEvent[]; labels: EventLabel[]; onClose: () => void; onExport: (events: CalendarEvent[]) => void }) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(events.map((event) => event.id)));
  const [selectedLabels, setSelectedLabels] = useState<string[]>([]);
  const toggle = (id: string) => setSelected((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}><section className="modal source-modal" role="dialog" aria-modal="true" aria-labelledby="select-export-title"><div className="modal-head"><div><h2 id="select-export-title">Select events to export</h2><p>Repeating events export as a complete series.</p></div><button type="button" className="button icon !border-0" aria-label="Close" onClick={onClose}><Icon name="close"/></button></div><div className="modal-body">{labels.length > 0 && <div className="export-label-selection"><strong>Select by label</strong><p>Choose labels, then select events with any of them. You can adjust individual events afterward.</p><div className="organize-checks">{labels.map((label) => <label key={label.id}><input type="checkbox" checked={selectedLabels.includes(label.id)} onChange={() => setSelectedLabels((current) => current.includes(label.id) ? current.filter((id) => id !== label.id) : [...current, label.id])}/> {label.name}</label>)}</div><button type="button" className="button" disabled={!selectedLabels.length} onClick={() => setSelected(new Set(matchingLabelEventIds(events, selectedLabels)))}>Select matching events</button></div>}<div className="mb-4 flex gap-2"><button type="button" className="button" onClick={() => setSelected(new Set(events.map((event) => event.id)))}>Select all</button><button type="button" className="button" onClick={() => setSelected(new Set())}>Clear selection</button></div>{events.length ? <div className="space-y-2">{[...events].sort((a,b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime)).map((event) => <label key={event.id} className="flex items-center gap-3 rounded border p-3"><input type="checkbox" checked={selected.has(event.id)} onChange={() => toggle(event.id)}/><span><strong>{event.title}</strong><span className="block text-xs">{event.date} · {event.allDay ? "All day" : displayTime(event.startTime)}{event.recurrenceRule ? " · Repeats" : ""}</span></span></label>)}</div> : <div className="empty">There are no events to export.</div>}<div className="modal-footer"><span>{selected.size} selected</span><div className="footer-actions"><button type="button" className="button" onClick={onClose}>Cancel</button><button type="button" className="button primary" disabled={!selected.size} onClick={() => onExport(events.filter((event) => selected.has(event.id)))}>Export selected</button></div></div></div></section></div>;
}

function TaglineDisplay({ text }: { text: string }) {
  const container = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const frame = container.current;
    const title = heading.current;
    if (!frame || !title) return;
    let cancelled = false;
    const fit = () => {
      if (cancelled || !frame.clientWidth || !frame.clientHeight) return;
      title.style.fontSize = "";
      title.style.overflowY = "hidden";
      const preferred = Number.parseFloat(window.getComputedStyle(title).fontSize);
      const minimum = Math.min(preferred, Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize) * 0.875);
      let low = minimum; let high = preferred;
      title.style.fontSize = `${high}px`;
      if (title.scrollHeight <= frame.clientHeight && title.scrollWidth <= frame.clientWidth) return;
      for (let i = 0; i < 10; i += 1) {
        const middle = (low + high) / 2;
        title.style.fontSize = `${middle}px`;
        if (title.scrollHeight <= frame.clientHeight && title.scrollWidth <= frame.clientWidth) low = middle; else high = middle;
      }
      title.style.fontSize = `${low}px`;
      // Scrolling is a fallback only when text cannot fit at the minimum size.
      if (title.scrollHeight > frame.clientHeight) title.style.overflowY = "auto";
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    void document.fonts.ready.then(fit);
    return () => { cancelled = true; observer.disconnect(); };
  }, [text]);
  return <div className="tagline-wrap" ref={container}><h1 className="title tagline serif" ref={heading}>{text}</h1></div>;
}

function MiniCalendar({ viewDate, todayString, onChoose }: { viewDate: Date; todayString: string; onChoose: (date: string) => void }) {
  const first = monthStart(viewDate); const start = new Date(first); start.setDate(1 - first.getDay());
  return <div className="mini-grid"><div className="col-span-7 mb-1 grid grid-cols-7">{["S","M","T","W","T","F","S"].map((day, i) => <span key={`${day}-${i}`}>{day}</span>)}</div>{Array.from({ length: 35 }, (_, i) => { const date = new Date(start); date.setDate(start.getDate() + i); const value = isoDate(date); return <button type="button" key={value} className={`mini-day ${value === todayString ? "today" : ""} ${date.getMonth() !== viewDate.getMonth() ? "opacity-40" : ""}`} aria-label={`Show ${value}`} onClick={() => onChoose(value)}>{date.getDate()}</button>; })}</div>;
}

function YearView({ year, eventsFor, todayString, onChoose }: { year: number; eventsFor: (date: string) => CalendarEvent[]; todayString: string; onChoose: (date: string) => void }) {
  return <div className="year-grid">{Array.from({ length: 12 }, (_, month) => { const first = calendarDate(year, month); const start = new Date(first); start.setDate(1 - first.getDay()); return <section className="year-month" key={month}><h3>{monthOnlyFormatter.format(first)}</h3><div className="year-weekdays">{["S", "M", "T", "W", "T", "F", "S"].map((day, index) => <span key={`${day}-${index}`}>{day}</span>)}</div><div className="year-days">{Array.from({ length: 42 }, (_, index) => { const date = new Date(start); date.setDate(start.getDate() + index); const value = isoDate(date); const count = eventsFor(value).length; return <button type="button" className={`${date.getMonth() !== month ? "outside" : ""} ${value === todayString ? "today" : ""}`} key={value} aria-label={`Show ${value}${count ? `, ${count} event${count === 1 ? "" : "s"}` : ""}`} onClick={() => onChoose(value)}>{date.getDate()}{count > 0 && <i/>}</button>; })}</div></section>; })}</div>;
}

function DayView({ date, events, labels, onClose, onAdd, onSelect }: { date: string; events: CalendarEvent[]; labels: EventLabel[]; onClose: () => void; onAdd: () => void; onSelect: (id: string) => void }) {
  const sortedEvents = [...events].sort((left, right) => Number(Boolean(right.allDay)) - Number(Boolean(left.allDay)) || left.startTime.localeCompare(right.startTime));
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}><div className="modal day-modal"><div className="modal-head"><div><h2>{formatLongDate(date)}</h2><p>{events.length} event{events.length === 1 ? "" : "s"} scheduled</p></div><button type="button" className="button icon !border-0" onClick={onClose}><Icon name="close" size={17}/></button></div><div className="modal-body"><div className="mb-4 flex justify-end"><button type="button" className="button primary" onClick={onAdd}><Icon name="plus" size={14}/> Add event</button></div>{sortedEvents.length ? <div className="day-event-list">{sortedEvents.map((event) => <button type="button" key={event.id} className="day-event" style={{ borderLeftColor: colorMap[event.color].border }} onClick={() => onSelect(event.id)}><div className="day-event-time">{event.allDay ? "All day" : <>{displayTime(event.startTime)}<span>–{displayTime(event.endTime)}</span></>}</div><div><h3>{event.status ? `[${event.status}] ` : ""}{event.title}</h3>{event.location && <p><Icon name="pin" size={12}/>{event.location}</p>}{event.notes && <p className="day-event-notes">{event.notes}</p>}{Boolean(event.labelIds?.length) && <div className="day-event-labels" aria-label="Event labels">{labels.filter((label) => event.labelIds?.includes(label.id)).map((label) => <span className="day-event-label" key={label.id}><span className="day-event-label-color" aria-hidden="true" style={{ backgroundColor: label.color || defaultLabelColor }}/>{label.name}</span>)}</div>}</div></button>)}</div> : <div className="empty">Nothing scheduled for this day yet.</div>}</div></div></div>;
}

export function DeleteConfirmation({ event, onCancel, onConfirm }: { event: CalendarEvent; onCancel: () => void; onConfirm: () => void }) {
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
    <div className="modal delete-modal" role="alertdialog" aria-modal="true" aria-labelledby="delete-event-title">
      <div className="modal-head"><div><h2 id="delete-event-title">Remove event?</h2><p>“{event.title}” will be permanently removed.</p></div><button type="button" className="button icon !border-0" aria-label="Cancel removal" onClick={onCancel}><Icon name="close" size={17}/></button></div>
      <div className="modal-body"><p className="delete-copy">This action cannot be undone.</p><div className="modal-footer"><button type="button" className="button" onClick={onCancel}>Keep event</button><button type="button" className="button delete-confirm" onClick={onConfirm}><Icon name="trash" size={13}/> Remove event</button></div></div>
    </div>
  </div>;
}

export function ClearCalendarConfirmation({ eventCount, replacementCount, sourceCount, intent, onCancel, onConfirm }: { eventCount: number; replacementCount: number; sourceCount: number; intent: "calendar" | "import"; onCancel: () => void; onConfirm: (keepMonitoring: boolean) => void }) {
  const isImport = intent === "import";
  const [monitorChoice, setMonitorChoice] = useState<"keep" | "stop" | "">("");
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
    <div className="modal delete-modal" role="alertdialog" aria-modal="true" aria-labelledby="clear-calendar-title">
      <div className="modal-head"><div><h2 id="clear-calendar-title">{isImport ? "Clear and import?" : "Clear calendar?"}</h2><p>{eventCount ? `${eventCount} event${eventCount === 1 ? " will" : "s will"} be permanently removed.` : "Your calendar is already empty."}</p></div><button type="button" className="button icon !border-0" aria-label="Cancel clearing calendar" onClick={onCancel}><Icon name="close" size={17}/></button></div>
      <div className="modal-body"><p className="delete-copy">{isImport ? `The selected file has ${replacementCount} event${replacementCount === 1 ? "" : "s"} and will replace the current calendar.` : "This action cannot be undone."}</p>{sourceCount > 0 && <fieldset className="my-4"><legend>What should happen to your {sourceCount} monitored source{sourceCount === 1 ? "" : "s"}?</legend><label className="mt-2 flex gap-2"><input type="radio" name="clear-monitoring" checked={monitorChoice === "keep"} onChange={() => setMonitorChoice("keep")}/> Keep checking sources</label><label className="mt-2 flex gap-2"><input type="radio" name="clear-monitoring" checked={monitorChoice === "stop"} onChange={() => setMonitorChoice("stop")}/> Stop monitoring sources</label><p className="mt-2 text-sm">Pending reviews will be removed either way. If monitoring continues, future changes will still need your review.</p></fieldset>}<div className="modal-footer"><button type="button" className="button" onClick={onCancel}>Cancel</button><button type="button" className="button delete-confirm" disabled={sourceCount > 0 && !monitorChoice} onClick={() => onConfirm(monitorChoice === "keep")}><Icon name="trash" size={13}/>{isImport ? "Replace calendar" : "Clear calendar"}</button></div></div>
    </div>
  </div>;
}

function RepeatFields({ value, date, allDay, disabled, onChange }: { value?: string; date: string; allDay?: boolean; disabled?: boolean; onChange: (rule: string | undefined) => void }) {
  const parsed = parseRecurrence(value);
  const startDay = validCalendarDate(date) ? weekdays[new Date(`${date}T00:00:00Z`).getUTCDay()] : "MO";
  const selectValue = !parsed ? "" : parsed.freq === "WEEKLY" ? `FREQ=WEEKLY${parsed.interval === 2 ? ";INTERVAL=2" : ""};BYDAY=${parsed.byday || startDay}` : `FREQ=${parsed.freq}`;
  const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  return <><select aria-label="Repeats" disabled={disabled} value={selectValue} onChange={(e) => onChange(e.target.value ? setRecurrenceUntil(e.target.value, parsed?.until || "", Boolean(allDay)) : undefined)}><option value="">Does not repeat</option><option value="FREQ=DAILY">Every day</option><option value={`FREQ=WEEKLY;BYDAY=${startDay}`}>Every week on {names[weekdays.indexOf(startDay)]}</option><option value={`FREQ=WEEKLY;INTERVAL=2;BYDAY=${startDay}`}>Every other week on {names[weekdays.indexOf(startDay)]}</option>{weekdays.map((day, i) => day !== startDay ? <option key={day} value={`FREQ=WEEKLY;BYDAY=${day}`}>Every {names[i]}</option> : null)}<option value="FREQ=MONTHLY">Every month on this date</option><option value="FREQ=YEARLY">Every year on this date</option></select>{parsed && <label className="mt-2 block text-xs">Repeat until (optional)<input type="date" min={date || undefined} max="9999-12-31" disabled={disabled} value={parsed.until || ""} onChange={(e) => onChange(setRecurrenceUntil(value!, e.target.value, Boolean(allDay)))}/></label>}</>;
}

type CreateLabel = (name: string, onCreated?: (id: string) => void) => string | undefined;

function LabelPicker({ labels, selected, onChange, onCreate }: { labels: EventLabel[]; selected: string[]; onChange: (ids: string[]) => void; onCreate?: CreateLabel }) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const add = () => { if (!onCreate) return; const problem = onCreate(name, (id) => onChange([...selected, id])); setError(problem || ""); if (!problem) setName(""); };
  return <div className="label-picker"><div className="organize-checks">{labels.map((label) => <label key={label.id}><input type="checkbox" checked={selected.includes(label.id)} onChange={() => onChange(selected.includes(label.id) ? selected.filter((id) => id !== label.id) : [...selected, label.id])}/> {label.name}</label>)}{!labels.length && <span className="label-empty">No labels yet.</span>}</div>{onCreate && <details className="label-create"><summary>New label</summary><div className="label-create-row"><input aria-label="New label name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} placeholder="Label name"/><button type="button" className="button" onClick={add}>Add</button></div>{error && <p role="alert">{error}</p>}</details>}</div>;
}

function ColorPicker({ color, onChange, label = "Event color", primaryColors = primaryEventColors }: { color?: string; onChange: (color: EventColor) => void; label?: string; primaryColors?: readonly EventColor[] }) {
  const swatch = (item: EventColor) => <button type="button" key={item} title={item} aria-label={`${item} color`} aria-pressed={color === item} className={`swatch ${color === item ? "selected" : ""}`} style={{ background: item }} onClick={() => onChange(item)}/>;
  return <div className="color-picker" role="group" aria-label={label}><div className="swatches">{primaryColors.map(swatch)}</div><details className="more-colors"><summary>More colors{color && !primaryColors.includes(color as EventColor) ? ` · ${isEventColor(color) ? color : "custom"}` : ""}</summary><div className="color-picker-grid">{cssEventColors.filter((item) => !primaryColors.includes(item)).map(swatch)}</div></details></div>;
}

export function EventModal({ event, displayOffset, onClose, onSave, onDelete, onDetach, labels = [], onCreateLabel, onMonitoredLabels }: { event: CalendarEvent; displayOffset: number; onClose: () => void; onSave: (event: CalendarEvent) => void; onDelete: (id: string) => void; onDetach: (event: CalendarEvent) => void; labels?: EventLabel[]; onCreateLabel?: CreateLabel; onMonitoredLabels?: (id: string, labels: string[]) => void }) {
  const [draft, setDraft] = useState({ ...event, endDate: event.endDate || event.date });
  const pendingRangeEdit = useRef<"date" | "endDate" | "startTime" | "endTime" | null>(null);
  const update = <K extends keyof CalendarEvent>(key: K, value: CalendarEvent[K]) => setDraft((current) => {
    return { ...current, [key]: value, ...(key === "endTime" ? { endTimeInferred: false } : {}) };
  });
  const updateRange = (key: "date" | "endDate" | "startTime" | "endTime", value: string) => { pendingRangeEdit.current = key; update(key, value); };
  const finishRangeEdit = (key: "date" | "endDate" | "startTime" | "endTime") => { if (pendingRangeEdit.current !== key) return; pendingRangeEdit.current = null; setDraft((current) => adjustEventRange(current, key)); };
  const monitored = Boolean(event.monitorSourceId);
  const submit = (e: FormEvent) => { e.preventDefault(); if (monitored || !draft.title.trim()) return; const resolved = pendingRangeEdit.current ? adjustEventRange(draft, pendingRangeEdit.current) : draft; onSave({ ...resolved, title: resolved.title.trim() }); };
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <form className="modal" onSubmit={submit}>
      <div className="modal-head"><div><h2>{monitored ? "Monitored event" : event.title ? "Edit event" : "New event"}</h2><p>{monitored ? "Managed by a source. Review that source to change its data." : formatLongDate(draft.date)}</p></div><button type="button" className="button icon !border-0" onClick={onClose}><Icon name="close" size={17}/></button></div>
      <div className="modal-body">
        {displayOffset !== 0 && <div className="import-quality-notice">The calendar display is shifted {formatDisplayOffset(displayOffset)}. Edit the original event times here.</div>}
        {draft.status && <div className="import-quality-notice">Source status: <strong>{draft.status}</strong>. Check the source for the latest details.</div>}
        {draft.endTimeInferred && !draft.allDay && <div className="image-help">The source did not provide an end time; one hour was estimated.</div>}
        <fieldset disabled={monitored} className={monitored ? "opacity-60" : ""}>
        <div className="field"><label htmlFor="title">Event name</label><input id="title" autoFocus value={draft.title} onChange={(e) => update("title", e.target.value)} placeholder="What are you making time for?" required/></div>
        <label className="event-all-day mb-4 flex items-center gap-2 text-[12px]"><input type="checkbox" checked={Boolean(draft.allDay)} onChange={(e) => update("allDay", e.target.checked)}/> All-day event</label>
        <div className="field-row"><div className="field"><label htmlFor="date">Start date</label><input id="date" type="date" min={`${MIN_CALENDAR_YEAR}-01-01`} max={`${MAX_CALENDAR_YEAR}-12-31`} value={draft.date} onChange={(e) => updateRange("date", e.target.value)} onBlur={() => finishRangeEdit("date")}/></div><div className={`field ${draft.allDay ? "pointer-events-none opacity-45" : ""}`} aria-disabled={Boolean(draft.allDay)}><label htmlFor="start">Start time</label><input id="start" type="time" disabled={Boolean(draft.allDay)} value={draft.startTime} onChange={(e) => updateRange("startTime", e.target.value)} onBlur={() => finishRangeEdit("startTime")}/></div></div>
        <div className="field-row"><div className="field"><label htmlFor="endDate">End date</label><input id="endDate" type="date" min={`${MIN_CALENDAR_YEAR}-01-01`} max={`${MAX_CALENDAR_YEAR}-12-31`} value={draft.endDate} onChange={(e) => updateRange("endDate", e.target.value)} onBlur={() => finishRangeEdit("endDate")}/></div><div className={`field ${draft.allDay ? "pointer-events-none opacity-45" : ""}`} aria-disabled={Boolean(draft.allDay)}><label htmlFor="end">End time</label><input id="end" type="time" disabled={Boolean(draft.allDay)} value={draft.endTime} onChange={(e) => updateRange("endTime", e.target.value)} onBlur={() => finishRangeEdit("endTime")}/></div></div>
        <div className="field"><label>Repeats</label><RepeatFields value={draft.recurrenceRule} date={draft.date} allDay={draft.allDay} onChange={(value) => update("recurrenceRule", value)}/></div>
        <div className="field"><label>Color</label><ColorPicker color={draft.color} onChange={(color) => update("color", color)}/></div>
        <div className="field-row"><div className="field"><label htmlFor="locationType">Location type</label><select id="locationType" value={draft.locationType || ""} onChange={(e) => update("locationType", (e.target.value || undefined) as CalendarEvent["locationType"])}><option value="">Unspecified</option><option value="physical">Physical</option><option value="online">Online</option></select></div><div className="field"><label htmlFor="location">Location</label><input id="location" value={draft.location} onChange={(e) => update("location", e.target.value)} placeholder="Room, address, or meeting name"/></div></div>
        <div className="field"><label htmlFor="locationUrl">Location link</label><input id="locationUrl" type="url" value={draft.locationUrl || ""} onChange={(e) => update("locationUrl", e.target.value || undefined)} placeholder="https://… (optional)"/></div>
        <div className="field"><label htmlFor="notes">Notes</label><textarea id="notes" value={draft.notes} onChange={(e) => update("notes", e.target.value)} placeholder="Anything else to remember?"/></div>
        </fieldset>
        <div className="field"><label>Labels</label><LabelPicker labels={labels} selected={draft.labelIds || []} onCreate={onCreateLabel} onChange={(ids) => { update("labelIds", ids); if (monitored) onMonitoredLabels?.(event.id, ids); }}/>{monitored && <p className="label-empty">Labels are saved independently of the monitored source.</p>}</div>
        <div className="modal-footer">{monitored ? <button type="button" className="button" onClick={() => onDetach(event)}>Detach and edit</button> : event.title ? <button type="button" className="danger" onClick={() => onDelete(event.id)}><Icon name="trash" size={13}/> Remove event</button> : <span/>}<div className="footer-actions"><button type="button" className="button" onClick={onClose}>{monitored ? "Close" : "Cancel"}</button>{!monitored && <button type="submit" className="button primary">Save event</button>}</div></div>
      </div>
    </form>
  </div>;
}

function AlternativeChooser({ candidates, selectedId, onChoose }: { candidates: ExtractedEvent[]; selectedId: string; onChoose: (candidate: ExtractedEvent) => void }) {
  return <div className="candidate-interpretations"><div className="candidate-interpretations-label">Possible complete-event interpretations</div><div className="flex flex-wrap gap-2">{candidates.map((candidate, index) => { const selected = candidate.id === selectedId; return <button type="button" aria-pressed={selected} className={`candidate-interpretation ${selected ? "is-selected" : ""}`} key={candidate.id} onClick={() => onChoose(candidate)}><span className="font-bold">Option {index + 1}</span><span className="ml-1">{candidate.date}{candidate.endDate !== candidate.date ? ` → ${candidate.endDate}` : ""} · {displayTime(candidate.startTime)}–{displayTime(candidate.endTime)}{candidate.location ? ` · ${candidate.location}` : ""}{selected ? " · selected" : ""}</span></button>; })}</div></div>;
}

type AlternativeField = "title" | "date" | "endDate" | "startTime" | "endTime" | "allDay" | "location" | "locationUrl" | "recurrenceRule" | "notes";
const alternativeFieldLabel: Record<AlternativeField, string> = { title: "Event name", date: "Start date", endDate: "End date", startTime: "Start time", endTime: "End time", allDay: "Event type", location: "Location", locationUrl: "Location link", recurrenceRule: "Repeats", notes: "Notes" };
const confidenceButtonClass: Record<ExtractedFieldAlternative["confidence"], string> = { high: "confidence-choice high", medium: "confidence-choice medium", low: "confidence-choice low" };
const formatAlternativeValue = (field: AlternativeField, value: string) => {
  if (field.includes("Time")) return displayTime(value);
  if (field === "allDay") return value === "true" ? "All-day" : "Timed";
  if (field === "notes" && !value) return "Clear notes";
  if (field === "notes" && value.length > 110) return `${value.slice(0, 107).trim()}…`;
  return value || "None";
};
function FieldAlternativeChooser({ field, currentValue, currentConfidence, alternatives, defaultValue, onChoose }: { field: AlternativeField; currentValue: string; currentConfidence: ExtractedFieldAlternative["confidence"]; alternatives: ExtractedFieldAlternative[]; defaultValue?: string; onChoose: (value: string) => void }) {
  if (!alternatives.length && !(field === "notes" && (currentValue || defaultValue))) return null;
  const savedDefault = defaultValue ?? currentValue;
  const choices = [{ value: savedDefault, confidence: currentConfidence, isDefault: true }, ...alternatives.map((alternative) => ({ ...alternative, isDefault: false }))].filter((choice, index, all) => all.findIndex((other) => other.value === choice.value) === index);
  if (!choices.some((choice) => choice.value === currentValue)) choices.push({ value: currentValue, confidence: currentConfidence, isDefault: false });
  if (field === "notes" && !choices.some((choice) => !choice.value)) choices.push({ value: "", confidence: "low", isDefault: false });
  return <div className="alternative-chooser"><div className="alternative-label">Possible {alternativeFieldLabel[field]} values</div><div className="alternative-options">{choices.map((choice, index) => { const selected = choice.value === currentValue; const clearNotes = field === "notes" && !choice.value; const meta = [choice.isDefault ? "default" : clearNotes ? "" : choice.confidence, "source" in choice && choice.source === "detail" ? "detail" : "", selected ? "selected" : ""].filter(Boolean).join(" · "); return <button type="button" aria-pressed={selected} className={`alternative-choice rounded border text-left transition ${confidenceButtonClass[choice.confidence]} ${selected ? "is-selected" : "hover:brightness-95"}`} key={`${choice.value}-${index}`} onClick={() => onChoose(choice.value)}>{formatAlternativeValue(field, choice.value)}{meta && <span className="alternative-meta">{meta}</span>}</button>; })}</div></div>;
}

export function MonitorModal({ sources, reviews, onClose, onReview, onCheck, onStop }: { sources: MonitoredSource[]; reviews: PendingMonitorReview[]; onClose: () => void; onReview: (review: PendingMonitorReview) => void; onCheck: () => void; onStop: (id: string) => void }) {
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><div className="modal source-modal"><div className="modal-head"><div><h2>Monitored sources</h2><p>Sources are checked only while this app is open. Calendar changes always require your review.</p></div><button type="button" className="button icon !border-0" onClick={onClose}><Icon name="close" size={17}/></button></div><div className="modal-body"><div className="mb-4 flex justify-end"><button type="button" className="button" onClick={onCheck}><Icon name="refresh" size={13}/> Check now</button></div>{reviews.length > 0 && <section className="mb-5"><div className="mb-2 text-[11px] font-bold uppercase tracking-[.1em] text-[#486a57]">Changes to review</div><div className="space-y-2">{reviews.map((review) => { const source = sourceById.get(review.sourceId); if (!source) return null; return <div key={review.id} className="rounded-md border border-[#cfe1d3] bg-[#f6fbf7] px-3 py-3"><div className="flex items-start justify-between gap-3"><div><div className="text-[12px] font-bold text-[#315c48]">{source.url}</div><div className="mt-1 text-[11px] text-[#64756b]">{review.newCount} new · {review.changedCount} changed · {review.removedCount} no longer listed{review.conflictCount ? ` · ${review.conflictCount} choice conflict${review.conflictCount === 1 ? "" : "s"}` : ""}</div><div className="mt-1 text-[11px]">Scanned {new Date(review.createdAt).toLocaleString()}</div></div><button type="button" className="button primary !px-3 !py-1.5 !text-[11px]" onClick={() => onReview(review)}>Review</button></div></div>; })}</div></section>}{sources.length ? <section><div className="mb-2 text-[11px] font-bold uppercase tracking-[.1em] text-[#66766d]">Active sources</div><div className="space-y-2">{sources.map((source) => <div key={source.id} className="rounded-md border border-[#dfe7e0] px-3 py-2"><div className="truncate text-[12px] font-semibold text-[#42584b]">{source.url}</div><div className="mt-1 text-[10px] text-[#7b8a81]">{displayCadence(source.cadence)} · {source.retryAt ? `Retrying after ${new Date(source.retryAt).toLocaleString()}` : source.lastCheckedAt ? `Last checked ${new Date(source.lastCheckedAt).toLocaleString()}` : "Waiting for first check"}</div><button type="button" className="button mt-2" onClick={() => onStop(source.id)}>Stop monitoring</button></div>)}</div></section> : <div className="empty">No monitored sources yet. Enable checking while importing a public page.</div>}</div></div></div>;
}

function TaglineSettings() {
  const { enabled, setEnabled } = useContext(TaglineSettingsContext);
  return <section className="details-section"><h3>Calendar messages</h3><p>Choose whether the message above your calendar changes as you use it.</p><div className="theme-options"><button type="button" aria-pressed={!enabled} className={`theme-choice ${!enabled ? "selected" : ""}`} onClick={() => { if (enabled) setEnabled(false); }}>Keep current</button><button type="button" aria-pressed={enabled} className={`theme-choice ${enabled ? "selected" : ""}`} onClick={() => { if (!enabled) setEnabled(true); }}>Changing</button></div></section>;
}

function DetailsModal({ palette, theme, displayOffset, onDisplayOffsetChange, onPaletteChange, onThemeChange, onClose }: { displayOffset: number; onDisplayOffsetChange: (value: number) => void; palette: Palette; theme: Theme; onPaletteChange: (palette: Palette) => void; onThemeChange: (theme: Theme) => void; onClose: () => void }) {
  const palettes: { id: Palette; label: string; color: string }[] = [
    { id: "forest", label: "Forest", color: "#16654e" }, { id: "ocean", label: "Ocean", color: "#196b82" }, { id: "plum", label: "Plum", color: "#6c4d82" }, { id: "sunset", label: "Sunset", color: "#a04f42" }, { id: "rose", label: "Rose", color: "#d64d70" }, { id: "indigo", label: "Indigo", color: "#4e5ca8" },
  ];
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="modal details-modal" role="dialog" aria-modal="true" aria-labelledby="details-title"><div className="modal-head"><div><h2 id="details-title">More</h2><p>Personalize your calendar’s appearance.</p></div><button type="button" className="button icon !border-0" aria-label="Close more settings" onClick={onClose}><Icon name="close" size={17}/></button></div><div className="modal-body"><section className="details-section"><h3>Accent color</h3><p>Choose the main color used for actions, highlights, and the current day.</p><div className="palette-options">{palettes.map((option) => <button type="button" key={option.id} aria-pressed={palette === option.id} className={`palette-choice ${palette === option.id ? "selected" : ""}`} onClick={() => onPaletteChange(option.id)}><span className="palette-dot" style={{ background: option.color }}/>{option.label}</button>)}</div></section><section className="details-section"><h3>Appearance</h3><p>Dark mode adjusts the workspace while keeping your chosen accent color.</p><div className="theme-options"><button type="button" aria-pressed={theme === "light"} className={`theme-choice ${theme === "light" ? "selected" : ""}`} onClick={() => onThemeChange("light")}>Light</button><button type="button" aria-pressed={theme === "dark"} className={`theme-choice ${theme === "dark" ? "selected" : ""}`} onClick={() => onThemeChange("dark")}>Dark</button></div></section><section className="details-section"><h3>Temporary time shift</h3><p>Shift the calendar display in 15-minute steps. Saved events and exports keep their original times.</p><label htmlFor="display-offset" className="time-shift-label">{formatDisplayOffset(displayOffset)}</label><input id="display-offset" type="range" min="-1680" max="1680" step="15" value={displayOffset} onChange={(event) => onDisplayOffsetChange(Number(event.target.value))}/><button type="button" className="button" disabled={displayOffset === 0} onClick={() => onDisplayOffsetChange(0)}>Reset shift</button></section><TaglineSettings/></div></section></div>;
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

export function SourceModal({ kind, url, text, textReview, truncated, warning, removedCount, events, loading, error, reviewing, reviewTime, previouslyIncludedKeys = [], previouslyExcludedKeys = [], labels = [], onCreateLabel, previousAppearance = {}, onKindChange, onUrlChange, onTextChange, onTextReviewChange, onExtract, onClose, onImport, onEventsChange }: { kind: SourceKind; url: string; text: string; textReview: TextReview | null; truncated: boolean; warning: string; removedCount: number; events: ExtractedEvent[]; loading: boolean; error: string; reviewing?: boolean; reviewTime?: string; previouslyIncludedKeys?: string[]; previouslyExcludedKeys?: string[]; labels?: EventLabel[]; onCreateLabel?: CreateLabel; previousAppearance?: Record<string, CalendarEvent>; onKindChange: (kind: SourceKind) => void; onUrlChange: (value: string) => void; onTextChange: (value: string) => void; onTextReviewChange: (review: TextReview | null) => void; onExtract: (input: { url?: string; text?: string }, source?: SourceKind) => void; onClose: () => void; onImport: (events: ExtractedEvent[], selection: ImportSelection) => void; onEventsChange: (events: ExtractedEvent[]) => void }) {
  const recheckInHour = useContext(RecheckContext);
  const [includedLowIds, setIncludedLowIds] = useState<string[]>([]);
  const [skippedIds, setSkippedIds] = useState<string[]>([]);
  const [monitorEnabled, setMonitorEnabled] = useState(false);
  const [monitorCadence, setMonitorCadence] = useState<MonitorCadence>("weekly");
  const [bulkColor, setBulkColor] = useState<EventColor | "">("");
  const [bulkLabels, setBulkLabels] = useState<string[]>([]);
  const [customizeEvents, setCustomizeEvents] = useState(false);
  const [eventAppearance, setEventAppearance] = useState<Record<string, EventAppearance>>({});
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrError, setOcrError] = useState("");
  const [imageName, setImageName] = useState("");
  const [imageReviewReady, setImageReviewReady] = useState(false);
  const [scannedImageText, setScannedImageText] = useState("");
  const [selectedInterpretations, setSelectedInterpretations] = useState<Record<string, string>>({});
  const [detailErrors, setDetailErrors] = useState<Record<string, { message: string; limited: boolean }>>({});
  const [detailBusy, setDetailBusy] = useState<string | null>(null);
  const [detailActive, setDetailActive] = useState<string[]>([]);
  const detailCache = useRef<Record<string, { original: ExtractedEvent; enriched: ExtractedEvent }>>({});
  const editedDetailFields = useRef<Record<string, Set<string>>>({});
  const currentEvents = useRef(events);
  const candidateCards = useRef<Record<string, HTMLDivElement | null>>({});
  const workGeneration = useRef(0);
  useEffect(() => { workGeneration.current++; return () => { workGeneration.current++; }; }, [kind]);
  currentEvents.current = events;
  const imageInput = useRef<HTMLInputElement>(null);
  const imageTextEditor = useRef<HTMLDivElement>(null);
  const sourceLocked = Boolean(reviewing || monitorEnabled);
  const update = <K extends keyof ExtractedEvent>(index: number, key: K, value: ExtractedEvent[K]) => { if (sourceLocked) return; const id = events[index]?.id; if (id) (editedDetailFields.current[id] ??= new Set()).add(String(key)); onEventsChange(events.map((event, eventIndex) => eventIndex === index ? { ...event, [key]: value, ...(["date", "endDate", "startTime", "endTime", "allDay"].includes(String(key)) ? { timeZoneChoice: undefined } : {}), ...(key === "endTime" ? { endTimeInferred: false } : {}) } : event)); };
  const [hasScanned, setHasScanned] = useState(false);
  const [acknowledgedStatuses, setAcknowledgedStatuses] = useState<Record<string, string>>({});
  const [blockerDialogOpen, setBlockerDialogOpen] = useState(false);
  const [siteNotice, setSiteNotice] = useState<SiteNotice | null>(null);
  useEffect(() => { setHasScanned(false); setIncludedLowIds([]); setSkippedIds([]); setSelectedInterpretations({}); setMonitorEnabled(false); setOcrBusy(false); setOcrError(""); setImageName(""); setImageReviewReady(false); setScannedImageText(""); setBulkColor(""); setBulkLabels([]); setCustomizeEvents(false); setEventAppearance({}); setSiteNotice(null); }, [kind]);
  useEffect(() => {
    if (!reviewing) return;
    setIncludedLowIds(events.filter((event) => event.confidence === "low" && event.monitorPreviousKey && previouslyIncludedKeys.includes(event.monitorPreviousKey)).map((event) => event.id));
    setSkippedIds(events.filter((event) => event.monitorPreviousKey && previouslyExcludedKeys.includes(event.monitorPreviousKey)).map((event) => event.id));
  }, [reviewing]);
  const changeInput = (value: string) => {
    setHasScanned(false); setSiteNotice(null); setIncludedLowIds([]); setSkippedIds([]); setImageReviewReady(false); setScannedImageText(""); onEventsChange([]); onTextReviewChange(null);
    if (kind === "link") onUrlChange(value); else onTextChange(value);
  };
  const scanLink = () => {
    setHasScanned(true);
    const normalized = normalizeImportUrl(url);
    const notice = normalized ? siteNoticeFor(normalized, window.location.origin) : null;
    setSiteNotice(notice);
    if (normalized) onUrlChange(normalized);
    if (notice && !notice.scan) { onEventsChange([]); return; }
    onExtract({ url: normalized || url }, "link");
  };
  const readImage = async (file?: File) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) { setOcrError("Choose a PNG, JPEG, WebP, or other image file."); return; }
    if (file.size > 10 * 1024 * 1024) { setOcrError("Choose an image smaller than 10 MB."); return; }
    const generation = ++workGeneration.current;
    setOcrBusy(true); setOcrError(""); setImageName(file.name);
    try {
      const { createWorker, PSM } = await import("tesseract.js");
      const worker = await createWorker("eng");
      try {
        // Calendar screenshots are usually a collection of cards around photos,
        // not one continuous document. Sparse-text mode asks Tesseract to find
        // separate text islands instead of forcing a single-column reading order.
        await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, preserve_interword_spaces: "1" });
        const sparse = await worker.recognize(file, {}, { text: true, blocks: true });
        const wordsFrom = (blocks: typeof sparse.data.blocks): OcrWord[] => (blocks || []).flatMap((block) => block.paragraphs.flatMap((paragraph) => paragraph.lines.flatMap((line) => line.words.map((word) => ({ text: word.text, bbox: word.bbox })))));
        const sparseTable = reconstructOcrTable(wordsFrom(sparse.data.blocks));
        let recognized = (sparseTable?.text || sparse.data.text).trim();
        const sparseQuality = ocrTranscriptQuality(recognized);
        if (sparseQuality.weak && !sparseTable) {
          // AUTO is useful for presentation-like or document-like layouts. We
          // never merge transcripts: one cleaner reading order is preferable.
          await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO, preserve_interword_spaces: "1" });
          const automatic = await worker.recognize(file, {}, { text: true, blocks: true });
          const automaticTable = reconstructOcrTable(wordsFrom(automatic.data.blocks));
          const automaticText = (automaticTable?.text || automatic.data.text).trim();
          const automaticQuality = ocrTranscriptQuality(automaticText);
          if (automaticQuality.weak && !automaticTable) throw new Error("This image layout could not be read reliably. Try a tighter screenshot, a clearer crop, or the Text import option.");
          recognized = automaticText;
        }
        if (!recognized) throw new Error("No readable text was found. Try a sharper screenshot or a clearer, front-facing photo.");
        if (generation !== workGeneration.current) return;
        changeInput(recognized);
        setScannedImageText(recognized);
        // Reuse the normal image parser immediately. Its candidates stay hidden
        // while the person reviews the highlighted OCR document below.
        onExtract({ text: recognized }, "image");
      } finally { await worker.terminate(); }
    } catch (reason) { if (generation === workGeneration.current) setOcrError(reason instanceof Error ? reason.message : "Could not read text from that image."); }
    finally { if (generation === workGeneration.current) { setOcrBusy(false); if (imageInput.current) imageInput.current.value = ""; } }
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
    if (revised && revised !== scannedImageText) {
      changeInput(revised);
      setScannedImageText(revised);
      onExtract({ text: revised }, "image");
    }
    setHasScanned(true);
    setImageReviewReady(true);
  };
  const chooseFieldAlternative = (index: number, field: AlternativeField, value: string) => onEventsChange(events.map((event, eventIndex) => {
    if (eventIndex !== index) return event;
    (editedDetailFields.current[event.id] ??= new Set()).add(field);
    // Alternatives are evidence, not a queue: choosing one must not reorder it,
    // relabel its confidence, or erase the original default.
    const fieldDefaults = { ...event.fieldDefaults, [field]: event.fieldDefaults?.[field] ?? (field === "allDay" ? String(Boolean(event.allDay)) : String(event[field] || "")) };
    return field === "allDay" ? { ...event, allDay: value === "true", fieldDefaults, timeZoneChoice: undefined } : { ...event, [field]: value, fieldDefaults, ...(["date", "endDate", "startTime", "endTime"].includes(field) ? { timeZoneChoice: undefined } : {}), ...(field === "endTime" ? { endTimeInferred: false } : {}) };
  }));
  const chooseTimeZone = (index: number, choice: "local" | "source") => onEventsChange(events.map((event, eventIndex) => {
    if (eventIndex !== index || !event.timeZoneOptions) return event;
    const edited = editedDetailFields.current[event.id] ??= new Set();
    ["date", "endDate", "startTime", "endTime"].forEach((field) => edited.add(field));
    return { ...event, ...event.timeZoneOptions[choice], timeZoneChoice: choice };
  }));
  const toggleDetail = async (event: ExtractedEvent) => {
    if (!event.eventPageUrl || detailBusy) return;
    const cached = detailCache.current[event.id];
    if (detailActive.includes(event.id) && cached) {
      const original = toggleDetailPreservingEdits(event, cached.enriched, cached.original);
      detailCache.current[event.id] = { original, enriched: event };
      onEventsChange(currentEvents.current.map((item) => item.id === event.id ? original : item));
      setDetailActive((ids) => ids.filter((id) => id !== event.id));
      return;
    }
    if (cached) {
      const enriched = toggleDetailPreservingEdits(event, cached.original, cached.enriched);
      detailCache.current[event.id] = { original: event, enriched };
      onEventsChange(currentEvents.current.map((item) => item.id === event.id ? enriched : item));
      setDetailActive((ids) => [...ids, event.id]);
      return;
    }
    const generation = workGeneration.current;
    setDetailBusy(event.id);
    setDetailErrors((errors) => { const next = { ...errors }; delete next[event.id]; return next; });
    try {
      const response = await fetch("/api/extract", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: event.eventPageUrl, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) });
      const result = await readScanResponse(response);
      if (generation !== workGeneration.current) return;
      if (!response.ok) { setDetailErrors((errors) => ({ ...errors, [event.id]: { message: result.error || "Could not scan this event page.", limited: response.status === 429 } })); return; }
      if (result.truncated) { setDetailErrors((errors) => ({ ...errors, [event.id]: { message: "The event page contains too many candidates to find a reliable match. Your original event is unchanged.", limited: false } })); return; }
      const match = matchDetailEvent(event, Array.isArray(result.events) ? result.events : []);
      if (!match) { setDetailErrors((errors) => ({ ...errors, [event.id]: { message: "No unique matching event was found on this page. Your original event is unchanged.", limited: false } })); return; }
      const original = currentEvents.current.find((item) => item.id === event.id);
      if (!original || original.eventPageUrl !== event.eventPageUrl) return;
      const enriched = { ...withDetailOptions(original, match, editedDetailFields.current[event.id]), listingSnapshot: original.listingSnapshot || original };
      detailCache.current[event.id] = { original, enriched };
      onEventsChange(currentEvents.current.map((item) => item.id === event.id ? enriched : item));
      setDetailActive((ids) => [...ids, event.id]);
    } catch { if (generation === workGeneration.current) setDetailErrors((errors) => ({ ...errors, [event.id]: { message: "Could not scan this event page. Check your connection and try again.", limited: false } })); }
    finally { if (generation === workGeneration.current) setDetailBusy(null); }
  };
  const alternativeGroups = useMemo(() => events.reduce((groups, event) => { if (event.candidateGroupId) groups.set(event.candidateGroupId, [...(groups.get(event.candidateGroupId) || []), event]); return groups; }, new Map<string, ExtractedEvent[]>()), [events]);
  const selectedAlternativeIds = useMemo(() => new Map(Array.from(alternativeGroups.entries()).map(([groupId, candidates]) => [groupId, candidates.some((candidate) => candidate.id === selectedInterpretations[groupId]) ? selectedInterpretations[groupId] : candidates[0].id])), [alternativeGroups, selectedInterpretations]);
  const groupHasMainCandidate = useMemo(() => new Map(Array.from(alternativeGroups.entries()).map(([groupId, candidates]) => [groupId, candidates.some((candidate) => candidate.confidence !== "low")])), [alternativeGroups]);
  const selectedEvents = events.filter((event) => !event.candidateGroupId || selectedAlternativeIds.get(event.candidateGroupId) === event.id);
  // Count an interpretation group once, using its strongest available result.
  const qualityCandidates = events.filter((event) => !event.candidateGroupId || alternativeGroups.get(event.candidateGroupId)?.reduce((best, candidate) => ({ high: 2, medium: 1, low: 0 }[candidate.confidence] > { high: 2, medium: 1, low: 0 }[best.confidence] ? candidate : best)).id === event.id);
  const showPoorResult = hasScanned && !loading && !ocrBusy && !error && !ocrError && !(siteNotice && !siteNotice.scan) && (kind !== "image" || imageReviewReady) && isPoorImportResult(qualityCandidates);
  const eventStaysInMainReview = (event: ExtractedEvent) => event.confidence !== "low" || includedLowIds.includes(event.id) || Boolean(event.candidateGroupId && (groupHasMainCandidate.get(event.candidateGroupId) || alternativeGroups.get(event.candidateGroupId)?.some((candidate) => includedLowIds.includes(candidate.id))));
  const mainEvents = selectedEvents.filter((event) => !skippedIds.includes(event.id) && eventStaysInMainReview(event));
  const lowEvents = selectedEvents.filter((event) => !skippedIds.includes(event.id) && !eventStaysInMainReview(event));
  const visibleMainEvents = kind === "image" && !imageReviewReady ? [] : mainEvents;
  const visibleLowEvents = kind === "image" && !imageReviewReady ? [] : lowEvents;
  const appearanceKey = (event: ExtractedEvent) => event.candidateGroupId || event.id;
  const appearanceFor = (event: ExtractedEvent): EventAppearance => {
    const existing = event.monitorPreviousKey ? previousAppearance[event.monitorPreviousKey] : undefined;
    const custom = customizeEvents ? eventAppearance[appearanceKey(event)] : undefined;
    const combinedLabels = Array.from(new Set([...(existing?.labelIds || event.labelIds || []), ...bulkLabels]));
    return { color: custom?.color || bulkColor || undefined, labelIds: custom?.labelIds ?? (bulkLabels.length ? combinedLabels : undefined) };
  };
  const blockingEvents = visibleMainEvents.flatMap((event) => { const problem = candidateImportProblem(event, acknowledgedStatuses[event.id]); return problem ? [{ event, problem }] : []; });
  const monitorIncomplete = monitorEnabled && (truncated || Boolean(warning));
  const importBlocked = loading || Boolean(siteNotice && !siteNotice.scan) || monitorIncomplete || (!reviewing && !visibleMainEvents.length) || blockingEvents.length > 0;
  const estimateCandidateEnd = (index: number) => onEventsChange(events.map((event, eventIndex) => {
    if (eventIndex !== index || sourceLocked || !validCalendarDate(event.date) || !validClock(event.startTime)) return event;
    const edited = editedDetailFields.current[event.id] ??= new Set(); edited.add("endDate"); edited.add("endTime");
    return { ...event, ...estimatedEnd(event.date, event.startTime), endTimeInferred: true, timeZoneChoice: undefined };
  }));
  const chooseAlternative = (groupId: string, chosen: ExtractedEvent) => setSelectedInterpretations((current) => ({ ...current, [groupId]: chosen.id }));
  const skipCandidate = (event: ExtractedEvent) => {
    const related = event.candidateGroupId ? alternativeGroups.get(event.candidateGroupId) || [event] : [event];
    setSkippedIds((ids) => Array.from(new Set([...ids, ...related.map((candidate) => candidate.id)])));
  };
  const splitMergedCandidate = (event: ExtractedEvent) => {
    const originals = event.mergedFrom?.map((candidate) => ({ ...candidate, mergedFrom: undefined })) || [];
    if (originals.length < 2) return;
    onEventsChange(events.flatMap((candidate) => candidate.id === event.id ? originals : [candidate]));
  };
  return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="modal source-modal import-modal">
      <div className="modal-head"><div><h2>Import events</h2><p>{reviewing && reviewTime ? `Source scanned ${new Date(reviewTime).toLocaleString()}` : kind === "link" ? "We only inspect public page content—no login or browser automation." : "Paste a schedule, calendar listing, or event details for review."}</p></div><button type="button" className="button icon !border-0" onClick={onClose}><Icon name="close" size={17}/></button></div>
      <div className="modal-body">
        {warning && <div className="import-quality-notice" role="status">{warning}</div>}
        {siteNotice && <div className="import-quality-notice" role="status">{siteNotice.message}</div>}
        {reviewing && removedCount > 0 && <div className="import-quality-notice">{removedCount} previously included event{removedCount === 1 ? " is" : "s are"} no longer listed. Applying updates keeps them on your calendar but stops monitoring them.</div>}
        {truncated && <div className="import-quality-notice" role="status">This scan found more than 100 candidates; only the first 100 are shown. Try a smaller source or divide the text into sections.</div>}
        {monitorEnabled && (truncated || warning) && <div className="import-quality-notice">Turn off monitoring to import this incomplete result. A complete scan is required to monitor a source safely.</div>}
        {sourceLocked && <div className="import-quality-notice">Monitored events use source values. Choose available alternatives to adjust them; manual editing is disabled.</div>}
        {showPoorResult && <div className="import-quality-notice" role="status">Try another method, or editing the text. Please contact me with any source that is giving you trouble.</div>}
        <div className="mb-4"><span className="mb-2 block text-[11px] font-bold uppercase tracking-[.1em] text-[#66766d]">Import from:</span><div className="source-kind-tabs"><button type="button" className={`source-kind-tab ${kind === "link" ? "selected" : ""}`} aria-pressed={kind === "link"} onClick={() => onKindChange("link")}>Link</button><button type="button" className={`source-kind-tab ${kind === "text" ? "selected" : ""}`} aria-pressed={kind === "text"} onClick={() => onKindChange("text")}>Text</button><button type="button" className={`source-kind-tab ${kind === "image" ? "selected" : ""}`} aria-pressed={kind === "image"} onClick={() => { onKindChange("image"); onTextChange(""); }}>Image</button></div></div>
        {kind === "link" ? <><div className="field"><label htmlFor="source-url">Public page URL</label><div className="flex gap-2"><input id="source-url" type="url" value={url} onChange={(e) => changeInput(e.target.value)} placeholder="https://example.com/events"/><button className="button primary shrink-0" type="button" disabled={loading || !url.trim()} onClick={scanLink}>{loading ? "Scanning…" : "Scan page"}</button></div></div>{!reviewing && <div className="source-monitor-option mb-4 flex items-center justify-between px-3 py-2"><label className="flex items-center gap-2 text-[12px] font-semibold"><input type="checkbox" checked={monitorEnabled} onChange={(e) => setMonitorEnabled(e.target.checked)}/> Check this source for updates</label>{monitorEnabled && <select className="!w-auto !py-1 text-[11px]" value={monitorCadence} onChange={(e) => setMonitorCadence(e.target.value as MonitorCadence)}><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option></select>}</div>}</> : kind === "text" ? <div className="field"><label htmlFor="source-text">Schedule or event text</label><textarea id="source-text" className="source-textarea" value={text} onChange={(e) => changeInput(e.target.value)} placeholder={"Sunday, October 18, 2026\nMen's Tennis ITA Regionals\nMalibu, CA\n\nWednesday, October 21, 2026\nWomen's Soccer vs UC Santa Barbara · 6 PM"}/><div className="mt-2 flex justify-end"><button className="button primary" type="button" disabled={loading || !text.trim()} onClick={() => { setHasScanned(true); onExtract({ text }, "text"); }}>{loading ? "Analyzing…" : "Analyze text"}</button></div></div> : <div className="field"><label htmlFor="source-image">Screenshot or clear photo</label><input ref={imageInput} id="source-image" type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="image-input" disabled={ocrBusy || loading} onChange={(e) => void readImage(e.target.files?.[0])}/><div className="image-paste-zone">Or press Ctrl+V anywhere in this Image import view to paste a screenshot.</div><p className="image-help">Text recognition runs in your browser. Recognized text is sent to the server for processing and can be edited before importing.</p>{ocrBusy && <div className="image-progress">Reading image locally… this may take a moment the first time.</div>}{ocrError && <div className="image-error">{ocrError}</div>}{imageName && !ocrBusy && <p className="image-file">Read from {imageName}</p>}{text && !ocrBusy && <><ImageTextReview text={text} review={textReview} editorRef={imageTextEditor} onChange={updateImageReviewText}/><div className="mt-2 flex items-center justify-between gap-3"><span className="text-[11px] text-[var(--muted)]">{loading ? "Finding event signals…" : textReview ? "Review the marked text, then continue." : "Preparing text review…"}</span><button className="button primary" type="button" disabled={loading || !text.trim()} onClick={showImageCandidates}>{loading ? "Scanning…" : "Find candidates"}</button></div></>}</div>}
        {error && <div className="mb-4 rounded-md border border-[#efd0c9] bg-[#fff6f3] px-3 py-2 text-[12px] text-[#9c554c]">{error}{reviewing && recheckInHour && /too many import attempts/i.test(error) && <button type="button" className="button ml-2" onClick={recheckInHour}>Recheck source in an hour</button>}</div>}
        {loading && <div className="rounded-md bg-[#f3f8f4] px-3 py-3 text-[12px] text-[#63766b]">{kind === "link" ? "Running structured-data and HTML passes…" : "Analyzing dates, times, and schedule patterns…"}</div>}
        {hasScanned && !loading && !error && !(siteNotice && !siteNotice.scan) && !events.length && <div className="rounded-md border border-dashed border-[#ccd8cf] px-3 py-4 text-[12px] leading-relaxed text-[#718078]">{kind === "link" ? "No event candidates yet. Try a public page that contains an event, schedule, or calendar feed. Pages requiring login or JavaScript-only rendering may not be accessible." : "No event candidates yet. Include dates with event names, and times or locations where available."}</div>}
        {visibleMainEvents.length > 0 && <>
          <details className="import-appearance"><summary><strong>Organize imported events</strong><span className="import-appearance-hint">Labels and colors</span></summary><div className="import-appearance-heading"><label><input type="checkbox" checked={customizeEvents} onChange={(e) => setCustomizeEvents(e.target.checked)}/> Customize per event</label></div><div className="import-appearance-row"><div><span className="appearance-label">Color for all</span><ColorPicker label="Color for all imported events" color={bulkColor} onChange={setBulkColor}/>{bulkColor && <button type="button" className="color-reset" onClick={() => setBulkColor("")}>Keep current colors</button>}</div><div><span className="appearance-label">Add labels to all</span><LabelPicker labels={labels} selected={bulkLabels} onChange={setBulkLabels} onCreate={onCreateLabel}/></div></div>{reviewing && <p>Existing labels are kept; selected labels are added. Colors stay unchanged unless selected.</p>}</details>
          <div className="mb-3 flex items-center justify-between"><span className="text-[12px] font-bold text-[#314d3e]">Review candidates</span><span className="text-[11px] text-[#8b9790]">Edit or skip before importing</span></div>
          <div className="max-h-[58vh] space-y-3 overflow-y-auto pr-1">
            {visibleMainEvents.map((event) => { const index = events.findIndex((candidate) => candidate.id === event.id); const interpretations = event.candidateGroupId ? alternativeGroups.get(event.candidateGroupId) || [] : []; return <div className={`candidate-card rounded-lg border p-3 ${sourceLocked ? "monitor-locked" : ""}`} key={event.id} ref={(element) => { candidateCards.current[event.id] = element; }} tabIndex={-1}>
              <div className="mb-3 flex items-center justify-between"><div className="flex items-center gap-2"><span className={`rounded px-2 py-1 text-[9px] font-bold uppercase tracking-[.08em] ${event.confidence === "high" ? "bg-[#e4f2e8] text-[#397355]" : "bg-[#fbf1d8] text-[#8a6b20]"}`}>{event.confidence} confidence</span>{interpretations.length > 1 && <span className="rounded bg-[#f1e6c5] px-2 py-1 text-[9px] font-bold uppercase tracking-[.08em] text-[#806b32]">{interpretations.length} interpretations</span>}{event.mergedFrom && <span className="rounded bg-[#e8eef7] px-2 py-1 text-[9px] font-bold uppercase tracking-[.08em] text-[#4d6784]">Combined {event.mergedFrom.length} sources</span>}</div><div className="flex items-center gap-2">{event.mergedFrom && <button type="button" className="button !px-2 !py-1 !text-[10px]" onClick={() => splitMergedCandidate(event)}>Split</button>}<button type="button" className="danger" onClick={() => skipCandidate(event)}>Skip</button></div></div>
              {event.eventPageUrl && <div className="mb-3 flex flex-wrap items-center gap-2"><button type="button" className="button !px-2 !py-1 !text-[10px]" disabled={Boolean(detailBusy)} onClick={() => void toggleDetail(event)}>{detailBusy === event.id ? "Scanning event page…" : detailActive.includes(event.id) ? "Undo event page scan" : "Scan event page"}</button>{event.previouslyDetailScanned && !detailActive.includes(event.id) && <span className="text-[11px] text-[var(--muted)]">Event page previously scanned</span>}</div>}
              {detailErrors[event.id] && <div role="alert" className="mb-3 text-[11px] text-[#a44d46]">{detailErrors[event.id].message}{detailErrors[event.id].limited && reviewing && recheckInHour && <> Your review remains available. <button type="button" className="button !px-2 !py-1 !text-[10px]" onClick={recheckInHour}>Recheck source in an hour</button></>}</div>}
              {event.status && <div className="import-quality-notice" role="status"><strong>Source status: {event.status}.</strong> {event.status === "rescheduled" ? "The source reports a new date; check it before importing." : <>Check the source before adding this event. <label><input className="status-confirm" type="checkbox" checked={acknowledgedStatuses[event.id] === event.status} onChange={(e) => setAcknowledgedStatuses((current) => ({ ...current, [event.id]: e.target.checked ? event.status! : "" }))}/> Include this event anyway</label></>}</div>}
              {event.timeZoneOptions && <details className="alternative-chooser timezone-chooser"><summary>Time zone detected <span>· {event.timeZoneChoice === "local" ? "Browser time" : event.timeZoneChoice === "source" ? "Source time" : "Custom time"}</span></summary><p className="image-help">Browser time represents the same moment. Choosing the source clock keeps its displayed date and time as calendar values.</p><div className="flex flex-wrap gap-2">{(["local", "source"] as const).map((choice) => { const option = event.timeZoneOptions![choice]; return <button key={choice} type="button" className={`candidate-interpretation ${event.timeZoneChoice === choice ? "is-selected" : ""}`} aria-pressed={event.timeZoneChoice === choice} onClick={() => chooseTimeZone(index, choice)}><strong>{choice === "local" ? event.timeZoneOptions!.localLabel : event.timeZoneOptions!.sourceLabel}</strong><br/>{option.date} {displayTime(option.startTime)} → {option.endDate} {displayTime(option.endTime)}</button>; })}</div></details>}
              {eventTimeProblem(event) && <div className="image-error" role="alert">{eventTimeProblem(event)}{!sourceLocked && !event.allDay && validCalendarDate(event.date) && validClock(event.startTime) && <button type="button" className="button ml-2" onClick={() => estimateCandidateEnd(index)}>Use a one-hour estimate</button>}</div>}
              {event.endTimeInferred && !event.allDay && <div className="image-help">The source did not provide an end time; one hour is estimated.</div>}
              {customizeEvents && <div className="candidate-appearance"><div><span className="appearance-label">Color</span><ColorPicker label={`Color for ${event.title}`} color={appearanceFor(event).color || (event.monitorPreviousKey && previousAppearance[event.monitorPreviousKey]?.color) || event.color} onChange={(color) => setEventAppearance((current) => ({ ...current, [appearanceKey(event)]: { ...current[appearanceKey(event)], color } }))}/></div><div><span className="appearance-label">Labels</span><LabelPicker labels={labels} selected={appearanceFor(event).labelIds || (event.monitorPreviousKey && previousAppearance[event.monitorPreviousKey]?.labelIds) || event.labelIds || []} onCreate={onCreateLabel} onChange={(labelIds) => setEventAppearance((current) => ({ ...current, [appearanceKey(event)]: { ...current[appearanceKey(event)], labelIds } }))}/></div></div>}
              <div className="candidate-title-row"><div className="field"><label>Event name</label><input readOnly={sourceLocked} value={event.title} onChange={(e) => update(index, "title", e.target.value)}/><FieldAlternativeChooser field="title" currentValue={event.title} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.title || []} defaultValue={event.fieldDefaults?.title} onChoose={(value) => chooseFieldAlternative(index, "title", value)}/></div><label className="candidate-all-day"><input type="checkbox" disabled={sourceLocked} checked={Boolean(event.allDay)} onChange={(e) => update(index, "allDay", e.target.checked)}/> All-day event</label></div>
              <div className="field-row"><div className="field"><label>Start date</label><input type="date" min={`${MIN_CALENDAR_YEAR}-01-01`} max={`${MAX_CALENDAR_YEAR}-12-31`} readOnly={sourceLocked} value={event.date} onChange={(e) => update(index, "date", e.target.value)}/><FieldAlternativeChooser field="date" currentValue={event.date} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.date || []} defaultValue={event.fieldDefaults?.date} onChoose={(value) => chooseFieldAlternative(index, "date", value)}/></div><div className={`field ${event.allDay ? "pointer-events-none opacity-45" : ""}`} aria-disabled={Boolean(event.allDay)}><label>Start time</label><input type="time" disabled={Boolean(event.allDay) || sourceLocked} value={event.startTime} onChange={(e) => update(index, "startTime", e.target.value)}/>{!event.allDay && <FieldAlternativeChooser field="startTime" currentValue={event.startTime} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.startTime || []} defaultValue={event.fieldDefaults?.startTime} onChoose={(value) => chooseFieldAlternative(index, "startTime", value)}/>}</div></div>
              <div className="field-row"><div className="field"><label>End date</label><input type="date" min={`${MIN_CALENDAR_YEAR}-01-01`} max={`${MAX_CALENDAR_YEAR}-12-31`} readOnly={sourceLocked} value={event.endDate || event.date} onChange={(e) => update(index, "endDate", e.target.value)}/><FieldAlternativeChooser field="endDate" currentValue={event.endDate || event.date} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.endDate || []} defaultValue={event.fieldDefaults?.endDate} onChoose={(value) => chooseFieldAlternative(index, "endDate", value)}/></div><div className={`field ${event.allDay ? "pointer-events-none opacity-45" : ""}`} aria-disabled={Boolean(event.allDay)}><label>End time</label><input type="time" disabled={Boolean(event.allDay) || sourceLocked} value={event.endTime} onChange={(e) => update(index, "endTime", e.target.value)}/>{!event.allDay && <FieldAlternativeChooser field="endTime" currentValue={event.endTime} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.endTime || []} defaultValue={event.fieldDefaults?.endTime} onChoose={(value) => chooseFieldAlternative(index, "endTime", value)}/>}</div></div>
              {event.candidateGroupId && interpretations.length > 1 && <AlternativeChooser candidates={interpretations} selectedId={event.id} onChoose={(candidate) => chooseAlternative(event.candidateGroupId!, candidate)}/>} 
              <div className="field-row"><div className="field"><label>Repeats</label><RepeatFields disabled={sourceLocked} value={event.recurrenceRule} date={event.date} allDay={event.allDay} onChange={(value) => update(index, "recurrenceRule", value)}/><FieldAlternativeChooser field="recurrenceRule" currentValue={event.recurrenceRule || ""} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.recurrenceRule || []} defaultValue={event.fieldDefaults?.recurrenceRule} onChoose={(value) => chooseFieldAlternative(index, "recurrenceRule", value)}/></div><div className="field"><label>Location type</label><select disabled={sourceLocked} value={event.locationType || ""} onChange={(e) => update(index, "locationType", (e.target.value || undefined) as ExtractedEvent["locationType"])}><option value="">Unspecified</option><option value="physical">Physical</option><option value="online">Online</option></select></div></div>
              <div className="field-row"><div className="field"><label>Location</label><input readOnly={sourceLocked} value={event.location} onChange={(e) => update(index, "location", e.target.value)} placeholder="Room, address, or meeting name"/><FieldAlternativeChooser field="location" currentValue={event.location} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.location || []} defaultValue={event.fieldDefaults?.location} onChoose={(value) => chooseFieldAlternative(index, "location", value)}/></div><div className="field"><label>Location link</label><input type="url" readOnly={sourceLocked} value={event.locationUrl || ""} onChange={(e) => update(index, "locationUrl", e.target.value || undefined)} placeholder="https://… (optional)"/><FieldAlternativeChooser field="locationUrl" currentValue={event.locationUrl || ""} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.locationUrl || []} defaultValue={event.fieldDefaults?.locationUrl} onChoose={(value) => chooseFieldAlternative(index, "locationUrl", value)}/></div></div>
              <div className="field"><label>Notes</label><textarea readOnly={sourceLocked} value={event.notes} onChange={(e) => update(index, "notes", e.target.value)} placeholder="Description, instructions, or other useful context"/><FieldAlternativeChooser field="notes" currentValue={event.notes} currentConfidence={event.confidence} alternatives={event.fieldAlternatives?.notes || []} defaultValue={event.fieldDefaults?.notes} onChoose={(value) => chooseFieldAlternative(index, "notes", value)}/></div>
              <div className="candidate-evidence text-[10px]">Found by {event.evidence}{event.supportingEvidence?.length ? ` · Also found by ${event.supportingEvidence.join(", ")}` : ""}{event.notes ? ` · ${event.notes.slice(0, 140)}` : ""}</div>
            </div>; })}
          </div>
        </>}
        {visibleLowEvents.length > 0 && <details className="low-candidates mt-4"><summary className="cursor-pointer text-[12px] font-bold">Low confidence candidates ({visibleLowEvents.length}) <span className="font-normal">— not included by default</span></summary><div className="mt-3 flex flex-wrap items-center justify-between gap-2"><span className="text-[11px] text-[var(--muted)]">Moving candidates to review includes them in the import unless skipped.</span><button type="button" className="button !px-2 !py-1 !text-[10px]" onClick={() => setIncludedLowIds((ids) => Array.from(new Set([...ids, ...visibleLowEvents.map((event) => event.id)])))}>Review all</button></div><div className="mt-3 space-y-2">{visibleLowEvents.map((event) => <div className="low-candidate flex items-center justify-between gap-3" key={event.id}><div className="min-w-0"><div className="truncate text-[12px] font-semibold">{event.title}</div><div className="truncate text-[10px] text-[var(--muted)]">{event.date} · {event.allDay ? "All day" : `${displayTime(event.startTime)}–${displayTime(event.endTime)}`}{event.location ? ` · ${event.location}` : ""}</div><div className="truncate text-[10px] text-[var(--muted)]">Found by {event.evidence}</div></div><div className="flex shrink-0 gap-2"><button type="button" className="button !px-2 !py-1 !text-[10px]" onClick={() => setIncludedLowIds((ids) => [...ids, event.id])}>Review</button><button type="button" className="danger" onClick={() => skipCandidate(event)}>Skip</button></div></div>)}</div></details>}
        {(blockingEvents.length > 0 || monitorIncomplete) && <div className="import-blockers" role="status"><strong>Before importing:</strong>{monitorIncomplete && <p>Turn off monitoring or scan a complete source.</p>}{blockingEvents.slice(0, 3).map(({ event, problem }) => <p key={event.id}><button type="button" onClick={() => { const card = candidateCards.current[event.id]; card?.scrollIntoView({ block: "center", behavior: "smooth" }); card?.focus({ preventScroll: true }); }}>{event.title.trim() || "Untitled event"}</button>: {problem}</p>)}{blockingEvents.length > 3 && <p>And {blockingEvents.length - 3} more event{blockingEvents.length - 3 === 1 ? "" : "s"} to review.</p>}</div>}
        <div className="modal-footer"><span className="text-[11px] text-[#7c8981]">{visibleMainEvents.length ? `${visibleMainEvents.length} candidate${visibleMainEvents.length === 1 ? "" : "s"}` : kind === "image" && !imageReviewReady ? "Review OCR text first" : "No candidates"}</span><div className="footer-actions"><button type="button" className="button" onClick={onClose}>Cancel</button><button type="button" className="button primary" disabled={loading || Boolean(siteNotice && !siteNotice.scan) || (!reviewing && !visibleMainEvents.length)} onClick={() => { if (importBlocked) { setBlockerDialogOpen(true); return; } onImport(visibleMainEvents, { allCandidates: events, includedIds: visibleMainEvents.map((event) => event.id), appearances: Object.fromEntries(visibleMainEvents.map((event) => [event.id, appearanceFor(event)])), monitor: kind === "link" && monitorEnabled ? { url, cadence: monitorCadence } : undefined }); }}>{reviewing ? "Apply updates" : `Import ${visibleMainEvents.length || ""} event${visibleMainEvents.length === 1 ? "" : "s"}`}</button></div></div>
      </div>
    </div>
    {blockerDialogOpen && <div className="modal-backdrop import-blocker-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setBlockerDialogOpen(false); }}><section className="modal delete-modal" role="alertdialog" aria-modal="true" aria-labelledby="import-blocker-title" aria-describedby="import-blocker-description"><div className="modal-head"><div><h2 id="import-blocker-title">A little more review needed</h2><p id="import-blocker-description">Review the following before importing.</p></div><button type="button" className="button icon !border-0" aria-label="Close" onClick={() => setBlockerDialogOpen(false)}><Icon name="close" size={17}/></button></div><div className="modal-body"><div className="import-blockers">{monitorIncomplete && <p>Turn off monitoring or scan a complete source.</p>}{blockingEvents.map(({ event, problem }) => <p key={event.id}><button type="button" onClick={() => { setBlockerDialogOpen(false); requestAnimationFrame(() => { const card = candidateCards.current[event.id]; card?.scrollIntoView({ block: "center", behavior: "smooth" }); card?.focus({ preventScroll: true }); }); }}>{event.title.trim() || "Untitled event"}</button>: {problem}</p>)}</div><div className="modal-footer"><span/><button type="button" className="button primary" autoFocus onClick={() => setBlockerDialogOpen(false)}>Got it</button></div></div></section></div>}
  </div>;
}
