# HTTP Monitor

Techmanion full-stack take-home assessment. A Cloudflare Worker checks `https://httpbin.org/anything` every five minutes with a fresh randomized JSON payload and saves each result. A React dashboard shows the results as they are saved, lets reviewers inspect the request and response, and recovers rows missed while the browser was disconnected. A latency chart compares each check with a rolling one-hour baseline and a forecast, and marks failed and unusually slow checks. See [Latency analysis](#latency-analysis-option-a).

**Live demo:** <https://http-monitor.toheed-asghar.workers.dev> · **Source:** [GitHub repository](https://github.com/ToheedAsghar/http-monitor) · **Schema:** [SQL migrations](src/worker/storage/migrations.ts)

**Current status:** The monitor and dashboard are deployed on Cloudflare Workers. The first deployment was made manually with Wrangler. Automated deployment from GitHub Actions first succeeded on `main` on 2026-12-11. See [Deployment](#deployment) and [what has been verified](#production-verification).

## Key decisions

Each decision is explained where it applies:

- **Cloudflare Workers, Hono and one SQLite Durable Object** instead of a Node.js server and a separate database. See [stack rationale](#stack-rationale).
- **WebSockets for live updates**, not polling or server-sent events. See [why WebSockets](#why-websockets-not-polling-or-sse).
- **Save first, then broadcast**, so the browser never shows a check that is not stored. See [architecture](#architecture).
- **REST catch-up from an opaque save-order cursor** after every reconnect, so no saved check is missed. See [state management](#state-management).
- **The monitoring service as the comprehensively tested core.** See [testing and CI](#testing-and-ci).
- **Bodies kept for 7 days and records for 90**, cleaned up in bounded daily batches. See [data retention](#data-retention).
- **Date filters deferred** until their reads can stay bounded. See [deferred: date filters](#deferred-date-filters).
- **A one-hour baseline, exponential smoothing and an estimated prediction band**, with conventional starting values that were not tuned. See [latency analysis](#latency-analysis-option-a).
- **Recharts, loaded separately**, with a text table as the accessible view. See [the chart](#the-chart).
- What V1 deliberately leaves out is under [assumptions and trade-offs](#assumptions-and-trade-offs) and [future improvements](#future-improvements).

## Run locally

Use Node.js **24.24.0** as pinned in [`.nvmrc`](.nvmrc). npm is used with the committed lockfile. The local Worker and its bindings run through the Cloudflare Vite plugin.

```sh
git clone https://github.com/ToheedAsghar/http-monitor.git
cd http-monitor
nvm install
nvm use
npm ci
npm run dev
```

Open the URL printed by Vite, typically `http://localhost:5173`. Cron does not fire on its own locally, so invoke the scheduled handler from a second terminal. Substitute the actual port if it differs.

```sh
curl 'http://localhost:5173/cdn-cgi/local/scheduled?format=json'
```

Each invocation sends one check, saves it to the local Durable Object, and writes a `check.saved` entry with the saved ID to the dev server log. The row appears in an open dashboard without a refresh. HTTP errors, timeouts and network errors are check outcomes, so they are saved and logged the same way. `check.failed` appears only when the configuration is invalid or the result cannot be saved. [Cloudflare scheduled-handler guide](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/)

Local history is kept in `.wrangler/`. Delete that directory to start empty.

### Environment variables

The nonsecret defaults are in [`wrangler.jsonc`](wrangler.jsonc). To override them locally, copy [`.dev.vars.example`](.dev.vars.example) to `.dev.vars` if you haven’t created it already. Keep local overrides and credentials out of Git.

| Variable                | Default or source              | Purpose                                                  |
| ----------------------- | ------------------------------ | -------------------------------------------------------- |
| `TARGET_URL`            | `https://httpbin.org/anything` | Public target of the scheduled JSON POST, see below      |
| `TIMEOUT_MS`            | `5000`                         | Timeout for the request and body read                    |
| `BODY_CAP_BYTES`        | `65536`                        | Maximum stored response body size, 64 KiB; at most 1 MiB |
| `CLOUDFLARE_API_TOKEN`  | GitHub Actions secret          | Authorizes the deploy job to deploy the Worker           |
| `CLOUDFLARE_ACCOUNT_ID` | GitHub Actions secret          | Selects the Cloudflare account the deploy job deploys to |

The Worker does not read the two `CLOUDFLARE_` values, and local development does not need them.

**The target must be public.** Its URL is shown in the history, and so is the response, which an echoing service such as httpbin fills with details of the request. Point `TARGET_URL` only at a public endpoint, with no secret anywhere in the URL, the path included. It must be an `http` or `https` URL: one with credentials, a query string or a fragment is refused, and the check does not run. The checker sends no credentials of its own.

### Commands

| Command                      | Purpose                                                    |
| ---------------------------- | ---------------------------------------------------------- |
| `npm ci`                     | Install the locked dependencies                            |
| `npm run dev`                | Run the React app and Worker together                      |
| `npm run build`              | Build the frontend assets and Worker bundle                |
| `npm run preview`            | Serve the built app and Worker locally                     |
| `npm run lint`               | Run ESLint with TypeScript and React Hooks rules           |
| `npm run format:check`       | Check formatting with Prettier                             |
| `npm run typecheck`          | Generate Cloudflare Worker types and typecheck the project |
| `npm run test`               | Run both Vitest projects                                   |
| `npm run test -- --coverage` | Run the tests with the coverage report and gate            |

Add `--project worker` or `--project web` to `npm run test` to run one side.

## Architecture

```mermaid
flowchart LR
    Cron["Cloudflare Cron · every five minutes"] --> Worker["Worker · scheduled handler and Hono API"]
    Worker -->|"POST fresh randomized JSON"| Target["httpbin.org/anything"]
    Target -->|"Response or failure"| Worker
    Worker -->|"Save attempts and query history"| DO["Durable Object · SQLite and WebSockets"]
    UI["React dashboard"] -->|"REST requests and socket upgrade"| Worker
    DO -->|"check.created after save"| UI
```

One Worker serves the dashboard assets and the API from the same origin. The scheduled handler makes the outbound check and hands the result to a single Durable Object, which inserts it into SQLite and then broadcasts it to the connected sockets.

| Path                    | Contents                                                           |
| ----------------------- | ------------------------------------------------------------------ |
| `src/worker/monitor/`   | The checker and its configuration, in plain TypeScript             |
| `src/worker/storage/`   | Durable Object, queries, cursors, retention and SQL migrations     |
| `src/worker/analytics/` | Latency baseline, forecast, alert rules, alert log and demo series |
| `src/worker/routes/`    | REST and WebSocket routes                                          |
| `src/shared/`           | Response and event types used by both sides                        |
| `src/web/`              | Dashboard, API client, live connection logic and reducer           |
| `tests/`                | Tests for the `workerd` and `jsdom` environments                   |

**Why save before broadcast.** A check is sent to the browser only after SQLite has stored it, and a failed save sends nothing. So every row a browser shows can be read again through REST while it is retained, and catch-up after a disconnect returns the same rows under the same IDs, which the reducer merges without duplicates. Broadcasting first would be marginally faster, but a browser could then show a check that was never stored and that disappears on reload.

### Dashboard

A responsive table shows each check’s time in the viewer’s time zone, its outcome and HTTP status, and its duration. Each row has a keyboard-accessible **Details** button that loads the request JSON, response body, metadata and error. Payloads are rendered as text only. If retention has removed the body, the panel says “Response body expired”. If the whole record has been deleted since the row was loaded, it says that the check is no longer in the history, with no retry. **Load older** pages back through history. Loading, empty, error and reconnecting states are shown, and rows stay on screen while reconnecting.

Above the history, a latency chart covers the last 24 hours. It is described under [Latency analysis](#latency-analysis-option-a).

### State management

- **TanStack Query** handles the REST requests the user sees: the first history page, row details and older pages. Interval refetching and refetch on focus or reconnect are off for the list, so that the live connection alone coordinates catch-up.
- **A reducer** ([`merge-checks.ts`](src/web/merge-checks.ts)) owns the rendered list. History pages, older pages, catch-up pages and live events all merge into it by saved ID, newest saved first.
- **The live controller** ([`live-checks.ts`](src/web/live-checks.ts)), plain TypeScript without React, owns the socket, the heartbeat, retries and the sync cursor.
- **One latency query** in TanStack Query holds the chart's snapshot. It does not refetch on an interval or on focus. The live connection refreshes it after a new saved check and after a reconnect's catch-up, as described under [the chart](#the-chart).

How the controller avoids gaps and duplicates:

1. It opens the socket before history is requested, and holds events while history or catch-up is in flight. If the socket cannot connect, history is loaded anyway.
2. Every time the socket opens, it reads `after` the sync cursor until `nextCursor` is `null`. This covers saves made while there was no socket.
3. The sync cursor moves only with REST results, never with live events, so an event that failed to arrive is picked up by the next catch-up. If catch-up fails, the cursor stays and the request is retried with backoff.
4. It sends `ping` about every 30 seconds. A `pong` overdue by 10 seconds while the page is visible replaces the socket. Retries back off from 1 to 30 seconds, and happen at once when the page becomes visible or the browser comes online.

If the first history request fails, live rows are shown, and the request is retried with backoff and by the **Try again** button.

### Stack rationale

| Choice                                         | Reason                                                                                                                                                                                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **TypeScript and Hono on Cloudflare Workers**  | A small REST API and a managed scheduler fit the single-endpoint workload. Cloudflare Cron runs independently of dashboard visits. Hono on Workers differs from the brief’s preferred Node.js server, but it lets the scheduler and API share the free deployment. |
| **SQLite in a Durable Object**                 | A single endpoint at five-minute intervals creates 288 checks per day. The main queries are recent history and cursor catch-up. One indexed table covers them, and the same object can publish rows without a separate database or messaging service.              |
| **Hibernating WebSockets**                     | The browser receives a result when it is saved. Idle sockets stay connected while the object hibernates. SQLite remains the source of truth for recovery.                                                                                                          |
| **React, Vite, TanStack Query, and a reducer** | React matches the preferred frontend. The Cloudflare Vite plugin keeps the API and assets on one origin. TanStack Query handles request state, and a reducer keeps merging by ID explicit and testable.                                                            |

References [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [React and Vite on Workers](https://developers.cloudflare.com/workers/framework-guides/web-apps/react/) · [WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)

#### Why WebSockets, not polling or SSE

- **Polling** is the simplest option, but every poll is a request to the Durable Object even when nothing changed, and a new check waits up to one poll interval to appear. With one check every five minutes, almost every poll would return nothing.
- **Server-sent events (SSE)** fit one-way updates. Durable Objects, though, can [hibernate](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) only as WebSocket servers. An SSE stream is an open response, so the object would stay in memory, and be billed for its duration, for as long as a dashboard is open.
- **Hibernating WebSockets** keep idle dashboards connected without keeping the object in memory, and deliver a saved check at once. The socket only carries notifications. REST stays the source for history, details and catch-up, so an event lost with a broken socket is recovered by the catch-up when the socket is replaced, on its close event or when the heartbeat finds it unresponsive.

## REST and WebSocket contract

Response types are in [`src/shared/checks.ts`](src/shared/checks.ts) and, for latency, [`src/shared/latency.ts`](src/shared/latency.ts).

| Endpoint                 | Purpose                                                                                                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/checks`     | Return summaries newest first by default. Support older pages with `before`, and reconnect catch-up with `after`. Default to 50 rows and cap each page at 100.                  |
| `GET /api/v1/checks/:id` | Return the request JSON, response body and metadata, and error details for one check. Return `404` for an unknown or deleted ID.                                                |
| `GET /api/v1/live`       | Upgrade to a WebSocket and send a `check.created` event containing the saved check summary. Return `426` without an upgrade, and `503` while 100 sockets are connected.         |
| `GET /api/v1/latency`    | Return the latency series of the configured target for the 24 hours ending now. With `demo=spike`, return the synthetic demo series instead. Any other `demo` value gets `400`. |

The detail response has a boolean `responseBodyExpired`. It is `true` when a stored body was removed because of its age, and `responseBody` is then `null`. It is `false` when the body is present or none was ever stored. The recorded content type, size and truncation flag are kept. Summaries, lists and live events do not carry this field.

Summaries carry an ID, opaque cursor, target URL, check time, status, duration and outcome. The list returns `{ items, nextCursor }`. With `after`, items are in ascending save order. `before` and `after` cannot be combined. Date filters are [deferred](#deferred-date-filters), and a request with `from` or `to` gets `400`. `nextCursor` continues in the same direction and is `null` when no more matching checks exist. A cursor keeps working after the check it came from has been deleted.

The latency series is `{ snapshotAt, viewStart, targetUrl, demo, partialHistory, points, nextForecast }`. Each point has the check's ID, time, measured duration, outcome and status, its baseline `{ sampleCount, mean, standardDeviation }`, its forecast `{ value, lower, upper }` or `null`, a `fast` flag and an `alert` with its `reasons` or `null`. Points carry no payloads. `nextForecast` is the forecast for the next five-minute boundary in UTC. `demo` is `true` only for `demo=spike`. The fields are defined in [Latency analysis](#latency-analysis-option-a).

Errors are `{ "error": { "code", "message" } }`: `400` for invalid input, `404` for a missing check, `426` for a live request that is not an upgrade, `503` for a live request beyond the connection limit, and `500` for an unexpected failure.

A text `ping` on the socket is answered with `pong` without waking a hibernating object. Any other message closes the socket with code `1008`. At most 100 sockets can be connected at once, and further upgrades are refused with the code `too_many_connections`. The socket is read-only, takes no credentials, and carries only data the list route already serves, so it does not check `Origin`. A failed delivery is logged and does not affect the saved row.

### Deferred: date filters

V1 has no `from` or `to` filters. Pages are ordered by save order, while a date range matches on check time, so a filtered request could scan and sort every matching row to return one page. The dashboard does not use date filters, so they wait for a design that keeps reads bounded.

## Latency analysis (Option A)

The optional enhancement adds rolling latency statistics, a simple forecast, alerts and a chart. It reads the same saved checks as the history. Nothing new is stored. The analysis is in [`src/worker/analytics/latency.ts`](src/worker/analytics/latency.ts) and the series route in [`src/worker/routes/latency.ts`](src/worker/routes/latency.ts).

### Rolling baseline

Each check is compared with the successful checks of the same target saved in the **60 minutes strictly before it**. The window includes its lower bound and leaves out the check itself and any check saved at the same time. The baseline is the mean and the sample standard deviation (n − 1) of their durations. Failed checks are not part of it.

- **Why one hour.** At five-minute intervals an hour holds at most about 12 successes. It adapts within an hour to a new normal, such as a slower upstream region, and it is ready soon after the monitor starts.
- **The 24-hour alternative.** A 24-hour window would give a steadier mean and deviation and would smooth out daily cycles. A fully warm 24-hour line for the whole 24-hour view needs about 48 hours of data, and it reacts slowly to a lasting change.
- **The cost of one hour.** With 12 or fewer samples, the standard deviation is noisy. A quiet hour can give a small deviation, which is why slow alerts also need a 50 ms margin.
- **Outliers.** The mean and standard deviation are sensitive to outliers. One spike raises both and widens the band for about an hour, until it leaves the window. Checks in that hour are then less likely to alert. The median and the median absolute deviation (MAD) would resist this better and suit skewed latency. They are a [future improvement](#future-improvements).

**Warm-up.** A check has no baseline or forecast until the target has at least one hour of observed history before it, and that hour holds at least six successful checks. Until then `mean`, `standardDeviation` and `forecast` are `null`, and `sampleCount` still counts the successes. The dashboard says that the chart is warming up.

**Lookback and cost.** The route reads 26 hours of metadata, the 24-hour view and two hours before it, so that checks at the left edge of the view have a baseline and a band of their own. The earlier checks feed the statistics and are not returned. One indexed query reads the ID, time, duration, status and outcome, with no payloads, newest first, capped at 400 rows. 26 hours of five-minute checks is 312 rows. The Worker tests check the SQLite query plan: it walks `checks_checked_at_idx` without a sort and stops after 401 rows of the target. The walk is by time only, so it also visits the checks of other targets saved in the same 26 hours. A second query looks back over at most 400 checks before the lookback to find whether the target has an earlier check.

Each request to the route costs one Durable Object call with these two bounded reads, then an analysis that replays each point against the checks in its hour. Like `/api/v1/checks`, the route is public, unauthenticated and not cached. The live series sends no `Cache-Control`, because a cached response would defeat the live refresh. Caching and rate limiting are [future improvements](#future-improvements).

**`partialHistory`** is `true` when the analysis near the start of the view may be missing earlier checks: either the read reached its cap, or the saved history does not reach back to the start of the lookback. Points near the start then warm up later, or their band rests on fewer errors. The dashboard shows a note.

### Forecast and estimated prediction band

The forecast is [simple exponential smoothing](https://otexts.com/fpp3/ses.html) with α = 0.3 over the successful checks in the same trailing hour as the baseline. It is seeded with the oldest of them and smoothed through the rest in order. Every forecast uses strictly earlier data, so a check never sees itself, and adding later checks never changes an earlier point.

The band is the forecast ± 2 × the root mean squared error (RMSE) of earlier forecasts. It needs at least six successful checks in the hour with a forecast of their own, and is `null` until then. The lower bound is never below 0.

This is an estimated [prediction band](https://otexts.com/fpp3/prediction-intervals.html): it describes where the next single check may fall. It is not a confidence interval for the mean, which would be much narrower. It promises no coverage percentage, because its errors come from at most an hour of checks and latency has a long right tail.

**Forecast comparison.** A deterministic fixture in [`tests/worker/latency.test.ts`](tests/worker/latency.test.ts), “forecast against the last observation”, compares the forecast with simply repeating the last check. It has 36 successes every five minutes: 120 ms with a repeating noise pattern, a +480 ms spike at index 18, and a level shift to 160 ms from index 24. Over the 24 checks that have a forecast:

| Method                         | RMSE      | Mean absolute error |
| ------------------------------ | --------- | ------------------- |
| Exponential smoothing, α = 0.3 | 102.99 ms | 45.43 ms            |
| Last observation               | 133.01 ms | 56.04 ms            |

Smoothing has the lower error because one spike does not become the next forecast in full. It is one fixture, not a general claim.

**Why α = 0.3.** It is a common starting value and was not tuned on this data. It gives the latest check 30% of the weight and the five checks before it most of the rest, so the forecast absorbs about 83% of a lasting change after five checks, while one spike moves it by only 30% of the jump. The fixture above is the only comparison made. Tuning α needs more history.

### Alert rules

Each check has at most one alert, with one or more reasons:

- **`failure`**: any outcome other than success, including during warm-up. The outcome, HTTP status when present, and elapsed time are shown with it.
- **`above_mean`**: a success slower than mean + 3 × standard deviation, and at least 50 ms above the mean.
- **`above_forecast`**: a success above the upper band, and at least 50 ms above the forecast.

A success below the lower band is marked **fast**. It is shown, but it is not an alert. The rules use the measured duration, never a value capped for display.

**Why 3 standard deviations and 50 ms.** Three standard deviations is a conventional threshold for an outlier and was not tuned on this data. If latency were normally distributed, about 0.13% of successes would exceed it. Latency has a long right tail and the hourly sample is small, so the real rate is higher. The 0.13% applies to `above_mean` only; `above_forecast` uses the upper band, forecast + 2 × RMSE. Separately, a quiet hour can give a very small deviation or forecast error, so both slow rules also require at least 50 ms above the mean or the forecast.

The dashboard derives alerts from the current rules each time it reads the series. Changing a threshold therefore changes the markers of past checks too. The logs below record the rules that were active when each check ran.

### Alert logs

After the scheduled check is saved and broadcast, the Worker reads up to two hours of the target’s metadata through the Durable Object and evaluates the new check, selected by its saved ID, with the same rules. A failed or slow check logs one warning:

```json
{
  "event": "latency.alert",
  "checkId": 25,
  "checkedAt": "2026-01-03T12:00:00.000Z",
  "targetUrl": "https://target.test/anything",
  "outcome": "success",
  "statusCode": 200,
  "durationMs": 300,
  "reasons": ["above_mean", "above_forecast"],
  "baseline": { "sampleCount": 12, "mean": 35, "standardDeviation": 5.22 },
  "forecast": { "value": 35.8, "lower": 24.2, "upper": 47.4 }
}
```

This example comes from a test fixture, with values rounded here. The target is redacted as in `check.saved`. Normal and fast successes log nothing, and a failed save logs `check.failed` and no alert. If the read or the analysis fails, the Worker logs `latency.alert_failed` with the check ID and the error name only. The saved row, the live event, retention and the reported result of the invocation are unaffected. The code is in [`src/worker/analytics/latency-alerts.ts`](src/worker/analytics/latency-alerts.ts).

### The chart

The chart is drawn with [Recharts](https://recharts.github.io/en-US/api/Area/) and loads separately, so the history does not wait for it.

**Why Recharts.** Its range `Area` draws the prediction band directly, and it provides responsive sizing, axes and tooltips as React components. A hand-drawn SVG chart would add less code to the bundle, but would need its own scales, tooltips and resizing, each built and tested. Only the plot is in the separate chunk: the alert list and the data table are not, so they work even if the plot is slow or fails to load.

- It shows the measured latency, the rolling mean, the forecast made before each check, the estimated prediction band as a shaded area, and the forecast for the next check with its band.
- Slow alerts and fast checks have their own markers. Failed checks are in a strip under the chart, aligned to the same time axis, with the outcome, HTTP status and elapsed time in their tooltip.
- The latency line breaks at failed checks; every line breaks at missing runs, a gap of more than 7.5 minutes.
- The latency axis is linear. With at least 20 successful checks in view, it ends at the larger of 250 ms and 1.25 × the nearest-rank 95th percentile of their durations. With fewer, it shows the full range, at least 250 ms. A success above the scale is drawn at the top edge with a triangle, and its exact latency is in the tooltip and the data table. Notes under the chart say when the band, mean or forecast goes above the scale.
- Forecasts and alerts always use raw values. The check’s five-second timeout is unchanged, so a timeout is recorded at about 5000 ms in the failure strip.
- The chart itself is hidden from assistive technology. Its caption explains what it shows, and a **Chart data as a table** disclosure lists every check, the next forecast and each missing interval. The alert list and the table can be reached and scrolled by keyboard. New alerts are announced in a polite live region.
- The chart refreshes after a live event brings a check it has not seen, and once after a reconnect’s catch-up. A request in flight is cancelled, an older snapshot never replaces a newer one, and a failed refresh keeps the last chart with a **Try again** button.

### Reviewer walkthrough

A healthy endpoint rarely spikes, so alerts are reproduced with fixtures and a demo.

1. **Deterministic fixtures.** Run:

   ```sh
   npm run test -- --project worker tests/worker/latency.test.ts tests/worker/latency-api.test.ts tests/worker/latency-alerts.test.ts
   npm run test -- --project web tests/web/LatencyChart.test.tsx tests/web/LatencyPanel.test.tsx
   ```

   The Worker tests replay fixed series in local `workerd`. They cover warm-up, the exact window cutoff, equal timestamps, zero variance, both band edges and the 50 ms margin, a slow spike that alerts with both reasons, a timeout and an HTTP 503 that alert during warm-up, recovery to normal checks without alerts, a fast check without an alert, and the forecast comparison above. The alert-log tests run the scheduled handler and check one `latency.alert` per failed or slow check, none for normal or fast checks, and that a failed analysis keeps the save, broadcast and cleanup. The web tests render the chart and panel in `jsdom`: a spike above the scale with its exact value, failures with outcome and status, a fast marker, gaps, live refresh and reconnect.

2. **Demo.** Open <https://http-monitor.toheed-asghar.workers.dev/?demo=spike> on the live deployment, or `/?demo=spike` on the local dev or preview server. It needs no saved checks. The chart is labelled as demo data and has a **Return to live data** link. It shows a synthetic target, `https://demo.invalid/latency-spike`, with checks every five minutes up to the last five-minute boundary in UTC: a normal cycle around 120 ms, a 900 ms success that alerts with both slow reasons, a 5 s timeout and an HTTP 503 in the failure strip, recovery, and a 60 ms fast check about 20 minutes before the end. The demo series comes from `GET /api/v1/latency?demo=spike`. It runs through the same analyzer, does not read or write storage, logs no alerts, and does not change when a live check arrives.

3. **Live refresh.** Open the dashboard without `demo` and wait for the next scheduled check, or invoke the scheduled handler locally. The new row appears in the history, and the chart refreshes with a new point. To check recovery, go offline in Chrome DevTools across a scheduled run and come back. The history adds the missed check once, and the chart refreshes once.

The fixtures and the local demo are local evidence. What has been checked in production is listed under [production verification](#production-verification).

## Data retention

Response bodies are useful for diagnosing recent failures, but they account for most of the storage. We keep bodies for seven days and keep check records for ninety days so the dashboard can still show longer-term latency and failure history. At the default five-minute cadence and 64 KiB response cap, seven days of response bodies is about 126 MiB before record and index overhead. Cleanup runs daily in bounded batches, so expiration is applied on the next cleanup pass.

- The 126 MiB is a figure from the cap, 7 × 288 × 64 KiB, and not a measurement. It changes with `BODY_CAP_BYTES` and the schedule.
- A body is removed once its check is **older than** 7 days, and a record once it is older than 90 days. A row exactly that old is kept.
- Removing a body keeps the ID, check time, request JSON, outcome, status, duration, error and response metadata. Deleted IDs are not reused.
- Cleanup follows the save in the scheduled handler, and runs even if the check or the save failed. It works once per UTC day. One invocation deletes at most 500 records and visits at most 500 more for body removal. While a backlog remains, each later invocation continues. Because the pass is daily, data can outlive its window by about a day.
- It logs `retention.applied` with counts when it removes something, and `retention.failed` if it fails. A failure does not affect saving or live updates.

The cleanup code is in [`src/worker/storage/retention.ts`](src/worker/storage/retention.ts). To remove bodies, it walks the existing `checked_at_ms` index from a stored `(checked_at_ms, id)` position. This keeps the rows read per invocation bounded, without a second index and without revisiting expired rows. It assumes that checks are saved with their current time, so that none appears behind the position.

## Database schema

The migrations are in [`src/worker/storage/migrations.ts`](src/worker/storage/migrations.ts). The table stores one row per completed attempt, including failures before an HTTP response. IDs record save order for stable cursor pagination. Cleanup uses the timestamp index, which is also there for the deferred date filters and later latency analysis. The Durable Object applies pending migrations when it starts and records their versions in `_sql_schema_migrations`. Migration 2 adds the `response_body_expired` column and leaves existing rows in place, marked as not expired.

<details>
<summary>SQLite schema</summary>

```sql
CREATE TABLE checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_url TEXT NOT NULL,
    checked_at_ms INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    status_code INTEGER CHECK (status_code BETWEEN 100 AND 599),
    outcome TEXT NOT NULL,
    request_json TEXT NOT NULL CHECK (json_valid(request_json)),
    response_body TEXT,
    response_content_type TEXT,
    response_size_bytes INTEGER CHECK (response_size_bytes >= 0),
    response_truncated INTEGER NOT NULL DEFAULT 0
        CHECK (response_truncated IN (0, 1)),
    error_message TEXT,
    CHECK (
        (outcome = 'success' AND status_code IS NOT NULL
            AND status_code BETWEEN 200 AND 299)
        OR (outcome = 'http_error' AND status_code IS NOT NULL
            AND status_code NOT BETWEEN 200 AND 299)
        OR (outcome IN ('timeout', 'network_error') AND status_code IS NULL
            AND error_message IS NOT NULL)
        OR (outcome = 'response_read_error' AND status_code IS NOT NULL
            AND error_message IS NOT NULL)
    )
) STRICT;
CREATE INDEX checks_checked_at_idx ON checks (checked_at_ms);

-- Migration 2
ALTER TABLE checks ADD COLUMN response_body_expired INTEGER NOT NULL
    DEFAULT 0 CHECK (response_body_expired IN (0, 1));
```

</details>

## Testing and CI

The **monitoring service** is the core component selected for comprehensive testing. It decides how to classify and record each request, so a bug there directly affects the accuracy of the dashboard. Its tests use local fixtures, a controlled clock and an abort signal, independently of the public upstream service.

| Layer                              | What the tests cover                                                                                                                                                                                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Monitoring service**             | The randomized JSON POST, duration, successful and non-2xx responses, timeouts, network failures, body-read failures, streaming truncation and configuration validation.                                                                                                       |
| **Worker and storage integration** | In local `workerd`: schema constraints, the scheduled handler, history and detail routes, cursor pagination and its read cost, save-before-broadcast, the live socket, and retention cutoffs, batches and failures.                                                            |
| **Latency analysis**               | Baseline windows and warm-up, equal timestamps, the forecast and band, alert rules and margins, the forecast comparison, the latency route, its query plan and row cap, the demo series, and scheduled alert logs.                                                             |
| **React and live logic**           | In `jsdom`: merging, multi-page catch-up with a concurrent event, failed catch-up, heartbeat, backoff and cleanup, table, details, expired and deleted checks, loading, empty and error states, focus, and the latency chart, its scale, markers, data table and live refresh. |

`npm run test -- --coverage` runs both projects and writes one Istanbul report to the terminal and to `coverage/`. Line and branch coverage of `src/worker/monitor/` must be at least 90%. Other code is reported without a threshold. On 2026-12-11, at `b8792a2` (the source is unchanged since), the monitor had 100% line and branch coverage, and the whole project 98.7% of lines and 93.0% of branches, across 422 tests. CI writes the current figures to each run's job summary.

Some tests inject failures on purpose, so a passing run prints a few error lines from `workerd`. These are expected:

- `Uncaught (in promise) … injected: SQLITE_CONSTRAINT`, from the test in [`tests/worker/retention-recovery.test.ts`](tests/worker/retention-recovery.test.ts) that makes cleanup fail partway and checks that saving and broadcasting continue.
- `disconnected: other end of WebSocketPipe was destroyed`, from the tests in [`tests/worker/latency-alerts.test.ts`](tests/worker/latency-alerts.test.ts) and [`tests/worker/retention-recovery.test.ts`](tests/worker/retention-recovery.test.ts) that close their live socket as they finish, without waiting for the close handshake.

The run passes when Vitest reports every test passed and the coverage gate holds.

The GitHub Actions [quality job](.github/workflows/ci.yml) runs on pull requests and on pushes to `main`. It installs the locked dependencies, lints, checks formatting, generates Worker types, typechecks, tests with coverage, builds and validates the bundle with `wrangler deploy --dry-run`. The coverage table goes to the job summary and the HTML report is uploaded as an artifact. [Cloudflare Vitest coverage compatibility](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/)

## Manual verification

Run these against a local server. What has been checked on the live URL is listed under [production verification](#production-verification).

1. **Live updates.** With the dashboard open and showing “Live updates connected.”, invoke the scheduled handler. The row appears without a refresh and is still there after a reload.
2. **Details.** Tab to a row’s **Details** button, press Enter, and Tab into the request and response.
3. **Disconnect and catch-up in the browser.** In Chrome DevTools, set the Network panel to **Offline**. Within about 40 seconds the dashboard shows that it is reconnecting, with its rows still visible. Invoke the handler a few times, then switch Offline off. Each new check appears exactly once.
4. **Server restart.** Run `npm run build` and `npm run preview`, and open the printed URL (the scheduled handler is at the same path on that port). Stop the server, start it again, and invoke the handler right away. The open page reconnects and shows every check once. Use `preview` here, because the dev server reloads the page after a restart.
5. **More than one catch-up page.** A page holds 50 checks, so save more than 50 while the browser is offline. Point the checker at a local server first, to spare the public one. Any HTTP response is saved, but a 2xx response gives `success` rows. For example, save this as `echo.mjs` outside the project and run it with `node echo.mjs`:

   ```js
   import { createServer } from 'node:http'
   createServer((req, res) => {
     req.resume()
     req.on('end', () => {
       res.writeHead(200, { 'content-type': 'application/json' })
       res.end('{"ok":true}')
     })
   }).listen(8099, '127.0.0.1')
   ```

   Set `TARGET_URL=http://127.0.0.1:8099/anything` in `.dev.vars`, replacing any existing `TARGET_URL` line, and restart `npm run dev`. A local target is fine here, because this history stays on your machine. The deployed target must still be public. Set the browser offline as in step 3, and wait until the dashboard shows that it is reconnecting. Then run:

   ```sh
   for i in $(seq 55); do curl -s -o /dev/null 'http://localhost:5173/cdn-cgi/local/scheduled?format=json'; done
   ```

   Switch Offline off. Catch-up reads two pages (50 + 5), and each of the 55 checks appears exactly once. Restore the previous `TARGET_URL` afterwards. Rows for the local target stay in the local history until `.wrangler/` is deleted.

## Deployment

The app runs on **Cloudflare Workers on the free tier** at <https://http-monitor.toheed-asghar.workers.dev>. Wrangler uses the built Vite artifacts, and the committed configuration declares the `*/5 * * * *` Cron trigger (UTC), the Durable Object binding and observability.

The Cloudflare Vite plugin is pinned to 1.x for this `wrangler.jsonc` workflow. The SQLite Durable Object uses an `exports` declaration, which is required on every deploy after the first and does not support `wrangler versions upload` or gradual deployments. Application SQL migrations manage the tables inside the object. [Cloudflare Vite deployment guide](https://developers.cloudflare.com/workers/vite-plugin/get-started/) · [Durable Object lifecycle constraints](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/#constraints-and-limitations)

### Manual deployment

The first deployment was made manually with Wrangler. To deploy manually, run this from a clean checkout of the commit to release:

```sh
npm ci
npx wrangler login
npm run build
npx wrangler deploy
```

### GitHub Actions deployment

The `deploy` job in [the workflow](.github/workflows/ci.yml) runs only for a push to `main`, after the quality job passes. It first succeeded for [PR #7](https://github.com/ToheedAsghar/http-monitor/pull/7), merged to `main` at `4d8f903`: both `quality` and `deploy` passed in [GitHub Actions run 48761032312](https://github.com/ToheedAsghar/http-monitor/actions/runs/48761032312).

- It deploys the build output that the quality job tested and uploaded, with the Wrangler version pinned in the lockfile. It does not build again.
- It needs two repository secrets, added under **Settings > Secrets and variables > Actions**: `CLOUDFLARE_API_TOKEN`, an API token allowed to deploy Workers (Cloudflare’s “Edit Cloudflare Workers” template), and `CLOUDFLARE_ACCOUNT_ID`.
- If either secret is missing, the job fails and names it. Nothing is deployed. After adding the secrets, use **Re-run failed jobs**. The build output is kept for 30 days.
- Just before deploying, it checks that its commit is still the head of `main`. A superseded commit is skipped with a notice and the job succeeds. If the head cannot be read, the job fails without deploying.
- One production deploy runs at a time, and a running one is not canceled. GitHub keeps only one pending deploy per concurrency group, so with several overlapping runs the deploy for the head of `main` can be canceled; to recover, use **Re-run** on that run’s deploy job.

To undo a release, revert the commit on `main`, so the reverted code is tested and deployed in the same way. Saved checks stay in the Durable Object, and SQL migrations are not reversed. Migration 2 only adds a column, so the earlier code can still read and insert. Bodies and records that cleanup has removed do not come back.

### Production verification

**First Cron check** (verified by the project owner after the manual deployment): the first real scheduled check got HTTP 200 from httpbin in 335 ms, arrived over the secure WebSocket, and was available through the history and detail APIs.

**Read-only checks on 2026-12-11, 08:57 to 09:00 UTC**, made with a script, not a browser:

- `GET /` returned the dashboard HTML, and its script and stylesheet loaded. Their file names matched a local build of `main` at `cb97881`.
- `GET /api/v1/checks` returned three rows, all HTTP 200 successes at 08:45, 08:50 and 08:55, with `nextCursor` `null`. The oldest had a duration of 335 ms.
- `GET /api/v1/checks/3` returned the request JSON and response body.
- An unknown check ID and an unknown API route returned `404`, a `from` filter returned `400`, and `/api/v1/live` without an upgrade returned `426`.
- A WebSocket client connected to `wss://http-monitor.toheed-asghar.workers.dev/api/v1/live` and had `ping` answered with `pong`. At 09:00:24 UTC it received `check.created` for the next scheduled run (ID 4, HTTP 200, 104 ms). The detail and list routes then returned that check.

**After the first automated deployment** on 2026-12-11:

- The dashboard URL returned HTTP 200.
- The secure WebSocket answered a heartbeat.
- The scheduled check at 10:15 UTC got HTTP 200 from httpbin, and was retrievable through the history, detail and cursor catch-up APIs.

**In a browser on 2026-12-11, 15:15 to 15:46 UTC**, against the release of `main` at `315e757` deployed by [GitHub Actions run 48782360629](https://github.com/ToheedAsghar/http-monitor/actions/runs/48782360629). The checks ran in Chromium 160 under browser automation. Only genuine scheduled runs were used, and nothing was triggered or written.

- **Live row and reload.** The dashboard showed “Live updates connected.” at 15:15:08 with checks up to ID 78. The scheduled check at 15:15:24 (ID 79, HTTP 200, 357 ms) arrived as `check.created` over the WebSocket, and its row was visible by 15:15:26 without a page navigation. After a reload, ID 79 was still at the top and the 50 rows had no duplicates.
- **Disconnect across a scheduled run**, from 15:44 to 15:46 UTC:
  - **Offline.** At 15:44:37, with ID 84 the newest row, the browser was set offline with Chromium’s network emulation, and the test closed the page’s WebSocket connection to the Worker. Until the network came back, the test refused every new socket. The Worker logged the socket close at 15:44:37 and accepted no new socket from the page until 15:46:16. The page showed “Reconnecting to live updates…” and kept its 50 rows.
  - **Missed run.** The scheduled check at 15:45:24 (ID 85, HTTP 200, 311 ms) was saved while the page was offline, and it was not shown.
  - **Reconnect.** The network came back at 15:46:15, and the page was connected again within a second. Its catch-up request from the cursor for ID 84 returned exactly one check, ID 85. No `check.created` frame for ID 85 reached the page, so catch-up was the only way it could arrive.
  - **Result.** ID 85 appeared exactly once among the 51 rows, and it was still there after a reload.
- **Scheduled log events.** `wrangler tail http-monitor --format json` streams the Worker’s logs live and read-only. It showed the `*/5 * * * *` scheduled invocations logging `check.saved` for IDs 79, 80, 81 and 85, with the same outcomes as the saved rows. For example, ID 80 at 15:20:24 got HTTP 200 in 39 ms.

**Option A in production on 2026-12-11, 18:00 to 18:11 UTC.** The quality and deploy jobs passed for main merge commit `43bcebe3e5867f4f98e1f331145d2f1c3ab461ee` in [GitHub Actions run 48842035579](https://github.com/ToheedAsghar/http-monitor/actions/runs/48842035579). The active Cloudflare deployment, created at 17:59:08 UTC, served version `9bcc5427-d00e-459c-a130-16a66b65563a` to 100% of traffic when read at 18:02 and 18:11 UTC. Playwright drove headless Chromium 160.0.8195.19 against the deployed dashboard. Only genuine scheduled runs were used, and nothing was triggered or written.

- Scheduled check **113** started at **18:05:24.241 UTC** and returned HTTP 200 in 44 ms. Its `check.created` WebSocket frame arrived at 18:05:24.576. The chart and history showed the check by 18:05:25.889 without navigation, and both still showed it after a reload, confirmed at 18:05:28.190.
- The test took Chromium offline with its network emulation, closed the page’s production WebSocket through Playwright’s WebSocket routing, and refused new sockets until the network returned. By 18:05:29.255, with 113 as the newest check, the page showed “Reconnecting to live updates…”. An independent REST read found check **114** while Chromium was offline. It started at **18:10:24.268 UTC** and returned HTTP 200 in 92 ms. At that point it was in neither the history nor the chart, and the chart had not refreshed since going offline.
- The network came back at 18:10:28.502, and the page showed “Live updates connected.” again. Its history request with the `after` cursor for 113 returned only 114 at 18:10:29.299. No `check.created` frame for 114 reached the page, so it arrived through that REST catch-up. The chart received one latency response after reconnecting, and by 18:10:30.009 check 114 appeared exactly once in both the history and the chart’s data table, without a page navigation.
- At a 375 px viewport, `/?demo=spike` was labelled as synthetic and showed the exact **900 ms** latency of the spike drawn at the top edge of the chart, in the tooltip and the data table. **Return to live data** restored the production chart with check 114.
- The Wrangler live tail showed `check.saved` for both IDs from the `*/5 * * * *` Cron trigger.

**Production alert log on 2026-12-11, 19:14 to 19:21 UTC.** Version `98870367-598c-478d-9f8f-1fce736be4d6` was deployed for main merge commit `79789c6` by [GitHub Actions run 48855580623](https://github.com/ToheedAsghar/http-monitor/actions/runs/48855580623). `wrangler tail http-monitor --format json` was streaming its logs read-only. Nothing was triggered.

- Scheduled check **127** at 19:15 UTC returned HTTP 200 in 286 ms. It logged `check.saved` and no alert.
- Scheduled check **128** started at **19:20:24.199 UTC** and returned HTTP 200 in **718 ms**, a naturally slow response from httpbin. The invocation logged `check.saved`, then `latency.alert` with reasons `above_mean` and `above_forecast`. The baseline had 12 successful checks, with a mean of 236.1 ms and a standard deviation of 118.6 ms, so the mean rule’s limit was 592.0 ms. The forecast was 278.1 ms, with an estimated band of 23.2 to 533.0 ms. The logged baseline, forecast and reasons matched the point for check 128 in `GET /api/v1/latency`.
- The 24-hour series also marks six earlier slow successes (IDs 40, 55, 68, 95, 107 and 111) under the current rules. They were saved before alert logging was deployed at 17:59 UTC, so they have no `latency.alert` log.

**Persisted `check.saved` in Cloudflare Observability on 2026-12-11 at 19:25 UTC.** The event was read in the Workers Logs dashboard, because a query through the Observability API returned HTTP 403 with the available credentials. Check 129 started at 19:25:24.280 UTC in the scheduled run of the `*/5 * * * *` trigger on version `98870367-598c-478d-9f8f-1fce736be4d6`. The same trace holds the `MonitorObject` `saveCheck` RPC event, logged at 19:25:24.715 UTC with outcome `ok` and 172 ms wall time, and the `check.saved` event, logged at 19:25:24.798 UTC: check 129, `success`, status 200 and 320 ms, with target `https://httpbin.org/anything`. The Worker logs `check.saved` only after `saveCheck` returns. `GET /api/v1/checks/129` returned the same ID, status, duration and outcome.

## Assumptions and trade-offs

- V1 monitors one deployment-configured endpoint. The browser cannot supply another target or start a check.
- Request bodies contain synthetic JSON. A timeout before headers has no HTTP status. If headers arrived before a body-read failure, the result keeps the upstream status.
- Response bodies have a byte cap to bound storage and detail payloads. The total size is recorded when measured, and the details say when the stored body is truncated.
- Logs for check, storage and delivery failures leave out request and response bodies.
- The dashboard has no authentication. It exposes only read routes.
- One Durable Object is enough for the expected volume and keeps storage and fan-out together. Cron, SQLite bindings and hibernation depend on Cloudflare.
- Catch-up re-reads rows already received live, in exchange for never skipping one.

## Future improvements

- **Operations:** Alert on missed or failing scheduled runs, and check the live URL after each automated deploy.
- **Robust latency statistics:** Use the median and MAD for the baseline, so that one spike does not widen the band for an hour, and consider a 24-hour or time-of-day baseline once there is enough history.
- **Read route limits:** Cache or rate-limit the public read routes, `/api/v1/checks` and `/api/v1/latency`, so that heavy traffic cannot keep the Durable Object busy. A cache must not hold the live latency series past the next saved check.
- **Alert delivery:** Send `latency.alert` to a notification channel, with deduplication across consecutive failures. Alerts are logs only today.
- **Time-range browsing:** Add date filters whose reads stay bounded, and use them in the dashboard.
- **More endpoints:** Move to one Durable Object per monitor if load or isolation requires it, with a shared read model for summaries.
