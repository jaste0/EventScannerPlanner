import { NextResponse } from "next/server";
import { extractEventsFromHtml, extractEventsFromText } from "../../../lib/extractor";
import { icalToEvents } from "../../../lib/ical";
import { CalendarEvent } from "../../../lib/types";
import { clientAddress, enforceRateLimit, importLimitPerHour, textImportLimitPerHour } from "../../../lib/rate-limit";

const maxBytes = 2_000_000;

const isBlockedHost = (hostname: string) => {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host.endsWith(".local")) return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  const private172 = host.match(/^172\.(\d{1,3})\./);
  return Boolean(private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31);
};

const isPublicUrl = (value: URL) => ['http:', 'https:'].includes(value.protocol) && !isBlockedHost(value.hostname);

async function fetchPublicPage(start: URL) {
  let current = start;
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetch(current, { headers: { Accept: "text/html, text/calendar, application/ics;q=0.9" }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (response.status < 300 || response.status >= 400) return { response, url: current };
    const location = response.headers.get("location");
    if (!location) return { response, url: current };
    const next = new URL(location, current);
    if (!isPublicUrl(next)) throw new Error("The page redirected to a private or unsupported address.");
    current = next;
  }
  throw new Error("The page redirected too many times.");
}

export async function POST(request: Request) {
  try {
    const { url, text } = await request.json() as { url?: string; text?: string };
    if (process.env.NODE_ENV === "production" && (!process.env.MONGODB_URI || !process.env.RATE_LIMIT_SECRET)) {
      return NextResponse.json({ error: "Smart import is temporarily unavailable because its safety controls are not configured." }, { status: 503 });
    }
    if (process.env.MONGODB_URI && process.env.RATE_LIMIT_SECRET) {
      const isTextImport = typeof text === "string" && Boolean(text.trim());
      const rateLimit = await enforceRateLimit({ scope: isTextImport ? "interactive-text-import" : "interactive-url-import", identifiers: [clientAddress(request)], limit: isTextImport ? textImportLimitPerHour : importLimitPerHour, windowMs: 60 * 60 * 1000 });
      if (!rateLimit.allowed) return NextResponse.json({ error: "Too many import attempts. Please try again later." }, { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } });
    }
    if (typeof text === "string" && text.trim()) {
      if (new TextEncoder().encode(text).byteLength > maxBytes) return NextResponse.json({ error: "Pasted text is larger than the 2 MB import limit." }, { status: 413 });
      const events = extractEventsFromText(text);
      return NextResponse.json({ sourceUrl: "pasted-text", events, passes: ["pasted-text"] });
    }
    if (!url) return NextResponse.json({ error: "Enter a URL" }, { status: 400 });
    const target = new URL(url);
    if (!isPublicUrl(target)) return NextResponse.json({ error: "Only public http(s) pages can be imported." }, { status: 400 });

    const { response, url: resolvedUrl } = await fetchPublicPage(target);
    if (!response.ok) return NextResponse.json({ error: `The page returned ${response.status}.` }, { status: 502 });
    const contentType = response.headers.get("content-type") || "";
    const raw = await response.text();
    if (new TextEncoder().encode(raw).byteLength > maxBytes) return NextResponse.json({ error: "This page is larger than the 2 MB import limit." }, { status: 413 });

    if (contentType.includes("text/calendar") || target.pathname.toLowerCase().endsWith(".ics")) {
      const events = icalToEvents(raw).map((event: CalendarEvent) => ({ ...event, confidence: "high", evidence: "iCalendar feed", sourceUrl: resolvedUrl.toString() }));
      return NextResponse.json({ sourceUrl: resolvedUrl.toString(), events, passes: ["calendar-feed"] });
    }

    const events = extractEventsFromHtml(raw, resolvedUrl.toString());
    return NextResponse.json({ sourceUrl: resolvedUrl.toString(), events, passes: ["structured-data", "html-time-elements"] });
  } catch (error) {
    const message = error instanceof Error && error.name === "TimeoutError" ? "The page took too long to respond." : "Could not fetch that page. Check the URL and try again.";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
