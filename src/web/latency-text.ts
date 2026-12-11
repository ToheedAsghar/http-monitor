// Plain-language wording for latency points, shared by the chart's tooltip,
// its data table and the alert list.
import type { LatencyAlertReason, LatencyPoint } from '../shared/latency'
import { OUTCOMES } from './outcomes'

// Marks everything drawn from the API's synthetic demo series.
export const DEMO_LABEL = 'Demo data — synthetic checks, not production.'

export function formatMs(value: number): string {
  return `${Math.round(value).toLocaleString()} ms`
}

const formatClock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
})

const formatDateTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})

export const clockTime = (time: number | string) =>
  formatClock.format(new Date(time))

export const dateTime = (time: number | string) =>
  formatDateTime.format(new Date(time))

export function outcomeText(point: LatencyPoint): string {
  const status = point.statusCode === null ? '' : ` · ${point.statusCode}`
  return `${OUTCOMES[point.outcome]}${status}`
}

function reasonText(point: LatencyPoint, reason: LatencyAlertReason): string {
  const { mean, standardDeviation } = point.baseline
  const upper = point.forecast?.upper
  switch (reason) {
    case 'failure': {
      const status =
        point.statusCode === null ? '' : ` (HTTP ${point.statusCode})`
      return `Failed: ${OUTCOMES[point.outcome]}${status} after ${formatMs(point.durationMs)}`
    }
    case 'above_mean': {
      const description = 'Slower than the rolling mean + 3 standard deviations'
      return mean === null || standardDeviation === null
        ? description
        : `${description} (mean ${formatMs(mean)}, standard deviation ${formatMs(standardDeviation)})`
    }
    case 'above_forecast':
      return upper === null || upper === undefined
        ? 'Above the estimated prediction band'
        : `Above the estimated prediction band (upper ${formatMs(upper)})`
  }
}

// One sentence per alert reason, in the order the API gives them.
export function alertReasons(point: LatencyPoint): string[] {
  return point.alert?.reasons.map((reason) => reasonText(point, reason)) ?? []
}

// Everything notable about a point, for the data table.
export function pointFlags(point: LatencyPoint, cap: number): string[] {
  const flags = alertReasons(point)
  if (point.fast) flags.push('Fast: below the estimated prediction band')
  if (point.outcome === 'success' && point.durationMs > cap) {
    flags.push(`Above the chart scale of ${formatMs(cap)}`)
  }
  return flags
}

export function bandText(lower: number | null, upper: number | null): string {
  return lower === null || upper === null
    ? '—'
    : `${formatMs(lower)} – ${formatMs(upper)}`
}
