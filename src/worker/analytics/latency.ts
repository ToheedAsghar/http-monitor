import type { CheckOutcome } from '../../shared/checks'
import type {
  LatencyAlert,
  LatencyAlertReason,
  LatencyBaseline,
  LatencyForecast,
} from '../../shared/latency'

// How far back the baseline and the forecast look, and how much observed
// history a check needs before either is reported.
export const BASELINE_WINDOW_MS = 60 * 60 * 1000
export const MIN_BASELINE_SAMPLES = 6
// The smoothing factor of the forecast. Higher follows recent checks faster.
export const ALPHA = 0.3
// Earlier forecast errors needed in the window before a band is drawn.
export const MIN_FORECAST_ERRORS = 6
// The band is the forecast ± this many root mean squared errors.
export const BAND_RMSE_MULTIPLIER = 2
// A success is slow when it is above the mean by more than this many
// standard deviations.
export const MEAN_ALERT_DEVIATIONS = 3
// A slow success must also be at least this far above the mean or forecast
// it exceeds, so that a quiet window cannot turn a few milliseconds into an
// alert.
export const MIN_ALERT_DIFFERENCE_MS = 50

// What the analysis reads from a saved check.
export type LatencySample = {
  id: number
  checkedAtMs: number
  durationMs: number
  outcome: CheckOutcome
}

export type LatencyStep<T extends LatencySample> = {
  sample: T
  baseline: LatencyBaseline
  forecast: LatencyForecast | null
  fast: boolean
  alert: LatencyAlert | null
}

export type AnalyzeOptions = {
  // Set when the target is known to have a saved check at or before this
  // time that is not among the samples. Otherwise observed history starts at
  // the earliest sample.
  historyStartMs?: number
}

// Replays the samples in time order, then saved ID order, and returns one step
// per sample in that order. Each step reads only samples saved at an earlier
// time, so adding later samples never changes an earlier step.
//
// The samples should be every saved check of one target over the period, of
// any outcome.
export function analyzeLatency<T extends LatencySample>(
  samples: readonly T[],
  options: AnalyzeOptions = {},
): LatencyStep<T>[] {
  const ordered = [...samples].sort(
    (a, b) => a.checkedAtMs - b.checkedAtMs || a.id - b.id,
  )
  const historyStartMs = Math.min(
    options.historyStartMs ?? Infinity,
    ordered[0]?.checkedAtMs ?? Infinity,
  )

  const steps: LatencyStep<T>[] = []
  // `windowStart` is the first step in the window. `windowEnd` is the first
  // step at the evaluated time, which is where the window stops.
  let windowStart = 0
  let windowEnd = 0
  for (const sample of ordered) {
    const fromMs = sample.checkedAtMs - BASELINE_WINDOW_MS
    while (ordered[windowStart].checkedAtMs < fromMs) windowStart++
    while (ordered[windowEnd].checkedAtMs < sample.checkedAtMs) windowEnd++

    const { baseline, forecast } = estimate(
      steps.slice(windowStart, windowEnd),
      historyStartMs <= fromMs,
    )
    steps.push({
      sample,
      baseline,
      forecast,
      fast:
        sample.outcome === 'success' &&
        forecast?.lower != null &&
        sample.durationMs < forecast.lower,
      alert: alertFor(sample, baseline, forecast),
    })
  }
  return steps
}

// The forecast for a time after every step, such as the next scheduled
// check, from the steps in the hour before it. Pass the same options as to
// `analyzeLatency`.
export function forecastAt(
  steps: readonly LatencyStep<LatencySample>[],
  atMs: number,
  options: AnalyzeOptions = {},
): LatencyForecast | null {
  const fromMs = atMs - BASELINE_WINDOW_MS
  const historyStartMs = Math.min(
    options.historyStartMs ?? Infinity,
    steps[0]?.sample.checkedAtMs ?? Infinity,
  )
  const window = steps.filter(
    ({ sample }) => sample.checkedAtMs >= fromMs && sample.checkedAtMs < atMs,
  )
  return estimate(window, historyStartMs <= fromMs).forecast
}

// The step of the newest sample, as `analyzeLatency` gives it, or null when
// there are no samples. Judges a check just saved against the checks saved
// before it.
export function evaluateLatest<T extends LatencySample>(
  samples: readonly T[],
  options: AnalyzeOptions = {},
): LatencyStep<T> | null {
  return analyzeLatency(samples, options).at(-1) ?? null
}

// The baseline and forecast from the steps in one window.
function estimate(
  window: readonly LatencyStep<LatencySample>[],
  hasHistory: boolean,
): { baseline: LatencyBaseline; forecast: LatencyForecast | null } {
  const successes = window.filter(({ sample }) => sample.outcome === 'success')
  const durations = successes.map(({ sample }) => sample.durationMs)
  const sampleCount = durations.length
  if (!hasHistory || sampleCount < MIN_BASELINE_SAMPLES) {
    return {
      baseline: { sampleCount, mean: null, standardDeviation: null },
      forecast: null,
    }
  }

  // Seeded with the oldest success, then smoothed through the rest in order.
  const value = durations.reduce(
    (level, duration) => ALPHA * duration + (1 - ALPHA) * level,
  )
  // Only forecasts made before their own check count, so a check never
  // grades a forecast that already saw it.
  const errors = successes.flatMap(({ sample, forecast }) =>
    forecast ? [sample.durationMs - forecast.value] : [],
  )
  const margin =
    errors.length >= MIN_FORECAST_ERRORS
      ? BAND_RMSE_MULTIPLIER * Math.sqrt(average(errors.map((e) => e * e)))
      : null

  return {
    baseline: { sampleCount, ...meanAndDeviation(durations) },
    forecast: {
      value,
      lower: margin === null ? null : Math.max(0, value - margin),
      upper: margin === null ? null : value + margin,
    },
  }
}

// Uses the measured duration, never a value capped for display.
function alertFor(
  { outcome, durationMs }: LatencySample,
  { mean, standardDeviation }: LatencyBaseline,
  forecast: LatencyForecast | null,
): LatencyAlert | null {
  if (outcome !== 'success') return { reasons: ['failure'] }

  const reasons: LatencyAlertReason[] = []
  if (
    mean !== null &&
    standardDeviation !== null &&
    durationMs > mean + MEAN_ALERT_DEVIATIONS * standardDeviation &&
    durationMs - mean >= MIN_ALERT_DIFFERENCE_MS
  ) {
    reasons.push('above_mean')
  }
  if (
    forecast?.upper != null &&
    durationMs > forecast.upper &&
    durationMs - forecast.value >= MIN_ALERT_DIFFERENCE_MS
  ) {
    reasons.push('above_forecast')
  }
  return reasons.length > 0 ? { reasons } : null
}

const average = (values: number[]) =>
  values.reduce((sum, value) => sum + value, 0) / values.length

// Two passes, so a flat window gives exactly 0. Needs at least two values.
function meanAndDeviation(values: number[]) {
  const mean = average(values)
  const squares = values.reduce((sum, value) => sum + (value - mean) ** 2, 0)
  return { mean, standardDeviation: Math.sqrt(squares / (values.length - 1)) }
}
