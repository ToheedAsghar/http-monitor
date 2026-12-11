import type { CheckOutcome } from '../../shared/checks'
import type {
  LatencyAlertReason,
  LatencyBaseline,
  LatencyForecast,
} from '../../shared/latency'
import type { LatencyRows } from '../storage/queries'
import { analyzeLatency, BASELINE_WINDOW_MS } from './latency'

// The latency read behind an alert: the check's own hour, plus the hour
// before it so that the forecast band has errors of its own to rest on.
export const ALERT_LOOKBACK_MS = 2 * BASELINE_WINDOW_MS
// About 25 rows at one check every five minutes. The cap bounds the read if
// checks were ever saved more often.
export const ALERT_ROW_CAP = 100

// The structured `latency.alert` log of one saved check, at most one per
// check. `targetUrl` is redacted like `check.saved`. `durationMs` is the
// measured value. `baseline` and `forecast` are the check's own, made from
// earlier checks only, as `GET /api/v1/latency` reports them: during warm-up
// the baseline's mean and deviation are null and the forecast is null.
export type LatencyAlertEvent = {
  event: 'latency.alert'
  checkId: number
  // ISO 8601 in UTC.
  checkedAt: string
  targetUrl: string | null
  outcome: CheckOutcome
  statusCode: number | null
  durationMs: number
  reasons: LatencyAlertReason[]
  baseline: LatencyBaseline
  forecast: LatencyForecast | null
}

// The read range for a check saved at `checkedAtMs`. The check is included.
export function alertReadRange(checkedAtMs: number) {
  return {
    fromMs: checkedAtMs - ALERT_LOOKBACK_MS,
    toMs: checkedAtMs,
    limit: ALERT_ROW_CAP,
  }
}

// Judges the saved check by the same rules as the latency route, from the
// rows read for it. Returns null when the check raises no alert. Throws when
// the read does not hold the check.
export function latencyAlertEvent(
  checkId: number,
  { rows, capped, previousMs }: LatencyRows,
  targetUrl: string | null,
): LatencyAlertEvent | null {
  // Selected by ID: a check saved at the same time may sort after it. No step
  // reads a later or simultaneous check, so those rows cannot change it.
  const step = analyzeLatency(rows, {
    // As in the route: a capped read dropped checks inside the range, so
    // earlier history would stand in for checks the windows are missing.
    historyStartMs: capped ? undefined : (previousMs ?? undefined),
  }).find(({ sample }) => sample.id === checkId)
  if (!step) {
    throw Object.assign(new Error('The saved check was not read'), {
      name: 'CheckNotRead',
    })
  }
  if (!step.alert) return null

  const { sample, baseline, forecast, alert } = step
  return {
    event: 'latency.alert',
    checkId: sample.id,
    checkedAt: new Date(sample.checkedAtMs).toISOString(),
    targetUrl,
    outcome: sample.outcome,
    statusCode: sample.statusCode,
    durationMs: sample.durationMs,
    reasons: alert.reasons,
    baseline,
    forecast,
  }
}
