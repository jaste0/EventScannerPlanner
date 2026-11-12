import { Worker } from "node:worker_threads";
import { join } from "node:path";

export class ScanTimeoutError extends Error {}
export class ScanRejectedError extends Error {}
type ScanInput = { kind: "text" | "image" | "html" | "calendar"; input: string; sourceUrl: string; timeZone?: string };
type WorkerReply = { result?: Record<string, unknown>; error?: string; limited?: boolean };

// A hard timeout must run outside the parser's thread: a synchronous parser
// cannot service a timer while it is busy processing adversarial input.
export function runScan(work: ScanInput, timeoutMs = 5000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(process.cwd(), ".scan-worker", "scan-worker.js"), { workerData: work, resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 2 } });
    let settled = false;
    const finish = async (error?: Error, result?: Record<string, unknown>) => {
      if (settled) return; settled = true; clearTimeout(timer); await worker.terminate().catch(() => undefined);
      if (error) reject(error); else resolve(result || {});
    };
    const timer = setTimeout(() => void finish(new ScanTimeoutError("This source took too long to scan. Try a smaller section.")), timeoutMs);
    worker.once("message", (reply: WorkerReply) => { void (reply.error ? finish(reply.limited ? new ScanRejectedError(reply.error) : new Error(reply.error)) : finish(undefined, reply.result)); });
    worker.once("error", (error) => { void finish(error); });
    worker.once("exit", (code) => { if (!settled) void finish(new Error(`Scan worker stopped (${code}).`)); });
  });
}
