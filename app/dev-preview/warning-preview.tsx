"use client";

import { useState } from "react";
import { ClearCalendarConfirmation, DeleteConfirmation, EventModal, MonitorModal, SourceModal, StorageMessages } from "../calendar-app";
import type { CalendarEvent } from "../../lib/types";
import type { ExtractedEvent } from "../../lib/extractor";
import type { MonitoredSource, PendingMonitorReview } from "../../lib/monitoring";

type Scenario = "storage-failure" | "reload" | "reminder" | "import-notice" | "delete" | "clear" | "replace" | "monitored-event" | "monitor" | "review" | "cancelled" | "rescheduled" | "invalid" | "low" | "truncated" | "rate-limit" | null;
const scenarios: { id: Exclude<Scenario, null>; title: string; explanation: string }[] = [
  { id: "storage-failure", title: "Storage failure", explanation: "Browser storage cannot save changes. The export button would normally download the recoverable events." },
  { id: "reload", title: "Refresh reminder", explanation: "Shown once after refreshing a calendar that has events." },
  { id: "reminder", title: "Three-day reminder", explanation: "Explains that events are local and encourages an export." },
  { id: "import-notice", title: "iCalendar import notice", explanation: "A short-lived reminder after importing an .ics file." },
  { id: "delete", title: "Remove an event", explanation: "The confirmation shown before deleting an event." },
  { id: "clear", title: "Clear a monitored calendar", explanation: "Choose whether to keep or stop monitoring when clearing." },
  { id: "replace", title: "Clear and import", explanation: "Confirm replacing the calendar after a valid .ics file is selected." },
  { id: "monitored-event", title: "Monitored event", explanation: "Inspect a source-managed event and try detaching it for editing." },
  { id: "monitor", title: "Monitored sources", explanation: "See an example of a source and a pending change review." },
  { id: "review", title: "Source changes review", explanation: "Review a simulated update including an event no longer listed." },
  { id: "cancelled", title: "Cancelled event", explanation: "A detected cancellation requires acknowledgement before import." },
  { id: "rescheduled", title: "Rescheduled event", explanation: "A detected rescheduling prompts the user to check the new date." },
  { id: "invalid", title: "Invalid event dates", explanation: "Try importing an event whose end is before its start to see the blocker." },
  { id: "low", title: "Poor scan result", explanation: "Press Scan page to see the poor-result notice and low-confidence section." },
  { id: "truncated", title: "Incomplete scan", explanation: "Shows the warning when the candidate limit is reached." },
  { id: "rate-limit", title: "Scan limit reached", explanation: "An example of the message shown when scan requests are limited." },
];

const event: CalendarEvent = { id: "example", title: "Example community meeting", date: "2030-05-15", endDate: "2030-05-15", startTime: "18:00", endTime: "19:00", location: "Community hall", notes: "Sample event for local testing.", color: "blue" };
const candidate: ExtractedEvent = { ...event, confidence: "medium", evidence: "Example source data", sourceUrl: "https://example.com/events" };
const source: MonitoredSource = { id: "example-source", url: "https://example.com/events", cadence: "weekly", candidates: [], nextCheckAt: "2030-05-20T12:00:00Z", failureCount: 0 };
const review: PendingMonitorReview = { id: "example-review", sourceId: source.id, createdAt: "2030-05-14T18:00:00Z", events: [candidate], newCount: 1, changedCount: 1, removedCount: 1, conflictCount: 0 };

