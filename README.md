# CalendarScannerPlanner MVP

CalendarScannerPlanner is a Next.js calendar workspace that scans public schedules, lets people review the results, and exports standard `.ics` calendar files.

## Privacy and persistence

Calendar events are deliberately stored only in the current browser's `localStorage`, under a `calendar-scanner-planner-` key. There are no accounts, passwords, browser identifiers, or database copies of event titles, notes, URLs, or pasted schedules.

The optional MongoDB database is used only for anonymous, daily aggregate product metrics. When enabled, the app records counters such as whether a smart import used link or text input, whether it succeeded, and a bucketed number of candidates. It never stores the supplied URL, pasted text, calendar details, IP address, or visitor identifier.

`usage_daily` documents are grouped by day, action, source type, outcome, and a broad candidate-count bucket. The API enforces the allowed values and maintains a unique compound index so identical metrics increment one counter rather than creating individual visitor records.

## Project structure

1. `app/page.tsx` is the React calendar interface and browser-only event persistence.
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

To test anonymous metrics locally, create an ignored `.env.local`, set `MONGODB_URI` and `MONGODB_DB`, then set `NEXT_PUBLIC_ANALYTICS_ENABLED` to `true` and restart the server. Keep `.env.local` private; it is ignored by Git.

## Deploy to Vercel with MongoDB Atlas

1. Use the existing Atlas cluster `CalendarUse` and database `CalendarUsage`. The cluster is already encoded in `MONGODB_URI`; configure the database separately with `MONGODB_DB=CalendarUsage`.
2. Create a dedicated database user with `readWrite` access to the `CalendarUsage` database only. Use a generated password.
3. Add Vercel connectivity to the Atlas IP access list. Vercel's default outbound IP addresses change, so a Free Vercel project commonly requires `0.0.0.0/0`. This permits connection attempts, not database access; a strong least-privilege database user and server-only environment variable remain required.
4. In Vercel Project Settings → Environment Variables, add the Atlas connection string as `MONGODB_URI`, set `MONGODB_DB=CalendarUsage`, set `NEXT_PUBLIC_ANALYTICS_ENABLED=true`, and add a generated `RATE_LIMIT_SECRET` (at least 32 random characters) for Production and Preview. Optionally set `RATE_LIMIT_IMPORTS_PER_HOUR` (defaults to `20`) and `RATE_LIMIT_TEXT_IMPORTS_PER_HOUR` (defaults to `120`). Mark `MONGODB_URI` and `RATE_LIMIT_SECRET` as Sensitive. Do not create a `NEXT_PUBLIC_MONGODB_URI` or `NEXT_PUBLIC_RATE_LIMIT_SECRET` variable.
5. Push this repository to GitHub, import it into Vercel, and deploy. Redeploy after changing environment variables.
6. Use CalendarScannerPlanner normally, then inspect the `usage_daily` and `rate_limit_windows` collections that the app creates inside `CalendarUsage`. The latter contains short-lived, HMAC-hashed request keys and counters only—never raw IP addresses, calendar data, URLs, or text. Calendar events should not appear in Atlas. The manually created `CalendarData` collection is not used by this app and can remain empty or be deleted in Atlas.

## Website extraction

The extractor reads ordinary public content only. It does not log in, use a browsing bot, bypass access controls, or inspect private pages. It performs deterministic passes over iCalendar feeds, Schema.org JSON-LD, HTML `<time>` elements, common date/time phrases, and text schedule patterns. Every candidate can be edited or skipped before it becomes a local calendar event.

Before broadly marketing the app, add rate limiting and short-lived result caching around the extraction route. This protects the expensive page-fetching work; the aggregate MongoDB counter writes are comparatively small.
