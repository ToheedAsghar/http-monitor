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

// A simple exponential smoothing forecast of a successful duration, in
// milliseconds, from the successful checks in the same window as the baseline:
// seeded with the oldest of them and smoothed through the rest in order.
// It is ready at the same time as the baseline.
//
// `lower` and `upper` bound an estimated prediction band: forecast ± 2 × the
// root mean squared error of earlier forecasts. It describes uncertainty about
// the next single observation, not a confidence interval for the mean, and
// it promises no coverage percentage: the errors come from at most an hour of
// recent checks, and latency has a long right tail. Both are null until that
// hour holds six successful checks with a forecast of their own. `lower` is
// never below 0.
export type LatencyForecast = {
  value: number
  lower: number | null
  upper: number | null
}

// Why a check raised an alert.
// - `failure`: any outcome other than success, including during warm-up.
// - `above_mean`: a success slower than mean + 3 × standard deviation of its
//   baseline, and at least 50 ms above the mean.
// - `above_forecast`: a success slower than the upper band, and at least
//   50 ms above the forecast.
export type LatencyAlertReason = 'failure' | 'above_mean' | 'above_forecast'

// At most one alert per check. A success can have both slow reasons. The
// outcome and status of a failure are on the point. Alerts are derived from
// the current rules each time the series is read, so tuning the rules
// changes them for past checks too.
export type LatencyAlert = {
  reasons: LatencyAlertReason[]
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
  // Made before this check, from earlier checks only. Null during warm-up.
  forecast: LatencyForecast | null
  // A success faster than the lower band. Marked, but not an alert.
  fast: boolean
  alert: LatencyAlert | null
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
  // True only for `?demo=spike`: a fixed synthetic series, not saved checks,
  // whose `targetUrl` is the reserved `https://demo.invalid/latency-spike`.
  // False for the configured target.
  demo: boolean
  // True when the analysis near the start of the view may be missing earlier
  // checks: either the read reached its row cap and dropped the oldest checks
  // of the lookback, or the target's saved history does not reach back to the
  // start of the two-hour lookback (including when there are no checks).
  // Points near the start then warm up later, or their band rests on fewer
  // errors, than they would with full history. False means the whole lookback
  // was read. A point can still be warming up when its hour holds too few
  // successful checks.
  partialHistory: boolean
  // Checks inside the view, oldest first, then by saved ID for equal times.
  points: LatencyPoint[]
  // The forecast for the next scheduled check, at the first five-minute
  // boundary (UTC) after `snapshotAt`, from the hour before that boundary.
  // Null when it is not ready by the same rules as a point.
  nextForecast: (LatencyForecast & { at: string }) | null
}
