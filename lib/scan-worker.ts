import { parentPort, workerData } from "node:worker_threads";
import { buildImageTextReview, extractEventsFromHtml, extractEventsFromText } from "./extractor";
import { parseIcal } from "./ical";
import { checkHtmlComplexity, maxScanPageBytes, maxScanTextBytes, ScanLimitError } from "./scan-limits";

type Work = { kind: "text" | "image" | "html" | "calendar"; input: string; sourceUrl: string; timeZone?: string };
try {
  const work = workerData as Work;
  const maxBytes = work.kind === "text" || work.kind === "image" ? maxScanTextBytes : maxScanPageBytes;
  if (Buffer.byteLength(work.input, "utf8") > maxBytes) throw new ScanLimitError("This source is too large to scan. Try a smaller section.");
  if (work.kind === "calendar") {
    const parsed = parseIcal(work.input, work.timeZone || "UTC");
    const found = parsed.events.map((event) => ({ ...event, confidence: "high", evidence: "iCalendar feed", sourceUrl: work.sourceUrl, ...(parsed.categoriesByEventId[event.id] ? { importedCategories: parsed.categoriesByEventId[event.id] } : {}) }));
    const events = found.slice(0, 100);
    parentPort!.postMessage({ result: { sourceUrl: work.sourceUrl, events, truncated: found.length > events.length, incomplete: parsed.unsupported > 0 || parsed.invalid > 0, warning: parsed.unsupported || parsed.invalid ? `Some calendar entries were skipped: ${parsed.unsupported} use unsupported recurrence or exceptions and ${parsed.invalid} have invalid or unsupported dates.` : undefined, passes: ["calendar-feed"] } });
  } else {
    if (work.kind === "html") checkHtmlComplexity(work.input);
    const found = work.kind === "html" ? extractEventsFromHtml(work.input, work.sourceUrl, work.timeZone) : extractEventsFromText(work.input, work.kind);
    const events = found.slice(0, 100);
    parentPort!.postMessage({ result: { sourceUrl: work.sourceUrl, events, truncated: found.length > events.length, ...(work.kind === "image" ? { textReview: buildImageTextReview(work.input, events) } : {}), passes: [work.kind === "html" ? "structured-data" : work.kind === "image" ? "ocr-schedule-text" : "pasted-text"] } });
  }
} catch (error) {
  parentPort!.postMessage({ error: error instanceof ScanLimitError ? error.message : "Could not safely process this source.", limited: error instanceof ScanLimitError });
}
