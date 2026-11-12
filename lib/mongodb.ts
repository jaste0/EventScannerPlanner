import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_URI;
if (!uri) console.warn("MONGODB_URI is not set; the MongoDB API is disabled.");

declare global {
  var _mongoClientPromise: Promise<MongoClient> | undefined;
}

let clientPromise: Promise<MongoClient> | undefined;
let retryAfter = 0;

// Connect lazily and share one attempt. Failed attempts are discarded so a
// later request can recover; the driver and cooldown bound repeated work.
export async function getDatabase() {
  if (!uri) throw new Error("MONGODB_URI is not configured");
  let pending = clientPromise || (process.env.NODE_ENV !== "production" ? global._mongoClientPromise : undefined);
  if (!pending) {
    if (Date.now() < retryAfter) throw new Error("Database temporarily unavailable");
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000 });
    pending = client.connect().catch(async (error) => {
      clientPromise = undefined;
      if (global._mongoClientPromise === pending) global._mongoClientPromise = undefined;
      retryAfter = Date.now() + 1000;
      console.error("MongoDB connection failed; a later request can retry.");
      await client.close().catch(() => undefined);
      throw error;
    });
    clientPromise = pending;
    if (process.env.NODE_ENV !== "production") global._mongoClientPromise = pending;
  }
  const connected = await pending;
  return connected.db(process.env.MONGODB_DB || "CalendarUsage");
}
