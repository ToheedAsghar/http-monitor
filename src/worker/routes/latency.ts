import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { LatencySeries } from '../../shared/latency'
import { analyzeLatency, forecastAt } from '../analytics/latency'
import { DEMO_TARGET_URL, demoLatencyRows } from '../analytics/latency-demo'
import { publicUrl } from '../public-url'
import { getMonitor } from '../storage/monitor-object'
import type { LatencyRows } from '../storage/queries'
import { apiError } from './checks'

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
export const VIEW_MS = 24 * HOUR_MS
// Read before the view, so that analysis at its left edge can warm up: a band
// needs forecast errors from the hour before, and each of those forecasts
// needs its own hour.
export const LOOKBACK_MS = 2 * HOUR_MS
// About 26 hours of five-minute checks is 312 rows. The cap bounds the read
// if checks were ever saved more often.
export const LATENCY_ROW_CAP = 400
// The Cron schedule in wrangler.jsonc.
export const CHECK_INTERVAL_MS = 5 * MINUTE_MS

// `demo=spike` selects the reviewer demo. Any other value is refused, so a
// typo never silently serves production data in its place.
const latencyQuery = z.object({ demo: z.literal('spike').optional() })

export const latency = new Hono<{ Bindings: Env }>().get(
  '/',
  zValidator('query', latencyQuery, (result, c) => {
    if (!result.success) {
      return c.json(apiError('invalid_request', 'demo must be spike'), 400)
    }
  }),
  async (c) => {
    const nowMs = Date.now()
    const viewStartMs = nowMs - VIEW_MS
    const fromMs = viewStartMs - LOOKBACK_MS

    // Synthetic checks through the same analysis, without storage or logs.
    if (c.req.valid('query').demo === 'spike') {
      return c.json(
        buildLatencySeries({
          rows: demoLatencyRows(nowMs),
          capped: false,
          previousMs: null,
          nowMs,
          viewStartMs,
          fromMs,
          targetUrl: DEMO_TARGET_URL,
          demo: true,
        }),
      )
    }

    const targetUrl = publicUrl(c.env.TARGET_URL)
    // The scheduled check refuses such a target too. The error handler answers.
    if (targetUrl === null) throw new Error('TARGET_URL is not an http(s) URL')

    const read = await getMonitor(c.env).listLatencyRows({
      // Saved checks hold the configured value unchanged.
      targetUrl: c.env.TARGET_URL,
      fromMs,
      toMs: nowMs,
      limit: LATENCY_ROW_CAP,
    })

    return c.json(
      buildLatencySeries({
        ...read,
        nowMs,
        viewStartMs,
        fromMs,
        targetUrl,
        demo: false,
      }),
    )
  },
)

// The first five-minute boundary in UTC strictly after `nowMs`.
export function nextCheckMs(nowMs: number): number {
  return (Math.floor(nowMs / CHECK_INTERVAL_MS) + 1) * CHECK_INTERVAL_MS
}

function buildLatencySeries({
  rows,
  capped,
  previousMs,
  nowMs,
  viewStartMs,
  fromMs,
  targetUrl,
  demo,
}: LatencyRows & {
  nowMs: number
  viewStartMs: number
  fromMs: number
  targetUrl: string
  demo: boolean
}): LatencySeries {
  // A capped read dropped checks inside the range, so earlier history would
  // stand in for checks that the windows are missing.
  const options = {
    historyStartMs: capped ? undefined : (previousMs ?? undefined),
  }
  const steps = analyzeLatency(rows, options)
  const nextMs = nextCheckMs(nowMs)
  const next = forecastAt(steps, nextMs, options)
  const oldestMs = previousMs ?? rows[0]?.checkedAtMs ?? Infinity

  return {
    snapshotAt: new Date(nowMs).toISOString(),
    viewStart: new Date(viewStartMs).toISOString(),
    targetUrl,
    demo,
    partialHistory: capped || oldestMs > fromMs,
    points: steps
      .filter(({ sample }) => sample.checkedAtMs >= viewStartMs)
      .map(({ sample, baseline, forecast, fast, alert }) => ({
        id: String(sample.id),
        checkedAt: new Date(sample.checkedAtMs).toISOString(),
        durationMs: sample.durationMs,
        outcome: sample.outcome,
        statusCode: sample.statusCode,
        baseline,
        forecast,
        fast,
        alert,
      })),
    nextForecast: next && { at: new Date(nextMs).toISOString(), ...next },
  }
}
