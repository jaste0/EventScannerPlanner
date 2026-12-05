// Both the browser and the API use this so saved monitored sources have the
// same address that was scanned. Explicit HTTP is preserved; bare hosts use HTTPS.
export function normalizeImportUrl(input: string): string | null {
  const value = input.trim();
  if (!value || value.length > 2048) return null;
  const hostWithPort = /^[^\s/?#:@]+:\d+(?:[/?#]|$)/.test(value);
  const explicitScheme = /^[a-z][a-z\d+.-]*:/i.test(value) && !hostWithPort;
  if (explicitScheme && !/^https?:\/\//i.test(value)) return null;
  const address = explicitScheme ? value : value.startsWith("//") ? `https:${value}` : `https://${value}`;
  try {
    const url = new URL(address);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password || url.href.length > 2048) return null;
    return url.href;
  } catch { return null; }
}

export type SiteNotice = { message: string; scan: boolean };
export type SiteNoticeRule = SiteNotice & { hostname: string; includeSubdomains?: boolean; pathPrefix?: string };

// `scan: true` shows the message alongside normal results; false stops the scan.
// Subdomains are opt-in and matched at a dot boundary, not by partial text.
export const siteNoticeRules: readonly SiteNoticeRule[] = [
  { hostname: "youtube.com", includeSubdomains: true, message: "Just watch the videos.", scan: true },
  { hostname: "youtu.be", includeSubdomains: true, message: "Just watch the videos.", scan: true },
  { hostname: "google.com", includeSubdomains: true, message: "You want to search the searcher?", scan: true },
  { hostname: "reddit.com", includeSubdomains: true, message: "I read it.", scan: true },
];

export function siteNoticeFor(address: string, appOrigin: string, rules: readonly SiteNoticeRule[] = siteNoticeRules): SiteNotice | null {
  try {
    const url = new URL(address);
    const app = new URL(appOrigin);
    if (url.host.toLowerCase() === app.host.toLowerCase()) return { message: "Nice try.", scan: false };
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    const match = rules.find((rule) => { const target = rule.hostname.toLowerCase().replace(/\.$/, ""); return (hostname === target || Boolean(rule.includeSubdomains && hostname.endsWith(`.${target}`))) && (!rule.pathPrefix || url.pathname === rule.pathPrefix || url.pathname.startsWith(`${rule.pathPrefix.replace(/\/$/, "")}/`)); });
    return match ? { message: match.message, scan: match.scan } : null;
  } catch { return null; }
}
