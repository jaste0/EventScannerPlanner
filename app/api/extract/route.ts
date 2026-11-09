import { NextResponse } from "next/server";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { buildImageTextReview, extractEventsFromHtml, extractEventsFromText } from "../../../lib/extractor";
import { icalToEvents } from "../../../lib/ical";
import { CalendarEvent } from "../../../lib/types";
import { clientAddress, enforceRateLimit, importLimitPerHour, textImportLimitPerHour } from "../../../lib/rate-limit";

const maxBytes = 2_000_000;

class PrivateAddressError extends Error {}
class ContentTooLargeError extends Error {}

const isBlockedHost = (hostname: string): boolean => {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (isIP(host) === 6) {
    if (host === "::" || host === "::1" || /^f[cd][0-9a-f:]*$/i.test(host) || /^fe[89ab][0-9a-f:]*$/i.test(host)) return true;
    const mappedIpv4 = host.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i)?.[1];
    return Boolean(mappedIpv4 && isBlockedHost(mappedIpv4));
  }
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [first, second] = parts;
  return first === 0 || first === 10 || first === 127 || first >= 224 || (first === 100 && second >= 64 && second <= 127) || (first === 169 && second === 254) || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
};

const isPublicUrl = (value: URL) => ['http:', 'https:'].includes(value.protocol) && !isBlockedHost(value.hostname);

const assertPublicNetworkTarget = async (url: URL) => {
  if (!isPublicUrl(url)) throw new PrivateAddressError("The page address is private or unsupported.");
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isBlockedHost(address))) throw new PrivateAddressError("The page address resolves to a private network.");
};

const readResponseText = async (response: Response) => {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new ContentTooLargeError();
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new ContentTooLargeError(); }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
};

async function fetchPublicPage(start: URL) {
  let current = start;
  for (let hop = 0; hop < 4; hop += 1) {
    await assertPublicNetworkTarget(current);
    const response = await fetch(current, { headers: { Accept: "text/html, text/calendar, application/ics;q=0.9" }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (response.status < 300 || response.status >= 400) return { response, url: current };
    const location = response.headers.get("location");
    if (!location) return { response, url: current };
    const next = new URL(location, current);
    if (!isPublicUrl(next)) throw new PrivateAddressError("The page redirected to a private or unsupported address.");
    current = next;
  }
  throw new Error("The page redirected too many times.");
}

export async function POST(request: Request) {
  try {
    const { url, text, source } = await request.json() as { url?: string; text?: string; source?: "link" | "text" | "image" };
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
      const events = extractEventsFromText(text, source === "image" ? "image" : "text");
      return NextResponse.json({ sourceUrl: source === "image" ? "pasted-image-text" : "pasted-text", events, ...(source === "image" ? { textReview: buildImageTextReview(text, events) } : {}), passes: [source === "image" ? "ocr-schedule-text" : "pasted-text"] });
    }
    if (!url) return NextResponse.json({ error: "Enter a URL" }, { status: 400 });
    const target = new URL(url);
    if (!isPublicUrl(target)) return NextResponse.json({ error: "Only public http(s) pages can be imported." }, { status: 400 });

    const { response, url: resolvedUrl } = await fetchPublicPage(target);
    if (!response.ok) return NextResponse.json({ error: `The page returned ${response.status}.` }, { status: 502 });
    const contentType = response.headers.get("content-type") || "";
    const raw = await readResponseText(response);

    if (contentType.includes("text/calendar") || target.pathname.toLowerCase().endsWith(".ics")) {
      const events = icalToEvents(raw).map((event: CalendarEvent) => ({ ...event, confidence: "high", evidence: "iCalendar feed", sourceUrl: resolvedUrl.toString() }));
      return NextResponse.json({ sourceUrl: resolvedUrl.toString(), events, passes: ["calendar-feed"] });
    }

    const events = extractEventsFromHtml(raw, resolvedUrl.toString());
    return NextResponse.json({ sourceUrl: resolvedUrl.toString(), events, passes: ["structured-data", "html-time-elements"] });
  } catch (error) {
    const causeCode = error instanceof Error && error.cause && typeof error.cause === "object" && "code" in error.cause ? String((error.cause as { code?: unknown }).code || "") : "";
    const message = error instanceof ContentTooLargeError
      ? "This page is larger than the 2 MB import limit."
      : error instanceof PrivateAddressError
        ? "Only public http(s) pages can be imported."
        : error instanceof Error && error.name === "TimeoutError"
      ? "The page took too long to respond."
      : causeCode === "EACCES"
        ? "This local app process is blocked from making outbound website requests. Link importing will work when the app runs in a normal network-enabled terminal or on Vercel."
        : "Could not fetch that page. Check the URL and try again.";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
