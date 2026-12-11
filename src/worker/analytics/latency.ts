import type { CheckOutcome } from '../../shared/checks'
import type { LatencyBaseline } from '../../shared/latency'

// How far back the rolling baseline looks, and how much observed history a
// check needs before its baseline is reported.
export const BASELINE_WINDOW_MS = 60 * 60 * 1000
export const MIN_BASELINE_SAMPLES = 6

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
}

// Replays the samples in time order, then saved ID order, and returns one step
// per sample in that order. Each step reads only samples saved at an earlier
// time, so adding later samples never changes an earlier step.
//
// The samples should be every saved check of one target over the period, of
// any outcome: the earliest of them marks the start of observed history.
export function analyzeLatency<T extends LatencySample>(
  samples: readonly T[],
): LatencyStep<T>[] {
  const ordered = [...samples].sort(
    (a, b) => a.checkedAtMs - b.checkedAtMs || a.id - b.id,
  )
  const historyStartMs = ordered[0]?.checkedAtMs

  // `windowStart` is the first sample in the window. `windowEnd` is the
  // first sample at the evaluated time, which is where the window stops.
  let windowStart = 0
  let windowEnd = 0
  return ordered.map((sample) => {
    const fromMs = sample.checkedAtMs - BASELINE_WINDOW_MS
    while (ordered[windowStart].checkedAtMs < fromMs) windowStart++
    while (ordered[windowEnd].checkedAtMs < sample.checkedAtMs) windowEnd++

    const durations = ordered
      .slice(windowStart, windowEnd)
      .filter((earlier) => earlier.outcome === 'success')
      .map((earlier) => earlier.durationMs)

    const warm =
      historyStartMs <= fromMs && durations.length >= MIN_BASELINE_SAMPLES
    return {
      sample,
      baseline: warm
        ? { sampleCount: durations.length, ...meanAndDeviation(durations) }
        : {
            sampleCount: durations.length,
            mean: null,
            standardDeviation: null,
          },
    }
  })
}

// Two passes, so a flat window gives exactly 0. Needs at least two values.
function meanAndDeviation(values: number[]) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const squares = values.reduce((sum, value) => sum + (value - mean) ** 2, 0)
  return { mean, standardDeviation: Math.sqrt(squares / (values.length - 1)) }
}
