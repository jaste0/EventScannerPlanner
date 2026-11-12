import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

export class PrivateAddressError extends Error {}
export class UnsupportedPortError extends Error {}
export class ContentTooLargeError extends Error {}

// Permit globally routable address families only. In particular, block mapped,
// transition and special-use IPv6 ranges that can conceal private addresses.
const blocked = new BlockList();
for (const [address, prefix] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.168.0.0",16],["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",4],["240.0.0.0",4]] as const) blocked.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [["2001::",23],["2001:db8::",32],["2002::",16],["3fff::",20]] as const) blocked.addSubnet(address, prefix, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  return false;
}

export function isStandardWebPort(url: URL): boolean {
  // URL normalizes explicitly specified default ports to an empty string.
  return (url.protocol === "http:" || url.protocol === "https:") && url.port === "";
}

export function isPublicUrl(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return isStandardWebPort(url) && !url.username && !url.password && host !== "localhost" && !host.endsWith(".localhost") && !host.endsWith(".local") && (!isIP(host) || isPublicAddress(host));
}

type Address = { address: string; family: number };

// This lookup returns only the address we already validated. The request still
// uses the original hostname for the Host header, SNI and certificate checks.
export function pinnedLookup(address: Address) {
  return (_host: string, options: { all?: boolean }, callback: (...args: never[]) => void) => {
    if (options.all) (callback as unknown as (error: null, addresses: Address[]) => void)(null, [address]);
    else (callback as unknown as (error: null, value: string, family: number) => void)(null, address.address, address.family);
  };
}

export async function fetchPublicPage(start: URL, maxBytes: number) {
  let current = start;
  for (let hop = 0; hop < 4; hop++) {
    if ((current.protocol === "http:" || current.protocol === "https:") && !isStandardWebPort(current)) throw new UnsupportedPortError();
    if (!isPublicUrl(current)) throw new PrivateAddressError();
    const host = current.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) throw new PrivateAddressError();
    const timeout = AbortSignal.timeout(10_000);
    const connect = (address: Address) => new Promise<{ status: number; location?: string; contentType: string; body: string }>((resolve, reject) => {
      const send = current.protocol === "https:" ? httpsRequest : httpRequest;
      // Do not reuse another request's socket: it might have been resolved
      // under different conditions before this lookup was validated.
      const req = send(current, { agent: false, headers: { Accept: "text/html, text/calendar, application/ics;q=0.9", "Accept-Encoding": "identity" }, lookup: pinnedLookup(address) as never, signal: timeout }, (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location) { res.destroy(); resolve({ status, location, contentType: "", body: "" }); return; }
        if (res.headers["content-encoding"] && res.headers["content-encoding"] !== "identity") { res.destroy(); reject(new Error("Unsupported compressed response")); return; }
        const length = Number(res.headers["content-length"]);
        if (Number.isFinite(length) && length > maxBytes) { res.destroy(); reject(new ContentTooLargeError()); return; }
        const chunks: Buffer[] = []; let size = 0;
        res.on("data", (chunk: Buffer) => { size += chunk.length; if (size > maxBytes) { res.destroy(new ContentTooLargeError()); return; } chunks.push(chunk); });
        res.on("error", reject);
        res.on("end", () => resolve({ status, location, contentType: String(res.headers["content-type"] || ""), body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end();
    });
    let response: Awaited<ReturnType<typeof connect>> | undefined;
    for (const address of addresses.slice(0, 8)) {
      try { response = await connect(address); break; }
      catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
        if (timeout.aborted || !["ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED", "ECONNRESET", "EADDRNOTAVAIL"].includes(code) || address === addresses[Math.min(addresses.length, 8) - 1]) throw error;
      }
    }
    if (!response) throw new Error("Could not connect to the page.");
    if (response.status >= 300 && response.status < 400 && response.location) { current = new URL(response.location, current); continue; }
    return { ...response, url: current };
  }
  throw new Error("The page redirected too many times.");
}
