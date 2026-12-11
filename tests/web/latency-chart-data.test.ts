import { describe, expect, it } from 'vitest'
import type { LatencyPoint } from '../../src/shared/latency'
import {
  buildChartModel,
  displayCap,
  latencyTicks,
  nearestRankP95,
} from '../../src/web/latency-chart-data'
import { fast, point, series, spike, steady, timeout } from './latency-fixtures'

describe('nearestRankP95', () => {
  it('takes the value at rank ceil(0.95 n) of the sorted values', () => {
    const values = Array.from({ length: 20 }, (_, i) => 20 - i)
    // ceil(0.95 * 20) = 19
    expect(nearestRankP95(values)).toBe(19)
    expect(nearestRankP95([7])).toBe(7)
    // ceil(0.95 * 21) = 20
    expect(nearestRankP95([...values, 100])).toBe(20)
  })
})

describe('displayCap', () => {
  it('caps at 1.25 × p95 of successes once 20 are visible', () => {
    // 25 successes of 400 ms and one three-second spike: p95 is 400 ms.
    const points = Array.from({ length: 25 }, (_, i) =>
      point(30 - i, { durationMs: 400 }),
    )
    points.push(spike(2), timeout(1))
    expect(displayCap(series(points))).toBe(500)
  })

  it('never caps below 250 ms', () => {
    expect(displayCap(series(steady(30)))).toBe(250)
  })

  it('ignores failed durations', () => {
    const points = [...steady(25), timeout(0, { durationMs: 9_000 })]
    expect(displayCap(series(points))).toBe(250)
  })

  it('shows the full range with fewer than 20 successes', () => {
    const points = [...steady(10).slice(0, 9), spike(0)]
    expect(displayCap(series(points))).toBe(3_000)
  })

  it('keeps the means and forecasts in view with fewer than 20 successes', () => {
    const points = [
      point(1, {
        baseline: { sampleCount: 6, mean: 640, standardDeviation: 1 },
      }),
      point(0),
    ]
    expect(displayCap(series(points))).toBe(640)
    const next = {
      at: '2026-12-01T12:05:00.000Z',
      value: 700,
      lower: 0,
      upper: 900,
    }
    expect(displayCap(series(points, { nextForecast: next }))).toBe(700)
  })

  it('is 250 ms for an empty view', () => {
    expect(displayCap(series([], { nextForecast: null }))).toBe(250)
  })
})

describe('latencyTicks', () => {
  it('uses round steps that stay within the cap', () => {
    expect(latencyTicks(250)).toEqual([0, 100, 200])
    expect(latencyTicks(500)).toEqual([0, 200, 400])
    expect(latencyTicks(3_000)).toEqual([0, 1_000, 2_000, 3_000])
    expect(latencyTicks(312.5)).toEqual([0, 100, 200, 300])
  })
})

describe('buildChartModel', () => {
  // 25 steady successes make the cap 250 ms.
  const withIncident = () => {
    const points = steady(25)
    points[14] = spike(10)
    points[16] = timeout(8)
    points[19] = fast(5)
    return series(points)
  }

  it('draws a spike above the cap at the top edge and keeps its value', () => {
    const model = buildChartModel(withIncident())
    const row = model.rows.find((r) => r.point?.id === 'p10')!

    expect(model.cap).toBe(250)
    expect(row.actual).toBe(250)
    expect(row.overflow).toBe(250)
    expect(row.slow).toBeNull()
    expect(row.point?.durationMs).toBe(3_000)
    expect(model.overflowCount).toBe(1)
  })

  it('breaks the latency line at a failure and lists it in the strip', () => {
    const model = buildChartModel(withIncident())
    const row = model.rows.find((r) => r.point?.id === 'p8')!

    expect(row.actual).toBeNull()
    expect(row.overflow).toBeNull()
    // The baseline and forecast before a failure are still defined.
    expect(row.mean).toBe(110)
    expect(model.failures).toEqual([
      { time: Date.parse(timeout(8).checkedAt), point: timeout(8) },
    ])
  })

  it('marks slow alerts within the scale and fast successes', () => {
    const points = steady(25)
    points[14] = spike(10, { durationMs: 220 })
    points[19] = fast(5)
    const model = buildChartModel(series(points))

    expect(model.rows.find((r) => r.point?.id === 'p10')?.slow).toBe(220)
    expect(model.rows.find((r) => r.point?.id === 'p5')?.fast).toBe(40)
    expect(model.overflowCount).toBe(0)
  })

  it('breaks every line across a missing interval', () => {
    // Slots 2 and 3 are missing: a 15-minute gap.
    const points = [point(5), point(4), point(1), point(0)]
    const model = buildChartModel(series(points))
    const times = model.rows.map((r) => r.time)

    expect(model.rows).toHaveLength(6)
    const gap = model.rows[2]
    expect(gap.point).toBeNull()
    expect(gap.time).toBe(
      (Date.parse(point(4).checkedAt) + Date.parse(point(1).checkedAt)) / 2,
    )
    for (const key of ['actual', 'mean', 'forecast', 'band'] as const) {
      expect(gap[key]).toBeNull()
    }
    expect(times).toEqual([...times].sort((a, b) => a - b))
  })

  it('does not break the line for a slightly late check', () => {
    const late = point(1, {
      checkedAt: new Date(
        Date.parse(point(0).checkedAt) - 7 * 60_000,
      ).toISOString(),
    })
    const model = buildChartModel(series([late, point(0)]))
    expect(model.rows.filter((r) => r.next === null)).toHaveLength(2)
  })

  it('leaves the band, mean and forecast empty during warm-up', () => {
    const warm = point(0, {
      baseline: { sampleCount: 2, mean: null, standardDeviation: null },
      forecast: null,
    })
    const row = buildChartModel(series([warm], { nextForecast: null })).rows[0]

    expect(row).toMatchObject({ mean: null, forecast: null, band: null })
    expect(row.actual).toBe(warm.durationMs)
  })

  it('leaves the band out when only the forecast is ready', () => {
    const early = point(0, {
      forecast: { value: 100, lower: null, upper: null },
    })
    const row = buildChartModel(series([early])).rows[0]
    expect(row.forecast).toBe(100)
    expect(row.band).toBeNull()
  })

  it('adds the next forecast as its own point after the snapshot', () => {
    const model = buildChartModel(series(steady(3)))
    const next = model.rows.at(-1)!

    expect(next.point).toBeNull()
    expect(next.time).toBe(Date.parse('2026-12-01T12:05:00.000Z'))
    expect(next.next).toBe(111)
    expect(next.nextError).toEqual([32, 32])
    expect(next.actual).toBeNull()
    expect(model.domain).toEqual([
      Date.parse('2026-11-30T12:00:00.000Z'),
      Date.parse('2026-12-01T12:05:00.000Z'),
    ])
  })

  it('counts band edges and lines above the visible scale', () => {
    const points: LatencyPoint[] = steady(25).map((p) => ({
      ...p,
      forecast: { value: 112, lower: 0, upper: 400 },
    }))
    points[24] = point(0, {
      baseline: { sampleCount: 12, mean: 300, standardDeviation: 50 },
      forecast: { value: 280, lower: 100, upper: 460 },
    })
    const model = buildChartModel(series(points))

    // Every point's band plus the next one, which stays inside.
    expect(model.bandBeyondCount).toBe(25)
    expect(model.linesBeyondCount).toBe(1)
  })
})
