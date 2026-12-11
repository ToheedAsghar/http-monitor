# HTTP Monitor

Techmanion full-stack take-home assessment. The goal is a dashboard that checks `https://httpbin.org/anything` every five minutes, sends fresh randomized JSON with each request, and shows saved results live. Reviewers can inspect past responses and recover missed rows after a browser disconnect.

**Current status:** The React shell and Cloudflare Worker configuration are in place. Scheduled invocations check the target and save each result to SQLite, the REST API serves history and check details, and `/api/v1/live` broadcasts each saved check. The history view, the dashboard's live updates, and the automated CI and deployment workflow are pending.

**Source:** [GitHub repository](https://github.com/ToheedAsghar/http-monitor) · **Live demo:** Cloudflare Workers free tier, deployment pending.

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

Open the URL printed by Vite, typically `http://localhost:5173`. The current dashboard displays a notice that history is unavailable. Use a second terminal to invoke the scheduled handler manually. Substitute the actual dev server port if it differs.

```sh
curl 'http://localhost:5173/cdn-cgi/local/scheduled?format=json'
```

Each invocation sends one check, saves it to the local Durable Object, and writes a `check.saved` entry with the saved ID to the dev server log. HTTP errors, timeouts, and network errors are check outcomes, so they are saved and logged the same way. `check.failed` appears only when the configuration is invalid or the result cannot be saved. The deployed Cron configuration uses `*/5 * * * *` in UTC. [Cloudflare scheduled-handler guide](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/)

### Environment variables

The nonsecret defaults are in [`wrangler.jsonc`](wrangler.jsonc). To override them locally, copy [`.dev.vars.example`](.dev.vars.example) to `.dev.vars` if you haven’t created it already. Keep local overrides and credentials out of Git.

| Variable               | Default or source                                | Purpose                                                    |
| ---------------------- | ------------------------------------------------ | ---------------------------------------------------------- |
| `TARGET_URL`           | `https://httpbin.org/anything`                   | Public target of the scheduled JSON POST, see below        |
| `TIMEOUT_MS`           | `5000`                                           | Timeout for the request and body read                      |
| `BODY_CAP_BYTES`       | `65536`                                          | Maximum stored response body size, 64 KiB; at most 1 MiB   |
| `CLOUDFLARE_API_TOKEN` | GitHub Actions secret for the planned deploy job | Authorizes deployment to the designated Cloudflare account |

**The target must be public.** Its URL is shown in the history, and so is the response, which an echoing service such as httpbin fills with details of the request. Point `TARGET_URL` only at a public endpoint, with no secret anywhere in the URL, the path included. A URL with credentials, a query string or a fragment is refused, and the check does not run. The checker sends no credentials of its own.

### Commands

| Command                | Purpose                                                    |
| ---------------------- | ---------------------------------------------------------- |
| `npm ci`               | Install the locked dependencies                            |
| `npm run dev`          | Run the React app and Worker together                      |
| `npm run lint`         | Run ESLint with TypeScript and React Hooks rules           |
| `npm run format:check` | Check formatting with Prettier                             |
| `npm run typecheck`    | Generate Cloudflare Worker types and typecheck the project |
| `npm run build`        | Build the frontend assets and Worker bundle                |

## V1 architecture

```mermaid
flowchart LR
    Cron["Cloudflare Cron · every five minutes"] --> Worker["Worker · scheduler and Hono API"]
    Worker -->|"POST fresh randomized JSON"| Target["httpbin.org/anything"]
    Target -->|"Response or failure"| Worker
    Worker -->|"Save attempts and query history"| DO["Durable Object · SQLite and WebSockets"]
    UI["React dashboard"] -->|"REST history and socket upgrade"| Worker
    DO -->|"check.created after save"| UI
```

The scheduled Worker owns the outbound check. One Durable Object owns storage and live connections. It broadcasts each result after it is committed to SQLite. The React dashboard will show check time, outcome or HTTP status, and duration in a responsive table. A keyboard-accessible detail control will reveal the request JSON, response body, or error. Loading, empty, error, and reconnecting states will distinguish the common dashboard conditions.

| Choice                                         | Reason                                                                                                                                                                                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **TypeScript and Hono on Cloudflare Workers**  | A small REST API and a managed scheduler fit the single-endpoint workload. Cloudflare Cron runs independently of dashboard visits. Hono on Workers differs from the brief’s preferred Node.js server, but it lets the scheduler and API share the free deployment. |
| **SQLite in a Durable Object**                 | A single endpoint at five-minute intervals creates 288 checks per day. The main queries are recent history and cursor catch-up. One indexed table covers them, and the same object can publish rows without a separate database or messaging service.              |
| **Hibernating WebSockets**                     | The browser receives a result when it is saved. Idle sockets stay connected while the object hibernates. SQLite remains the source of truth for recovery.                                                                                                          |
| **React, Vite, TanStack Query, and a reducer** | React matches the preferred frontend. The Cloudflare Vite plugin keeps the API and assets on one origin. TanStack Query will handle REST request state, and the reducer will own the merged history and live rows by ID.                                           |

References [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [React and Vite on Workers](https://developers.cloudflare.com/workers/framework-guides/web-apps/react/) · [WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)

### REST and WebSocket contract

All three routes are available. Response types are in [`src/shared/checks.ts`](src/shared/checks.ts).

| Endpoint                 | Purpose                                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/checks`     | Return summaries newest first by default. Support older pages with `before`, and reconnect catch-up with `after`. Default to 50 rows and cap each page at 100.          |
| `GET /api/v1/checks/:id` | Return the request JSON, response body and metadata, and error details for one check. Return `404` for an unknown ID.                                                   |
| `GET /api/v1/live`       | Upgrade to a WebSocket and send a `check.created` event containing the saved check summary. Return `426` without an upgrade, and `503` while 100 sockets are connected. |

The list returns `{ items, nextCursor }`. With `after`, items are in ascending save order. `before` and `after` cannot be combined. Date filters are [deferred](#deferred-date-filters), and a request with `from` or `to` gets `400`. `nextCursor` continues in the same direction and is `null` when no more matching checks exist. Errors are `{ "error": { "code", "message" } }`: `400` for invalid input, `404` for a missing check, `426` for a live request that is not an upgrade, `503` for a live request beyond the connection limit, and `500` for an unexpected failure.

A text `ping` on the socket is answered with `pong` without waking a hibernating object. Any other message closes the socket with code `1008`. At most 100 sockets can be connected at once, and further upgrades are refused with the code `too_many_connections`. The socket is read-only, takes no credentials, and carries only data the list route already serves, so it does not check `Origin`. A failed delivery is logged and does not affect the saved row.

Summaries carry an ID, opaque cursor, target URL, check time, status, duration, and outcome. The browser will open the socket first and buffer live events while fetching initial history or paging through records after its last synced cursor. It will then merge the two sources by ID. The browser uses the socket for live updates and uses REST for history, details, and reconnect recovery.

#### Deferred: date filters

V1 has no `from` or `to` filters. Pages are ordered by save order, while a date range matches on check time, so a filtered request could scan and sort every matching row to return one page. The dashboard does not use date filters, so they wait for a design that keeps reads bounded.

## Database schema

Migration 1 stores one row per completed attempt, including failures before an HTTP response. IDs record save order for stable cursor pagination. The timestamp index is kept for the deferred date filters and later latency analysis; no current query uses it. The Durable Object applies pending migrations when it starts and records their versions in `_sql_schema_migrations`. The migration is in [`migrations.ts`](src/worker/storage/migrations.ts).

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
```

</details>

## Testing and CI

The **monitoring service** is the core component selected for comprehensive testing. It decides how to classify and record each request, so a bug there directly affects the accuracy of the dashboard. The automated tests use local fixtures and a controlled clock and abort signal to exercise HTTP behavior independently of the public upstream service.

| Layer                              | Planned verification                                                                                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Monitoring service**             | Check the randomized JSON POST, duration reporting, successful and non-2xx responses, timeouts, network failures, body-read failures, and streaming truncation.                           |
| **Worker and storage integration** | Apply the schema in local `workerd`, reject invalid outcome and status combinations, verify history and details, confirm save-before-broadcast, and check recovery across multiple pages. |
| **React**                          | Test row rendering, loading, and error states with React Testing Library. Test reducer ordering and deduplication with overlapping history and live events.                               |
| **Browser smoke test**             | Trigger a local check, confirm it appears live, refresh to verify history, then disconnect and reconnect to verify recovery. Repeat against the deployment using a real scheduled check.  |

`npm run test -- --coverage` runs the Worker tests in local `workerd` via `@cloudflare/vitest-plugin`. Istanbul reports coverage, with a 90% line and branch gate on the monitoring component. These cover the checker, configuration, schema, and scheduled handler. Worker tests also cover the history routes and the live socket. Tests for recovery and React are pending.

The planned GitHub Actions quality job runs on pull requests and pushes to `main`. It installs locked dependencies, runs ESLint and Prettier, generates Worker types, typechecks, runs both Vitest projects, and builds the app. React tests will run in `jsdom` and share the Istanbul report. Reviewers will find the summary on the workflow run and the HTML report in its artifacts. The CI jobs are pending. [Cloudflare Vitest coverage compatibility](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/)

## Deployment

The deployment target is **Cloudflare Workers on the free tier**. Once the monitor can save checks, use the designated Cloudflare account for the first deployment. Wrangler uses the built Vite artifacts, and the committed configuration declares Cron, the Durable Object binding, and observability. [Cloudflare Vite deployment guide](https://developers.cloudflare.com/workers/vite-plugin/get-started/)

```sh
npx wrangler login
npm run build
npx wrangler deploy
```

The bootstrap pins the Cloudflare Vite plugin to 1.x for the `wrangler.jsonc` build and deployment workflow. The SQLite Durable Object uses an `exports` declaration. Deploy with `wrangler deploy`. Once the Worker has been deployed with `exports`, the declaration is required on subsequent deploys. This configuration does not support `wrangler versions upload` or gradual deployments. The `exports` declaration provisions the Durable Object. Application SQL migrations still manage the tables inside it. [Cloudflare Vite migration guide](https://developers.cloudflare.com/cf/wrangler/migrate/) · [Durable Object lifecycle constraints](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/#constraints-and-limitations)

The planned deploy job will run only on a passing push to `main`, with `CLOUDFLARE_API_TOKEN` provided to `cloudflare/wrangler-action`. The development workflow hands a tested PR to the repository owner for approval and merge. [Wrangler GitHub Action](https://github.com/cloudflare/wrangler-action)

### Verify before submission

1. Open the deployed Worker URL and check the Worker’s observability logs for a real Cron invocation. Confirm a check is saved even when the dashboard is closed.
2. Open the dashboard and leave it connected through the next check. Confirm the row appears without refreshing and is still present after a reload.
3. Disconnect and create a gap by letting checks accumulate. Reconnect and confirm each saved row appears once.
4. Confirm the repository is public or both reviewers have access. Share the GitHub URL with Zaryab Ahmad and Usama Riasat, and include the verified live URL here.

## Assumptions and trade-offs

- V1 monitors one deployment-configured endpoint. The browser cannot supply another target or start a deployed check. Local demos use the local scheduled-handler endpoint.
- Request bodies contain synthetic JSON. A timeout before headers has no HTTP status. If headers arrived before a body-read failure, the result retains the upstream status.
- Response bodies have a byte cap to keep storage and detail payloads bounded. The total body size is recorded when measured, and the UI will indicate when bytes were omitted. Structured observability logs cover check and storage failures without including payload bodies.
- One Durable Object is enough for the expected volume and keeps storage and fan-out together. Cron, SQLite bindings, and hibernation depend on Cloudflare. The monitoring logic and frontend reducer can be tested separately.

## Future improvements

- **Optional assessment enhancement:** Consider Option A after the core is verified. Add rolling latency statistics, anomaly markers, a simple forecast, and alerts. V1 currently includes no optional enhancement.
- **Retention:** Measure typical payload sizes and storage growth before setting a retention window or archiving older raw bodies.
- **More endpoints:** Move to one Durable Object per monitor if load or isolation requirements warrant it. Add a shared read model for cross-monitor summaries and revisit time-series storage if long-range queries become a bottleneck.
