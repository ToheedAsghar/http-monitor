// The public contract of `GET /api/v1/latency`, shared by the Worker and the
// dashboard.

import type { CheckOutcome } from './checks'

// The rolling baseline of one check: the successful durations saved in the
// 60 minutes strictly before it. The window includes its lower bound and
// leaves out every check saved at the same time as this one.
export type LatencyBaseline = {
  // Successful checks in the window. Reported during warm-up too.
  sampleCount: number
  // Both null during warm-up, which lasts until the target has at least an
  // hour of observed history before this check and the window holds at least
  // six successful checks. Otherwise the sample mean and the sample standard
  // deviation (n - 1) of their durations in milliseconds. A flat window has a
  // standard deviation of 0.
  mean: number | null
  standardDeviation: number | null
}

// One saved check of the configured target, without its payloads.
export type LatencyPoint = {
  // The saved ID, as in `CheckSummary`.
  id: string
  // ISO 8601 in UTC.
  checkedAt: string
  // The measured duration, for failed checks too.
  durationMs: number
  outcome: CheckOutcome
  statusCode: number | null
  baseline: LatencyBaseline
}

// `GET /api/v1/latency`
//
// A fixed 24-hour view that ends at `snapshotAt`. The Worker reads up to two
// more hours before the view so that baselines near its left edge can warm
// up. Those earlier checks feed the statistics but are not returned.
export type LatencySeries = {
  // ISO 8601 in UTC. The end of the view, inclusive.
  snapshotAt: string
  // ISO 8601 in UTC. 24 hours before `snapshotAt`, inclusive.
  viewStart: string
  // The configured target without credentials, query string or fragment.
  // Checks saved for any other target are left out.
  targetUrl: string
  // True when a baseline near the start of the view may be missing earlier
  // checks: either the read reached its row cap and dropped the oldest checks
  // of the lookback, or the oldest check read is later than an hour before
  // `viewStart` (including when there are no checks). Points then warm up
  // later than they would with full history. False means every point had
  // the full hour before it available. It can still be warming up when that
  // hour holds too few successful checks.
  partialHistory: boolean
  // Checks inside the view, oldest first, then by saved ID for equal times.
  points: LatencyPoint[]
}
