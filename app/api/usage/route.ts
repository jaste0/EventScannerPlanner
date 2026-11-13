import { NextResponse } from "next/server";
import { getDatabase } from "../../../lib/mongodb";
import { clientAddress, enforceRateLimit, usageLimitPerHour } from "../../../lib/rate-limit";
import { readLimitedJson, RequestTooLargeError } from "../../../lib/request-body";
import { createHmac } from "node:crypto";

const actions = new Set(["smart_import_scan", "smart_import_complete", "ics_import", "ics_export", "calendar_clear", "calendar_event_save"]);
const sources = new Set(["link", "text", "image", "ics"]);
const outcomes = new Set(["success", "empty", "error"]);
const buckets = new Set(["0", "1", "2-5", "6+"]);
let usageIndexPromise: Promise<string> | undefined;

export async function POST(request: Request) {
  try {
    if (!process.env.MONGODB_URI || !process.env.RATE_LIMIT_SECRET) return NextResponse.json({ error: "Usage storage is unavailable" }, { status: 503 });
    // Metrics contain just a few short labels. Reject malformed input before
    // touching the rate-limit collection or usage counters.
    const body = await readLimitedJson(request, 1024) as { action?: string; source?: string; outcome?: string; candidateBucket?: string; visitorId?: string } | null;
    if (!body || typeof body !== "object" || Array.isArray(body) || !actions.has(body.action || "") || !outcomes.has(body.outcome || "") || (body.source !== undefined && !sources.has(body.source)) || (body.candidateBucket !== undefined && !buckets.has(body.candidateBucket)) || (body.visitorId !== undefined && (typeof body.visitorId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.visitorId)))) return NextResponse.json({ error: "Invalid usage metric" }, { status: 400 });
    const rateLimit = await enforceRateLimit({ scope: "anonymous-usage", identifiers: [clientAddress(request)], limit: usageLimitPerHour, windowMs: 60 * 60 * 1000 });
    if (!rateLimit.allowed) return NextResponse.json({ error: "Too many usage reports. Please try again later." }, { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } });

    const day = new Date().toISOString().slice(0, 10);
    const metric = { day, action: body.action!, source: body.source || "none", outcome: body.outcome!, candidateBucket: body.candidateBucket || "none" };
    const db = await getDatabase();
    const collection = db.collection("usage_daily");
    usageIndexPromise ??= collection.createIndex({ day: 1, action: 1, source: 1, outcome: 1, candidateBucket: 1 }, { name: "daily_metric", unique: true }).catch((error) => { usageIndexPromise = undefined; throw error; });
    await usageIndexPromise;
    await collection.updateOne(metric, { $inc: { count: 1 }, $set: { updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
    if (body.visitorId) {
      const id = createHmac("sha256", process.env.RATE_LIMIT_SECRET).update(`visitor:${body.visitorId}`).digest("base64url");
      await db.collection<{ _id: string; firstSeenDay: string }>("usage_visitors").updateOne({ _id: id }, { $setOnInsert: { firstSeenDay: day } }, { upsert: true });
    }
    return NextResponse.json({ ok: true }, { status: 202 });
  } catch (error) {
    if (error instanceof RequestTooLargeError) return NextResponse.json({ error: "Usage report is too large" }, { status: 413 });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Invalid usage metric" }, { status: 400 });
    console.error("Usage reporting is temporarily unavailable.");
    return NextResponse.json({ error: "Usage storage is unavailable" }, { status: 503 });
  }
}
