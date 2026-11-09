import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_URI;
const options = {};

if (!uri) {
  // The UI works in local mode without credentials. Add MONGODB_URI to enable the API.
  console.warn("MONGODB_URI is not set; the MongoDB API is disabled.");
}

let client: MongoClient;
let clientPromise: Promise<MongoClient>;

declare global {
  var _mongoClientPromise: Promise<MongoClient> | undefined;
}

if (uri) {
  client = new MongoClient(uri, options);
  clientPromise = global._mongoClientPromise ?? client.connect();
  if (process.env.NODE_ENV !== "production") global._mongoClientPromise = clientPromise;
}

export async function getDatabase() {
  if (!clientPromise) throw new Error("MONGODB_URI is not configured");
  const connected = await clientPromise;
  return connected.db(process.env.MONGODB_DB || "CalendarUsage");
}