export default function WarningPreview() {
  const [scenario, setScenario] = useState<Scenario>(null);
  const [message, setMessage] = useState("");
  const [url, setUrl] = useState("https://example.com/events");
  const [sampleEvents, setSampleEvents] = useState<ExtractedEvent[]>([]);
  const [sampleEvent, setSampleEvent] = useState(event);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [palette, setPalette] = useState("forest");
  const close = () => setScenario(null);
  const open = (id: Exclude<Scenario, null>) => {
    setMessage(""); setUrl("https://example.com/events");
    setSampleEvent(id === "monitored-event" ? { ...event, monitorSourceId: source.id } : event);
    setSampleEvents(id === "cancelled" ? [{ ...candidate, status: "cancelled" }] : id === "rescheduled" ? [{ ...candidate, status: "rescheduled" }] : id === "invalid" ? [{ ...candidate, endTime: "17:00" }] : id === "review" || id === "truncated" ? [candidate] : []);
    setScenario(id);
  };
  const simulated = (text: string) => { close(); setMessage(`${text} (preview only)`); };
  const isSource = ["review", "cancelled", "rescheduled", "invalid", "low", "truncated", "rate-limit"].includes(scenario || "");
  const notice = scenario === "reload" || scenario === "reminder" || scenario === "import-notice" ? { reason: scenario === "import-notice" ? "import" as const : scenario, autoDismiss: false } : null;

  return <div className="app-shell min-h-screen" data-theme={theme} data-palette={palette}>
    <main className="mx-auto max-w-[1100px] px-6 py-10">
      <h1 className="serif text-3xl">Local warning and dialog previews</h1>
      <p className="mt-3 max-w-[780px] text-sm">These previews use sample data and real dialog components. Buttons simulate actions: they do not read or change your calendar, scan websites, contact MongoDB, or export files. They show what a screen looks like, not whether the underlying failure actually occurred.</p>
      <div className="mt-5 flex flex-wrap items-center gap-3"><button type="button" className="button" onClick={() => setTheme(theme === "light" ? "dark" : "light")}>Theme: {theme}</button><label>Palette: <select className="button" value={palette} onChange={(e) => setPalette(e.target.value)}>{["forest", "ocean", "plum", "sunset", "rose", "indigo"].map((name) => <option key={name} value={name}>{name}</option>)}</select></label></div>
      {message && <p className="mt-4" role="status">{message}</p>}
      <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{scenarios.map((item) => <button type="button" className="button !h-auto !min-h-[100px] !items-start !justify-start text-left" key={item.id} onClick={() => open(item.id)}><span><strong>{item.title}</strong><span className="mt-1 block text-xs font-normal">{item.explanation}</span></span></button>)}</div>
      <p className="mt-6 text-sm">The import examples use a simulated link scan. Other input tabs and real detail-page scans are not available in this preview. Timed notices stay visible here until dismissed.</p>
    </main>
    <StorageMessages failure={scenario === "storage-failure" ? "Browser storage is unavailable. Changes are only in memory; export your calendar before closing this tab." : ""} notice={notice} onExport={() => simulated("Export selected")} onDismiss={close}/>
    {scenario === "storage-failure" && <button type="button" className="button fixed bottom-4 right-4 z-50" onClick={close}>Close preview</button>}
    {scenario === "delete" && <DeleteConfirmation event={sampleEvent} onCancel={close} onConfirm={() => simulated("Event removed")}/>}
    {(scenario === "clear" || scenario === "replace") && <ClearCalendarConfirmation eventCount={4} sourceCount={2} replacementCount={3} intent={scenario === "replace" ? "import" : "calendar"} onCancel={close} onConfirm={(keep) => simulated(keep ? "Calendar cleared; monitoring kept" : "Calendar cleared; monitoring stopped")}/>}
    {scenario === "monitored-event" && <EventModal key={sampleEvent.monitorSourceId || "detached"} event={sampleEvent} displayOffset={0} onClose={close} onSave={() => simulated("Event saved")} onDelete={() => open("delete")} onDetach={() => { if (window.confirm("Detach this event from its source? It will stay on your calendar and become editable. A future source review may offer it again.")) setSampleEvent({ ...sampleEvent, monitorSourceId: undefined, monitorEventKey: undefined }); }}/>}
    {scenario === "monitor" && <MonitorModal sources={[source]} reviews={[review]} onClose={close} onCheck={() => simulated("Source check simulated")} onStop={() => { if (window.confirm("Stop checking this source? Its events will stay on your calendar and become editable. Pending reviews for this source will be removed.")) simulated("Monitoring stopped"); }} onReview={() => open("review")}/>}
    {isSource && <SourceModal key={scenario} kind="link" url={url} text="" textReview={null} truncated={scenario === "truncated"} warning="" removedCount={scenario === "review" ? 1 : 0} events={sampleEvents} loading={false} error={scenario === "rate-limit" ? "Too many import attempts. Please try again later." : ""} reviewing={scenario === "review"} reviewTime={review.createdAt} onKindChange={() => {}} onUrlChange={setUrl} onTextChange={() => {}} onTextReviewChange={() => {}} onExtract={() => setSampleEvents(scenario === "low" ? [{ ...candidate, confidence: "low" }] : sampleEvents)} onClose={close} onImport={() => simulated("Import selected")} onEventsChange={setSampleEvents}/>}
  </div>;
}
