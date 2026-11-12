import { createHmac } from "crypto";
import { getDatabase } from "./mongodb";

type LimitOptions = {
  scope: string;
  identifiers: string[];
  limit: number;
  windowMs: number;
};

export type RateLimitResult = {
  allowed: boolean;
  retryAfterSeconds: number;
};

let indexesPromise: Promise<string[]> | undefined;

const toSafeLimit = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

export const importLimitPerHour = toSafeLimit(process.env.RATE_LIMIT_IMPORTS_PER_HOUR, 20);
export const textImportLimitPerHour = toSafeLimit(process.env.RATE_LIMIT_TEXT_IMPORTS_PER_HOUR, 120);
export const globalScanLimitPerHour = toSafeLimit(process.env.RATE_LIMIT_SCANS_GLOBAL_PER_HOUR, 300);
export const usageLimitPerHour = toSafeLimit(process.env.RATE_LIMIT_USAGE_PER_HOUR, 240);

export const clientAddress = (request: Request) => {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip") || "unknown-client";
};

const protectedKey = (value: string) => {
  const secret = process.env.RATE_LIMIT_SECRET;
  if (!secret) throw new Error("RATE_LIMIT_SECRET is not configured");
  return createHmac("sha256", secret).update(value).digest("base64url");
};

const ensureIndexes = async () => {
  const db = await getDatabase();
  const collection = db.collection("rate_limit_windows");
  indexesPromise ??= Promise.all([
    collection.createIndex({ scope: 1, key: 1, windowStart: 1 }, { name: "rate_limit_window", unique: true }),
    collection.createIndex({ expiresAt: 1 }, { name: "rate_limit_expiry", expireAfterSeconds: 0 }),
  ]).catch((error) => { indexesPromise = undefined; console.error("Rate-limit index setup failed; a later request can retry."); throw error; });
  await indexesPromise;
  return collection;
};

export async function enforceRateLimit({ scope, identifiers, limit, windowMs }: LimitOptions): Promise<RateLimitResult> {
  const collection = await ensureIndexes();
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const expiresAt = new Date(windowStart + windowMs * 2);
  const distinctKeys = [...new Set(identifiers.filter(Boolean).map((identifier) => protectedKey(identifier)))];
  const counts = await Promise.all(distinctKeys.map(async (key) => {
    const filter = { scope, key, windowStart };
    try {
      const updated = await collection.findOneAndUpdate(filter, { $inc: { count: 1 }, $set: { expiresAt } }, { upsert: true, returnDocument: "after" });
      return updated?.count ?? 0;
    } catch (error) {
      // A simultaneous first request can race on the unique index. Retrying as a normal update keeps the counter atomic.
      if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
      const updated = await collection.findOneAndUpdate(filter, { $inc: { count: 1 }, $set: { expiresAt } }, { returnDocument: "after" });
      return updated?.count ?? 0;
    }
  }));

  return {
    allowed: counts.every((count) => count <= limit),
    retryAfterSeconds: Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000)),
  };
}
