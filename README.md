# HTTP Monitor

Techmanion full-stack take-home assessment. A Cloudflare Worker checks `https://httpbin.org/anything` every five minutes with a fresh randomized JSON payload and saves each result. A React dashboard shows the results as they are saved, lets reviewers inspect the request and response, and recovers rows missed while the browser was disconnected.

**Live demo:** <https://http-monitor.toheed-asghar.workers.dev> · **Source:** [GitHub repository](https://github.com/ToheedAsghar/http-monitor) · **Schema:** [SQL migrations](src/worker/storage/migrations.ts)

**Current status:** The monitor and dashboard are deployed on Cloudflare Workers. The first deployment was made manually with Wrangler. Automated deployment from GitHub Actions first succeeded on `main` on 2026-12-11. See [Deployment](#deployment) and [what has been verified](#production-verification).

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

| Path                  | Contents                                                       |
| --------------------- | -------------------------------------------------------------- |
| `src/worker/monitor/` | The checker and its configuration, in plain TypeScript         |
| `src/worker/storage/` | Durable Object, queries, cursors, retention and SQL migrations |
| `src/worker/routes/`  | REST and WebSocket routes                                      |
| `src/shared/`         | Response and event types used by both sides                    |
| `src/web/`            | Dashboard, API client, live connection logic and reducer       |
| `tests/`              | Tests for the `workerd` and `jsdom` environments               |

### Dashboard

A responsive table shows each check’s time in the viewer’s time zone, its outcome and HTTP status, and its duration. Each row has a keyboard-accessible **Details** button that loads the request JSON, response body, metadata and error. Payloads are rendered as text only. If retention has removed the body, the panel says “Response body expired”. If the whole record has been deleted since the row was loaded, it says that the check is no longer in the history, with no retry. **Load older** pages back through history. Loading, empty, error and reconnecting states are shown, and rows stay on screen while reconnecting.

### State management

- **TanStack Query** handles the REST requests the user sees: the first history page, row details and older pages. Interval refetching and refetch on focus or reconnect are off for the list, so that the live connection alone coordinates catch-up.
- **A reducer** ([`merge-checks.ts`](src/web/merge-checks.ts)) owns the rendered list. History pages, older pages, catch-up pages and live events all merge into it by saved ID, newest saved first.
- **The live controller** ([`live-checks.ts`](src/web/live-checks.ts)), plain TypeScript without React, owns the socket, the heartbeat, retries and the sync cursor.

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

## REST and WebSocket contract

Response types are in [`src/shared/checks.ts`](src/shared/checks.ts).

| Endpoint                 | Purpose                                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/checks`     | Return summaries newest first by default. Support older pages with `before`, and reconnect catch-up with `after`. Default to 50 rows and cap each page at 100.          |
| `GET /api/v1/checks/:id` | Return the request JSON, response body and metadata, and error details for one check. Return `404` for an unknown or deleted ID.                                        |
| `GET /api/v1/live`       | Upgrade to a WebSocket and send a `check.created` event containing the saved check summary. Return `426` without an upgrade, and `503` while 100 sockets are connected. |

The detail response has a boolean `responseBodyExpired`. It is `true` when a stored body was removed because of its age, and `responseBody` is then `null`. It is `false` when the body is present or none was ever stored. The recorded content type, size and truncation flag are kept. Summaries, lists and live events do not carry this field.

Summaries carry an ID, opaque cursor, target URL, check time, status, duration and outcome. The list returns `{ items, nextCursor }`. With `after`, items are in ascending save order. `before` and `after` cannot be combined. Date filters are [deferred](#deferred-date-filters), and a request with `from` or `to` gets `400`. `nextCursor` continues in the same direction and is `null` when no more matching checks exist. A cursor keeps working after the check it came from has been deleted.

Errors are `{ "error": { "code", "message" } }`: `400` for invalid input, `404` for a missing check, `426` for a live request that is not an upgrade, `503` for a live request beyond the connection limit, and `500` for an unexpected failure.

A text `ping` on the socket is answered with `pong` without waking a hibernating object. Any other message closes the socket with code `1008`. At most 100 sockets can be connected at once, and further upgrades are refused with the code `too_many_connections`. The socket is read-only, takes no credentials, and carries only data the list route already serves, so it does not check `Origin`. A failed delivery is logged and does not affect the saved row.

### Deferred: date filters

V1 has no `from` or `to` filters. Pages are ordered by save order, while a date range matches on check time, so a filtered request could scan and sort every matching row to return one page. The dashboard does not use date filters, so they wait for a design that keeps reads bounded.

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

| Layer                              | What the tests cover                                                                                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Monitoring service**             | The randomized JSON POST, duration, successful and non-2xx responses, timeouts, network failures, body-read failures, streaming truncation and configuration validation.                                            |
| **Worker and storage integration** | In local `workerd`: schema constraints, the scheduled handler, history and detail routes, cursor pagination and its read cost, save-before-broadcast, the live socket, and retention cutoffs, batches and failures. |
| **React and live logic**           | In `jsdom`: merging, multi-page catch-up with a concurrent event, failed catch-up, heartbeat, backoff and cleanup, table, details, expired and deleted checks, loading, empty and error states, and focus.          |

`npm run test -- --coverage` runs both projects and writes one Istanbul report to the terminal and to `coverage/`. Line and branch coverage of `src/worker/monitor/` must be at least 90%. Other code is reported without a threshold.

The GitHub Actions [quality job](.github/workflows/ci.yml) runs on pull requests and on pushes to `main`. It installs the locked dependencies, lints, checks formatting, generates Worker types, typechecks, tests with coverage, builds and validates the bundle with `wrangler deploy --dry-run`. The coverage table goes to the job summary and the HTML report is uploaded as an artifact. [Cloudflare Vitest coverage compatibility](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/)

## Manual verification

Run these against a local server. What has been checked on the live URL is listed under [production verification](#production-verification).

1. **Live updates.** With the dashboard open and showing “Live updates connected.”, invoke the scheduled handler. The row appears without a refresh and is still there after a reload.
2. **Details.** Tab to a row’s **Details** button, press Enter, and Tab into the request and response.
3. **Disconnect and catch-up in the browser.** In Chrome DevTools, set the Network panel to **Offline**. Within about 40 seconds the dashboard shows that it is reconnecting, with its rows still visible. Invoke the handler a few times, then switch Offline off. Each new check appears exactly once.
4. **Server restart.** Run `npm run build` and `npm run preview`, and open the printed URL (the scheduled handler is at the same path on that port). Stop the server, start it again, and invoke the handler right away. The open page reconnects and shows every check once. Use `preview` here, because the dev server reloads the page after a restart.
5. **More than one catch-up page.** Invoke the handler more than 50 times while offline, preferably with `TARGET_URL` pointing at a local server to spare the public one.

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

**Still pending.** Find a scheduled `check.saved` event in the Worker’s persisted logs in Cloudflare Observability, for example `checkId` 79 at 15:15:24 UTC on 2026-12-11. The live tail above shows the same log line, but it does not read the Observability store. This check needs the Cloudflare dashboard, or an API token with read access to Workers Observability.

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
- **Optional assessment enhancement:** Consider rolling latency statistics, anomaly markers, a simple forecast and alerts once the core is verified. V1 includes no optional enhancement.
- **Time-range browsing:** Add date filters whose reads stay bounded, and use them in the dashboard.
- **More endpoints:** Move to one Durable Object per monitor if load or isolation requires it, with a shared read model for summaries.
