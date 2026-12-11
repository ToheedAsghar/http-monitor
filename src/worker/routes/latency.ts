import { Hono } from 'hono'
import type { LatencySeries } from '../../shared/latency'
import { analyzeLatency, BASELINE_WINDOW_MS } from '../analytics/latency'
import { publicUrl } from '../public-url'
import { getMonitor } from '../storage/monitor-object'
import type { LatencyRow } from '../storage/queries'

const HOUR_MS = 60 * 60 * 1000
export const VIEW_MS = 24 * HOUR_MS
// Read before the view, so that baselines at its left edge can warm up.
export const LOOKBACK_MS = 2 * HOUR_MS
// About 26 hours of five-minute checks is 312 rows. The cap bounds the read
// if checks were ever saved more often.
export const LATENCY_ROW_CAP = 400

export const latency = new Hono<{ Bindings: Env }>().get('/', async (c) => {
  const nowMs = Date.now()
  const targetUrl = publicUrl(c.env.TARGET_URL)
  // The scheduled check refuses such a target too. The error handler answers.
  if (targetUrl === null) throw new Error('TARGET_URL is not an http(s) URL')

  const viewStartMs = nowMs - VIEW_MS
  const { rows, capped } = await getMonitor(c.env).listLatencyRows({
    // Saved checks hold the configured value unchanged.
    targetUrl: c.env.TARGET_URL,
    fromMs: viewStartMs - LOOKBACK_MS,
    toMs: nowMs,
    limit: LATENCY_ROW_CAP,
  })

  return c.json(
    buildLatencySeries({ rows, capped, nowMs, viewStartMs, targetUrl }),
  )
})

function buildLatencySeries({
  rows,
  capped,
  nowMs,
  viewStartMs,
  targetUrl,
}: {
  rows: LatencyRow[]
  capped: boolean
  nowMs: number
  viewStartMs: number
  targetUrl: string
}): LatencySeries {
  const oldestMs = rows[0]?.checkedAtMs ?? Infinity
  return {
    snapshotAt: new Date(nowMs).toISOString(),
    viewStart: new Date(viewStartMs).toISOString(),
    targetUrl,
    partialHistory: capped || oldestMs > viewStartMs - BASELINE_WINDOW_MS,
    points: analyzeLatency(rows)
      .filter(({ sample }) => sample.checkedAtMs >= viewStartMs)
      .map(({ sample, baseline }) => ({
        id: String(sample.id),
        checkedAt: new Date(sample.checkedAtMs).toISOString(),
        durationMs: sample.durationMs,
        outcome: sample.outcome,
        statusCode: sample.statusCode,
        baseline,
      })),
  }
}
