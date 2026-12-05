# EventScannerPlanner

EventScannerPlanner is a Next.js calendar workspace that scans public schedules, lets people review the results, and exports standard `.ics` calendar files.

## Privacy and persistence

Calendar events are deliberately stored only in the current browser's `localStorage`, under an `event-scanner-planner-` key. There are no accounts, passwords, or database copies of event titles, notes, URLs, or pasted schedules. When optional analytics is enabled, the browser also stores a random identifier used to estimate the number of browsers that have interacted with the app.

MongoDB is used for daily aggregate product metrics, a pseudonymous browser count, and for protecting the public scanner with rate-limit counters and short-lived execution slots. It never stores supplied URLs, pasted text, calendar details, raw browser identifiers, or raw IP addresses. Browser and rate-limit identifiers are HMAC-hashed; execution slots use temporary random ownership tokens. The browser count is approximate: private browsing, cleared data, multiple browsers or devices, and blocked storage can cause duplicate or missing counts.

Only one tab can edit this browser's calendar at a time. Other tabs wait until it closes. If browser storage fails or saved records are malformed, the app warns that changes are not being saved and leaves the original stored data untouched.

An `.ics` export is an event copy for calendar interoperability, not a complete app backup: it does not preserve monitored sources or all internal review information. Known original time-zone instants are exported as UTC when the imported time has not been changed. Earlier events for which the original time zone was never retained cannot have that information reconstructed reliably.

`usage_daily` documents are grouped by day, action, source type, outcome, and a broad candidate-count bucket. The API enforces the allowed values and maintains a unique compound index so identical metrics increment one counter rather than creating individual visitor records.

## Taglines

The optional rotating messages are defined in `lib/taglines.ts`. Add entries like:

```ts
{ id: "unique-name", text: "A general message.", weight: 1 },
{ id: "welcome", text: "Welcome back.", onlyAfter: ["startup"], weight: 0.5 },
{ id: "scanned", text: "Plans found.", onlyAfter: ["smart-import"], weight: 2 },
{ id: "activity", text: "Time to {choice}.", fill: "activities" },
```

Each `id` should be unique. Omit `onlyAfter` for a message eligible after any supported action. The `weight` is relative: 2 is twice as likely as 1 and 0.5 is half as likely. Edit `taglineWordLists` to add or change named lists, then set `fill` to the chosen list name and put `{choice}` where its text should appear. The `activities` list currently contains temporary examples. `startup` covers page load and returning to a hidden tab after more than five minutes; post-import messages use both `import` and `smart-import`. Other triggers are listed in `TaglineTrigger`. Changing taglines are disabled by default and the preference stays in the browser.

## Project structure

1. `app/page.tsx` loads `app/calendar-app.tsx`, the React calendar interface with browser-only event persistence.
2. `lib/ical.ts` translates between the event model and the standard iCalendar `.ics` format.
3. `app/api/extract/route.ts` and `lib/extractor.ts` fetch public pages and extract calendar candidates for review.
4. `app/api/usage/route.ts` is the server-only MongoDB boundary for anonymous aggregate usage counters.
5. `lib/mongodb.ts` opens the MongoDB connection from server environment variables.
6. `lib/rate-limit.ts` applies durable, fixed-window protection to server-side work such as Smart Import.

## Run locally

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Without environment variables, calendar functionality remains fully usable and analytics writes are disabled. Smart Import rate limiting is intentionally relaxed only in local development.

Use `npm run dev` and `npm run build`, which compile the isolated scanner worker first. Restart the development server after editing scanner code so its worker is rebuilt.

While the development server is running, open [http://localhost:3000/dev-preview](http://localhost:3000/dev-preview) to inspect sample warnings and dialogs. These previews simulate actions without changing the calendar or calling the scanner or database. The page returns 404 in production. The previews are for inspecting the interface; they do not simulate every real failure or replace the automated tests (`npm test`).

To test anonymous metrics locally, create an ignored `.env.local`, set `MONGODB_URI`, `MONGODB_DB`, and `RATE_LIMIT_SECRET`, then set `NEXT_PUBLIC_ANALYTICS_ENABLED` to `true` and restart the server. Keep `.env.local` private; it is ignored by Git.

## Deploy to Vercel with MongoDB Atlas

1. Use the existing Atlas cluster `CalendarUse` and database `CalendarUsage`. The cluster is already encoded in `MONGODB_URI`; configure the database separately with `MONGODB_DB=CalendarUsage`.
2. Create a dedicated database user with `readWrite` access to the `CalendarUsage` database only. Use a generated password.
3. Add Vercel connectivity to the Atlas IP access list. Vercel's default outbound IP addresses change, so a Free Vercel project commonly requires `0.0.0.0/0`. This permits connection attempts, not database access; a strong least-privilege database user and server-only environment variable remain required.
4. In Vercel Project Settings → Environment Variables, add the Atlas connection string as `MONGODB_URI`, set `MONGODB_DB=CalendarUsage`, set `NEXT_PUBLIC_ANALYTICS_ENABLED=true`, and add a generated `RATE_LIMIT_SECRET` (at least 32 random characters) for Production and Preview. Optionally set `RATE_LIMIT_IMPORTS_PER_HOUR` (defaults to `20`), `RATE_LIMIT_TEXT_IMPORTS_PER_HOUR` (defaults to `120`), `RATE_LIMIT_SCANS_GLOBAL_PER_HOUR` (defaults to `300` across all users), and `RATE_LIMIT_USAGE_PER_HOUR` (defaults to `240`). Mark `MONGODB_URI` and `RATE_LIMIT_SECRET` as Sensitive. Do not create a `NEXT_PUBLIC_MONGODB_URI` or `NEXT_PUBLIC_RATE_LIMIT_SECRET` variable.
5. Push this repository to GitHub, import it into Vercel, and deploy. Redeploy after changing environment variables.
6. Use EventScannerPlanner normally, then inspect the `usage_daily`, `usage_visitors`, `rate_limit_windows`, and `scan_execution_slots` collections that the app creates inside `CalendarUsage`. Count the `usage_visitors` documents to estimate interacting browsers; each contains a hashed random identifier and first-seen day. The latter two collections contain short-lived counters and execution leases. Calendar events should not appear in Atlas. The manually created `CalendarData` collection is not used by this app and can remain empty or be deleted in Atlas.

## Website extraction

The extractor reads ordinary public content only. It does not log in, use a browsing bot, bypass access controls, or inspect private pages. It performs deterministic passes over iCalendar feeds, Schema.org JSON-LD, HTML `<time>` elements, common date/time phrases, and text schedule patterns. Every candidate can be edited or skipped before it becomes a local calendar event.

The extraction route accepts up to 64 KB of pasted or OCR text and 2 MB per fetched page, on standard HTTP and HTTPS ports only. It reads the full response within that limit rather than scanning a partial page. A preliminary HTML pass limits element count and nesting; candidate counts are capped during extraction. A separate worker is stopped after five seconds or when its memory limit is reached. MongoDB coordinates four active scan slots across instances and applies a shared hourly cap, in addition to the per-client limits. Inputs that exceed a limit are rejected with a message; monitored sources do not treat an incomplete scan as evidence of removed events.
