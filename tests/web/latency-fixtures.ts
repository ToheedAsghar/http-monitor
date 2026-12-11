import type { LatencyPoint, LatencySeries } from '../../src/shared/latency'

export const SNAPSHOT_AT = '2026-12-01T12:00:00.000Z'
const SNAPSHOT_MS = Date.parse(SNAPSHOT_AT)
const FIVE_MINUTES = 5 * 60_000

// A warmed-up, unremarkable success `slot` five-minute steps before the
// snapshot.
export function point(
  slot: number,
  overrides: Partial<LatencyPoint> = {},
): LatencyPoint {
  return {
    id: `p${slot}`,
    checkedAt: new Date(SNAPSHOT_MS - slot * FIVE_MINUTES).toISOString(),
    durationMs: 100 + (slot % 5) * 5,
    outcome: 'success',
    statusCode: 200,
    baseline: { sampleCount: 12, mean: 110, standardDeviation: 8 },
    forecast: { value: 112, lower: 80, upper: 144 },
    fast: false,
    alert: null,
    ...overrides,
  }
}

// Successes at every slot from `count - 1` down to 0, oldest first.
export function steady(count: number): LatencyPoint[] {
  return Array.from({ length: count }, (_, i) => point(count - 1 - i))
}

export function series(
  points: LatencyPoint[],
  overrides: Partial<LatencySeries> = {},
): LatencySeries {
  return {
    snapshotAt: SNAPSHOT_AT,
    viewStart: new Date(SNAPSHOT_MS - 24 * 60 * 60_000).toISOString(),
    targetUrl: 'https://example.test/anything',
    demo: false,
    partialHistory: false,
    points,
    nextForecast: {
      at: new Date(SNAPSHOT_MS + FIVE_MINUTES).toISOString(),
      value: 111,
      lower: 79,
      upper: 143,
    },
    ...overrides,
  }
}

// A five-second timeout: a failure with no status.
export function timeout(
  slot: number,
  overrides: Partial<LatencyPoint> = {},
): LatencyPoint {
  return point(slot, {
    durationMs: 5_000,
    outcome: 'timeout',
    statusCode: null,
    alert: { reasons: ['failure'] },
    ...overrides,
  })
}

// A three-second success that breaks both slow rules.
export function spike(
  slot: number,
  overrides: Partial<LatencyPoint> = {},
): LatencyPoint {
  return point(slot, {
    durationMs: 3_000,
    alert: { reasons: ['above_mean', 'above_forecast'] },
    ...overrides,
  })
}

// A success below the lower band: marked, but not an alert.
export function fast(
  slot: number,
  overrides: Partial<LatencyPoint> = {},
): LatencyPoint {
  return point(slot, { durationMs: 40, fast: true, ...overrides })
}
