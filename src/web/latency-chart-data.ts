// Turns a latency series into what the chart draws. Kept apart from the chart
// so that the scale, gaps and markers can be tested without rendering SVG.
//
// Every value here is for display only. Forecasts, bands and alerts come from
// the API, which computes them from raw durations.
import type { LatencyPoint, LatencySeries } from '../shared/latency'

// Checks run every five minutes. A longer silence than one and a half
// intervals means at least one run is missing, so no line crosses it.
const CADENCE_MS = 5 * 60_000
export const GAP_MS = 1.5 * CADENCE_MS

// The latency axis never ends below this.
export const MIN_CAP_MS = 250
// With fewer visible successes than this, the axis shows the full range.
export const CAP_MIN_SUCCESSES = 20

export type ChartRow = {
  time: number
  // Null for a gap row and for the next forecast.
  point: LatencyPoint | null
  // The measured duration, drawn no higher than the cap. Null for a failure,
  // which goes in the failure strip instead.
  actual: number | null
  mean: number | null
  forecast: number | null
  // [lower, upper] of the estimated prediction band.
  band: [number, number] | null
  // Marker positions, each null when the marker is not drawn.
  slow: number | null
  fast: number | null
  overflow: number | null
  // The forecast for the next scheduled check, with its band as distances
  // below and above it.
  next: number | null
  nextError: [number, number] | null
}

export type FailureMark = { time: number; point: LatencyPoint }

export type ChartModel = {
  rows: ChartRow[]
  failures: FailureMark[]
  cap: number
  ticks: number[]
  domain: [number, number]
  // Successes drawn at the top edge because they are above the cap.
  overflowCount: number
  // Checks, and the next forecast, whose band goes above the cap.
  bandBeyondCount: number
  // Checks, and the next forecast, whose mean or forecast is above the cap.
  linesBeyondCount: number
}

export function nearestRankP95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil(0.95 * sorted.length) - 1]
}

const isSuccess = (point: LatencyPoint) => point.outcome === 'success'

export function displayCap(series: LatencySeries): number {
  const successes = series.points.filter(isSuccess).map((p) => p.durationMs)
  if (successes.length >= CAP_MIN_SUCCESSES) {
    return Math.max(MIN_CAP_MS, 1.25 * nearestRankP95(successes))
  }
  // The full range of what is drawn as a line. Bands may still go beyond it.
  const values = [...successes]
  for (const point of series.points) {
    if (point.baseline.mean !== null) values.push(point.baseline.mean)
    if (point.forecast) values.push(point.forecast.value)
  }
  if (series.nextForecast) values.push(series.nextForecast.value)
  return Math.max(MIN_CAP_MS, ...values)
}

// Round steps of 1, 2, 2.5 or 5 × 10^n, with about four below the cap.
export function latencyTicks(cap: number): number[] {
  const raw = cap / 4
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10]
    .map((m) => m * magnitude)
    .find((s) => s >= raw)!
  const ticks: number[] = []
  for (let tick = 0; tick <= cap; tick += step) ticks.push(tick)
  return ticks
}

const emptyRow = (time: number): ChartRow => ({
  time,
  point: null,
  actual: null,
  mean: null,
  forecast: null,
  band: null,
  slow: null,
  fast: null,
  overflow: null,
  next: null,
  nextError: null,
})

function pointRow(point: LatencyPoint, cap: number): ChartRow {
  const row = emptyRow(Date.parse(point.checkedAt))
  row.point = point
  row.mean = point.baseline.mean
  const forecast = point.forecast
  if (forecast) {
    row.forecast = forecast.value
    if (forecast.lower !== null && forecast.upper !== null) {
      row.band = [forecast.lower, forecast.upper]
    }
  }
  if (!isSuccess(point)) return row

  const shown = Math.min(point.durationMs, cap)
  row.actual = shown
  if (point.durationMs > cap) row.overflow = cap
  else if (point.alert) row.slow = shown
  if (point.fast) row.fast = shown
  return row
}

export function buildChartModel(series: LatencySeries): ChartModel {
  const cap = displayCap(series)
  const rows: ChartRow[] = []
  const failures: FailureMark[] = []
  let previous: number | null = null

  for (const point of series.points) {
    const row = pointRow(point, cap)
    if (previous !== null && row.time - previous > GAP_MS) {
      rows.push(emptyRow((previous + row.time) / 2))
    }
    rows.push(row)
    previous = row.time
    if (!isSuccess(point)) failures.push({ time: row.time, point })
  }

  let end = Date.parse(series.snapshotAt)
  const next = series.nextForecast
  if (next) {
    const row = emptyRow(Date.parse(next.at))
    row.next = next.value
    if (next.lower !== null && next.upper !== null) {
      row.nextError = [next.value - next.lower, next.upper - next.value]
    }
    rows.push(row)
    end = Math.max(end, row.time)
  }

  let overflowCount = 0
  let bandBeyondCount = 0
  let linesBeyondCount = 0
  for (const row of rows) {
    if (row.overflow !== null) overflowCount++
    const upper =
      row.band?.[1] ?? (row.nextError && row.next! + row.nextError[1])
    if (upper !== null && upper > cap) bandBeyondCount++
    const lines = [row.mean, row.forecast, row.next]
    if (lines.some((value) => value !== null && value > cap)) {
      linesBeyondCount++
    }
  }

  return {
    rows,
    failures,
    cap,
    ticks: latencyTicks(cap),
    domain: [Date.parse(series.viewStart), end],
    overflowCount,
    bandBeyondCount,
    linesBeyondCount,
  }
}
