import { randomInt, randomUUID } from "node:crypto";
import { getDatabase } from "./mongodb";
import type { Collection } from "mongodb";

type Slot = { _id: string; owner: string; expiresAt: Date };
const shared = globalThis as typeof globalThis & { __calendarActiveScans?: number };
const localLimit = 2;
const globalLimit = 4;

// MongoDB coordinates slots across serverless instances. The short lease means
// a crashed instance cannot permanently prevent other users from scanning.
export async function acquireScanSlot(): Promise<(() => Promise<void>) | null> {
  if ((shared.__calendarActiveScans || 0) >= localLimit) return null;
  shared.__calendarActiveScans = (shared.__calendarActiveScans || 0) + 1;
  let slot: Slot | null = null;
  let collection: Collection<Slot> | undefined;
  try {
    if (process.env.MONGODB_URI && process.env.RATE_LIMIT_SECRET) {
      collection = (await getDatabase()).collection<Slot>("scan_execution_slots");
      const owner = randomUUID();
      // Distribute simultaneous requests among slots to avoid predictable
      // duplicate-key retries against the first slot on every instance.
      const start = randomInt(globalLimit);
      for (let i = 0; i < globalLimit; i++) {
        try {
          slot = await collection.findOneAndUpdate({ _id: `slot-${(start + i) % globalLimit}`, expiresAt: { $lte: new Date() } }, { $set: { owner, expiresAt: new Date(Date.now() + 20_000) } }, { upsert: true, returnDocument: "after" });
          if (slot?.owner === owner) break;
        } catch (error) {
          if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
        }
      }
      if (!slot || slot.owner !== owner) { shared.__calendarActiveScans!--; return null; }
    }
  } catch (error) { shared.__calendarActiveScans!--; throw error; }
  let released = false;
  return async () => {
    if (released) return; released = true; shared.__calendarActiveScans = Math.max(0, (shared.__calendarActiveScans || 1) - 1);
    if (collection && slot) await collection.deleteOne({ _id: slot._id, owner: slot.owner });
  };
}
