import { Parser } from "htmlparser2";

export const maxScanTextBytes = 64_000;
export const maxScanPageBytes = 2_000_000;
// Pasted text has its own much smaller limit; increasing the website download
// allowance should not also increase incoming API request-body allowance.
export const maxScanRequestBytes = 500_000;
export const maxScanCandidates = 400;

export class ScanLimitError extends Error {}

// A streaming pass rejects extreme trees before Cheerio builds a DOM or runs
// repeated descendant selectors. Void elements are closed by htmlparser2.
export function checkHtmlComplexity(html: string): void {
  let nodes = 0; let depth = 0;
  const parser = new Parser({
    onopentag() { nodes++; depth++; if (nodes > 8000 || depth > 64) throw new ScanLimitError("This page has too many elements or is nested too deeply to scan safely."); },
    onclosetag() { depth = Math.max(0, depth - 1); },
  }, { decodeEntities: false });
  parser.end(html);
}

export function limitedCandidates<T>(): T[] {
  const items: T[] = [];
  const push = items.push;
  items.push = function (...values: T[]) {
    if (this.length + values.length > maxScanCandidates) throw new ScanLimitError("This source contains too many possible events to scan safely. Try a smaller section.");
    return push.apply(this, values);
  };
  return items;
}
