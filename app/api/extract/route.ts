import { NextResponse } from "next/server";
import { ContentTooLargeError, PrivateAddressError, UnsupportedPortError, fetchPublicPage, isPublicUrl, isStandardWebPort } from "../../../lib/public-fetch";
import { clientAddress, enforceRateLimit, globalScanLimitPerHour, importLimitPerHour, textImportLimitPerHour } from "../../../lib/rate-limit";
import { readLimitedJson, RequestTooLargeError } from "../../../lib/request-body";
import { maxScanPageBytes, maxScanRequestBytes, maxScanTextBytes } from "../../../lib/scan-limits";
import { runScan, ScanRejectedError, ScanTimeoutError } from "../../../lib/scan-execution";
import { acquireScanSlot } from "../../../lib/scan-concurrency";
import { normalizeImportUrl } from "../../../lib/import-url";

export const maxDuration = 20;
async function boundedScan(work: Parameters<typeof runScan>[0]) {
  const release = await acquireScanSlot();
  if (!release) return NextResponse.json({ error: "The scanner is busy. Please try again shortly." }, { status: 503, headers: { "Retry-After": "10" } });
  try { return NextResponse.json(await runScan(work)); }
  finally { await release().catch(() => undefined); }
}

export async function POST(request: Request) {
  try {
    const { url, text, source, timeZone } = await readLimitedJson(request, maxScanRequestBytes) as { url?: string; text?: string; source?: "link" | "text" | "image"; timeZone?: string };
    if (process.env.NODE_ENV === "production" && (!process.env.MONGODB_URI || !process.env.RATE_LIMIT_SECRET)) {
      return NextResponse.json({ error: "Smart import is temporarily unavailable because its safety controls are not configured." }, { status: 503 });
    }
    const hasText = typeof text === "string" && Boolean(text.trim());
    if (hasText && Buffer.byteLength(text!, "utf8") > maxScanTextBytes) return NextResponse.json({ error: "Pasted text is larger than the 64 KB scan limit. Try a smaller section." }, { status: 413 });
    if (timeZone !== undefined && (typeof timeZone !== "string" || timeZone.length > 100)) return NextResponse.json({ error: "Invalid time zone." }, { status: 400 });
    let target: URL | undefined;
    if (!hasText) {
      if (typeof url !== "string" || url.length > 2048) return NextResponse.json({ error: "Enter a public URL." }, { status: 400 });
      const normalized = normalizeImportUrl(url);
      if (!normalized) return NextResponse.json({ error: "Enter a valid public URL." }, { status: 400 });
      target = new URL(normalized);
      if ((target.protocol === "http:" || target.protocol === "https:") && !isStandardWebPort(target)) return NextResponse.json({ error: "Only standard web ports 80 (HTTP) and 443 (HTTPS) are supported." }, { status: 400 });
      if (!isPublicUrl(target)) return NextResponse.json({ error: "Only public http(s) pages can be imported." }, { status: 400 });
    }
    if (process.env.MONGODB_URI && process.env.RATE_LIMIT_SECRET) {
      try {
        const isTextImport = hasText;
        const rateLimit = await enforceRateLimit({ scope: isTextImport ? "interactive-text-import" : "interactive-url-import", identifiers: [clientAddress(request)], limit: isTextImport ? textImportLimitPerHour : importLimitPerHour, windowMs: 60 * 60 * 1000 });
        if (!rateLimit.allowed) return NextResponse.json({ error: "Too many import attempts. Please try again later." }, { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } });
        const globalLimit = await enforceRateLimit({ scope: "interactive-scan-global", identifiers: ["all-scans"], limit: globalScanLimitPerHour, windowMs: 60 * 60 * 1000 });
        if (!globalLimit.allowed) return NextResponse.json({ error: "The scanner has reached its shared hourly limit. Please try again later." }, { status: 429, headers: { "Retry-After": String(globalLimit.retryAfterSeconds) } });
      } catch {
        console.error("Scanner rate limiting is temporarily unavailable.");
        return NextResponse.json({ error: "Smart import is temporarily unavailable. Please try again later." }, { status: 503 });
      }
    }
    if (typeof text === "string" && text.trim()) {
      return await boundedScan({ kind: source === "image" ? "image" : "text", input: text, sourceUrl: source === "image" ? "pasted-image-text" : "pasted-text" });
    }
    if (!target) return NextResponse.json({ error: "Enter a URL." }, { status: 400 });

    const { status, contentType, body: raw, url: resolvedUrl } = await fetchPublicPage(target, maxScanPageBytes);
    if (status < 200 || status >= 300) return NextResponse.json({ error: `The page returned ${status}.` }, { status: 502 });

    if (contentType.includes("text/calendar") || target.pathname.toLowerCase().endsWith(".ics")) {
      return await boundedScan({ kind: "calendar", input: raw, sourceUrl: resolvedUrl.toString(), timeZone: typeof timeZone === "string" ? timeZone : "UTC" });
    }

    return await boundedScan({ kind: "html", input: raw, sourceUrl: resolvedUrl.toString(), timeZone: typeof timeZone === "string" ? timeZone : "UTC" });
  } catch (error) {
    if (error instanceof RequestTooLargeError) return NextResponse.json({ error: "Request is larger than the import limit." }, { status: 413 });
    if (error instanceof ScanRejectedError) return NextResponse.json({ error: error.message }, { status: 413 });
    if (error instanceof ScanTimeoutError) return NextResponse.json({ error: error.message }, { status: 422 });
    if (error instanceof UnsupportedPortError) return NextResponse.json({ error: "The page redirected to a nonstandard port. Only ports 80 (HTTP) and 443 (HTTPS) are supported." }, { status: 400 });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Invalid import request." }, { status: 400 });
    const causeCode = error instanceof Error && error.cause && typeof error.cause === "object" && "code" in error.cause ? String((error.cause as { code?: unknown }).code || "") : "";
    const message = error instanceof ContentTooLargeError
      ? "This page is larger than the 2 MB scan limit."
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
