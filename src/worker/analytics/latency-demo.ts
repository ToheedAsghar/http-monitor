import type { LatencyRow } from '../storage/queries'

// The reviewer demo behind `GET /api/v1/latency?demo=spike`: a fixed synthetic
// series that the route evaluates with the same analyzer as saved checks. It
// is built in memory and never reads or writes storage.

// Obviously not a real target: `.invalid` is reserved and never resolves.
export const DEMO_TARGET_URL = 'https://demo.invalid/latency-spike'

const INTERVAL_MS = 5 * 60 * 1000
// 26 hours of checks, so the 24-hour view and its two-hour lookback are full.
const DEMO_STEPS = 312
// Normal checks repeat this cycle, around 120 ms. A fixed cycle rather than
// random noise keeps every normal check inside the band, so only the scripted
// checks below stand out.
const NORMAL_MS = [114, 126, 119, 123, 112, 128, 117, 121, 125, 115]

// The scripted checks, by minutes before the newest one. Everything else is a
// normal success from the cycle.
// - A 900 ms success, far above the mean and the band: alerts with both slow
//   reasons.
// - A 5 s timeout and an HTTP 503 shortly after: each alerts as a failure.
// - Normal successes in between and after: the recovery.
// - A 60 ms success once the spike has left the window: below the lower band,
//   so it is marked fast but does not alert.
const SCRIPT = new Map<number, Omit<LatencyRow, 'id' | 'checkedAtMs'>>([
  [170, { durationMs: 900, statusCode: 200, outcome: 'success' }],
  [150, { durationMs: 5000, statusCode: null, outcome: 'timeout' }],
  [145, { durationMs: 84, statusCode: 503, outcome: 'http_error' }],
  [20, { durationMs: 60, statusCode: 200, outcome: 'success' }],
])

// The demo checks for a request at `nowMs`, oldest first. The newest is at
// the last five-minute boundary (UTC) at or before `nowMs`, so the chart looks
// current. The durations depend only on each check's position, so the same
// request time always gives the same series, and every request the same
// shape.
export function demoLatencyRows(nowMs: number): LatencyRow[] {
  const newestMs = Math.floor(nowMs / INTERVAL_MS) * INTERVAL_MS
  return Array.from({ length: DEMO_STEPS + 1 }, (_, index) => {
    const stepsBefore = DEMO_STEPS - index
    return {
      id: index + 1,
      checkedAtMs: newestMs - stepsBefore * INTERVAL_MS,
      ...(SCRIPT.get((stepsBefore * INTERVAL_MS) / 60_000) ?? {
        durationMs: NORMAL_MS[index % NORMAL_MS.length],
        statusCode: 200,
        outcome: 'success',
      }),
    }
  })
}
