import { describe, expect, it } from 'vitest'
import {
  ALPHA,
  analyzeLatency,
  BAND_RMSE_MULTIPLIER,
  evaluateLatest,
  forecastAt,
  MEAN_ALERT_DEVIATIONS,
  MIN_ALERT_DIFFERENCE_MS,
  MIN_BASELINE_SAMPLES,
  MIN_FORECAST_ERRORS,
  type LatencySample,
  type LatencyStep,
} from '../../src/worker/analytics/latency'

const T = Date.UTC(2026, 0, 2, 12)
const MIN = 60_000

let nextId = 1
function sample(
  minutesFromT: number,
  durationMs: number,
  outcome: LatencySample['outcome'] = 'success',
): LatencySample {
  return {
    id: nextId++,
    checkedAtMs: T + minutesFromT * MIN,
    durationMs,
    outcome,
  }
}

// Successes at -60, -50, ..., -10 minutes with these durations.
const hourOf = (durations: number[]) =>
  durations.map((durationMs, i) => sample(-60 + i * 10, durationMs))

const baselineAt = (samples: LatencySample[], target: LatencySample) =>
  analyzeLatency(samples).find((step) => step.sample === target)!.baseline

describe('analyzeLatency rolling baseline', () => {
  it('matches the hand-calculated sample mean and standard deviation', () => {
    const target = sample(0, 500)
    const samples = [...hourOf([10, 20, 30, 40, 50, 60]), target]

    // Mean 35. Squared deviations sum to 1750 over n - 1 = 5.
    expect(baselineAt(samples, target)).toEqual({
      sampleCount: 6,
      mean: 35,
      standardDeviation: Math.sqrt(350),
    })
  })

  it('includes a sample exactly 60 minutes earlier and excludes one just before', () => {
    const early = sample(-60, 1000)
    early.checkedAtMs -= 1
    const target = sample(0, 50)
    const samples = [early, ...hourOf([10, 20, 30, 40, 50, 60]), target]

    expect(baselineAt(samples, target)).toMatchObject({
      sampleCount: 6,
      mean: 35,
    })
  })

  it('excludes every sample that shares the evaluated timestamp', () => {
    const first = sample(0, 9000)
    const second = sample(0, 7000)
    const samples = [...hourOf([10, 20, 30, 40, 50, 60]), first, second]
    const expected = {
      sampleCount: 6,
      mean: 35,
      standardDeviation: Math.sqrt(350),
    }

    expect(baselineAt(samples, first)).toEqual(expected)
    expect(baselineAt(samples, second)).toEqual(expected)
  })

  it('does not change earlier steps when later samples are added', () => {
    // Two hours of steady checks, so forecasts and bands are ready.
    const history = Array.from({ length: 24 }, (_, i) =>
      sample(-120 + i * 5, 100 + (i % 3) * 10),
    )
    const before = analyzeLatency(history)
    expect(before.at(-1)!.forecast?.upper).not.toBeNull()

    const after = analyzeLatency([
      ...history,
      sample(0, 10_000),
      sample(0, 20_000, 'timeout'),
      sample(5, 1),
    ])

    expect(after.slice(0, history.length)).toEqual(before)
  })

  it('excludes failed outcomes from the statistics and the count', () => {
    const target = sample(0, 50)
    const samples = [
      ...hourOf([10, 20, 30, 40, 50, 60]),
      sample(-5, 5000, 'timeout'),
      sample(-4, 900, 'http_error'),
      sample(-3, 0, 'network_error'),
      sample(-2, 300, 'response_read_error'),
      target,
    ]

    expect(baselineAt(samples, target)).toEqual({
      sampleCount: 6,
      mean: 35,
      standardDeviation: Math.sqrt(350),
    })
  })

  it('warms up while less than an hour of history exists, but reports the count', () => {
    const successes = [10, 20, 30, 40, 50, 60].map((d, i) =>
      sample(-59 + i * 5, d),
    )
    const target = sample(0, 50)

    expect(baselineAt([...successes, target], target)).toEqual({
      sampleCount: 6,
      mean: null,
      standardDeviation: null,
    })
  })

  it('counts a failed check as the start of observed history', () => {
    const successes = [10, 20, 30, 40, 50, 60].map((d, i) =>
      sample(-55 + i * 5, d),
    )
    const target = sample(0, 50)
    const samples = [sample(-60, 5000, 'timeout'), ...successes, target]

    expect(baselineAt(samples, target)).toMatchObject({
      sampleCount: 6,
      mean: 35,
    })
  })

  it('warms up with fewer than six successful samples in the window', () => {
    const target = sample(0, 50)
    const samples = [
      ...hourOf([10, 20, 30, 40, 50]),
      sample(-10, 5000, 'timeout'),
      target,
    ]

    expect(baselineAt(samples, target)).toEqual({
      sampleCount: 5,
      mean: null,
      standardDeviation: null,
    })
  })

  it('warms up again after a gap leaves too few recent samples', () => {
    const old = hourOf([10, 20, 30, 40, 50, 60]).map((s) => ({
      ...s,
      checkedAtMs: s.checkedAtMs - 180 * MIN,
    }))
    const recent = [sample(-20, 40), sample(-10, 50)]
    const target = sample(0, 50)

    expect(baselineAt([...old, ...recent, target], target)).toEqual({
      sampleCount: 2,
      mean: null,
      standardDeviation: null,
    })
  })

  it('keeps a flat baseline finite', () => {
    const target = sample(0, 100)
    const samples = [...hourOf([100, 100, 100, 100, 100, 100]), target]

    expect(baselineAt(samples, target)).toEqual({
      sampleCount: 6,
      mean: 100,
      standardDeviation: 0,
    })
  })

  it('reports an empty window for the first sample', () => {
    const only = sample(0, 50)

    expect(analyzeLatency([only])).toEqual([
      {
        sample: only,
        baseline: { sampleCount: 0, mean: null, standardDeviation: null },
        forecast: null,
        fast: false,
        alert: null,
      },
    ])
  })

  it('replays in timestamp order, then ID order, whatever the input order', () => {
    const a = { id: 2, checkedAtMs: T, durationMs: 1, outcome: 'success' }
    const b = { id: 1, checkedAtMs: T, durationMs: 2, outcome: 'success' }
    const c = { id: 0, checkedAtMs: T + MIN, durationMs: 3, outcome: 'success' }
    const input = [c, a, b] as LatencySample[]

    expect(analyzeLatency(input).map((step) => step.sample.id)).toEqual([
      1, 2, 0,
    ])
    expect(input.map((s) => s.id)).toEqual([0, 2, 1])
  })
})

// Every 5 minutes, ending 5 minutes before T, like the Cron schedule.
const every5 = (durations: number[]) =>
  durations.map((d, i) => sample((i - durations.length) * 5, d))
const flat = (count: number, durationMs = 100) =>
  every5(Array<number>(count).fill(durationMs))
const latest = (samples: LatencySample[]) => evaluateLatest(samples)!

describe('analyzeLatency forecast', () => {
  it('exports the documented constants', () => {
    expect({
      ALPHA,
      MIN_BASELINE_SAMPLES,
      MIN_FORECAST_ERRORS,
      BAND_RMSE_MULTIPLIER,
      MEAN_ALERT_DEVIATIONS,
      MIN_ALERT_DIFFERENCE_MS,
    }).toEqual({
      ALPHA: 0.3,
      MIN_BASELINE_SAMPLES: 6,
      MIN_FORECAST_ERRORS: 6,
      BAND_RMSE_MULTIPLIER: 2,
      MEAN_ALERT_DEVIATIONS: 3,
      MIN_ALERT_DIFFERENCE_MS: 50,
    })
  })

  it('smooths the window from its oldest success, without a band at first', () => {
    const target = sample(0, 500)
    const samples = [...hourOf([10, 20, 30, 40, 50, 60]), target]

    // 10, then 0.3 x + 0.7 level: 13, 18.1, 24.67, 32.269, 40.5883.
    const { forecast } = analyzeLatency(samples).at(-1)!
    expect(forecast!.value).toBeCloseTo(40.5883, 10)
    expect(forecast!.lower).toBeNull()
    expect(forecast!.upper).toBeNull()
  })

  it('is null while the baseline warms up', () => {
    const target = sample(0, 50)
    const samples = [...hourOf([10, 20, 30, 40, 50]), target]

    expect(latest(samples).forecast).toBeNull()
  })

  it('ignores failed checks when smoothing', () => {
    const target = sample(0, 500)
    const samples = [
      ...hourOf([10, 20, 30, 40, 50, 60]),
      sample(-5, 5000, 'timeout'),
      target,
    ]

    expect(latest(samples).forecast!.value).toBeCloseTo(40.5883, 10)
  })

  it('draws the band once six earlier successes have forecasts of their own', () => {
    // History starts at -120. Forecasts start at -60, so the check at -30 is
    // the first with six graded forecasts (-60 to -35) in its hour.
    const steps = analyzeLatency(flat(24))
    const at = (minutes: number) =>
      steps.find(({ sample }) => sample.checkedAtMs === T + minutes * MIN)!

    expect(at(-65).forecast).toBeNull()
    expect(at(-60).forecast).toEqual({ value: 100, lower: null, upper: null })
    expect(at(-35).forecast).toEqual({ value: 100, lower: null, upper: null })
    expect(at(-30).forecast).toEqual({ value: 100, lower: 100, upper: 100 })
  })

  it('sets the band at twice the RMSE of earlier forecast errors in the hour', () => {
    const steps = analyzeLatency(
      every5([
        120, 135, 110, 125, 100, 130, 115, 140, 105, 120, 120, 135,
      ]).concat(
        every5([110, 125, 100, 130, 115, 140, 105, 120]).map((s) => ({
          ...s,
          checkedAtMs: s.checkedAtMs + 40 * MIN,
        })),
      ),
    )
    const step = steps.at(-1)!
    const fromMs = step.sample.checkedAtMs - 60 * MIN
    const errors = steps
      .filter(
        (s) =>
          s.sample.checkedAtMs >= fromMs &&
          s.sample.checkedAtMs < step.sample.checkedAtMs &&
          s.forecast,
      )
      .map((s) => s.sample.durationMs - s.forecast!.value)
    const margin =
      2 * Math.sqrt(errors.reduce((a, e) => a + e * e, 0) / errors.length)

    expect(errors.length).toBeGreaterThanOrEqual(6)
    expect(step.forecast!.upper).toBeCloseTo(step.forecast!.value + margin, 10)
    expect(step.forecast!.lower).toBeCloseTo(step.forecast!.value - margin, 10)
  })

  it('does not grade the forecasts of failed checks', () => {
    const samples = [...flat(23), sample(0, 5000, 'timeout')]
    samples.splice(20, 0, {
      ...sample(0, 5000, 'timeout'),
      checkedAtMs: T - 13 * MIN,
    })

    const next = analyzeLatency([...samples, sample(5, 100)]).at(-1)!

    expect(next.forecast).toEqual({ value: 100, lower: 100, upper: 100 })
  })

  it('clamps the lower bound at zero', () => {
    const durations = [
      120, 135, 110, 125, 100, 130, 115, 140, 105, 120, 120, 135,
    ]
    const samples = every5([...durations, ...durations.slice(0, 6), 585, 120])

    const { forecast } = latest(samples)

    expect(forecast!.value - (forecast!.upper! - forecast!.value)).toBeLessThan(
      0,
    )
    expect(forecast!.lower).toBe(0)
  })
})

describe('analyzeLatency alerts', () => {
  it.each([
    ['a timeout', sample(0, 5000, 'timeout')],
    ['an HTTP 503', sample(0, 80, 'http_error')],
    ['a network error', sample(0, 3, 'network_error')],
    ['a body read error', sample(0, 90, 'response_read_error')],
  ])('raises a failure alert for %s', (_, failed) => {
    const step = latest([...flat(24), failed])

    expect(step.alert).toEqual({ reasons: ['failure'] })
    expect(step.fast).toBe(false)
  })

  it('raises a failure alert during warm-up', () => {
    const step = latest([sample(0, 5000, 'timeout')])

    expect(step.forecast).toBeNull()
    expect(step.alert).toEqual({ reasons: ['failure'] })
  })

  it('raises no alert for a success during warm-up, however slow', () => {
    expect(latest([...flat(5), sample(0, 9000)]).alert).toBeNull()
  })

  it('needs 50 ms over a flat baseline before either slow rule applies', () => {
    expect(latest([...flat(24), sample(0, 140)]).alert).toBeNull()
    expect(latest([...flat(24), sample(0, 149)]).alert).toBeNull()
    expect(latest([...flat(24), sample(0, 150)]).alert).toEqual({
      reasons: ['above_mean', 'above_forecast'],
    })
    expect(latest([...flat(24), sample(0, 160)]).alert).toEqual({
      reasons: ['above_mean', 'above_forecast'],
    })
  })

  it('raises one alert with both reasons for a spike', () => {
    const durations = [120, 135, 110, 125, 100, 130, 115, 140, 105, 120]
    const step = latest([
      ...every5([...durations, ...durations]),
      sample(0, 585),
    ])

    expect(
      step.baseline.mean! + 3 * step.baseline.standardDeviation!,
    ).toBeLessThan(585)
    expect(step.forecast!.upper).toBeLessThan(585)
    expect(step.alert).toEqual({ reasons: ['above_mean', 'above_forecast'] })
  })

  it('raises an above_forecast alert alone when the mean rule is not met', () => {
    // A steady decline from 600 ms: the mean lags far above the forecast.
    const decline = every5(Array.from({ length: 26 }, (_, i) => 600 - 20 * i))
    const step = latest([...decline, sample(0, 300)])

    // Forecast 145.7 with upper 277.2. Mean 210 with 3 SD of 216.3.
    expect(step.forecast!.upper).toBeLessThan(300)
    expect(
      step.baseline.mean! + 3 * step.baseline.standardDeviation!,
    ).toBeGreaterThan(300)
    expect(step.alert).toEqual({ reasons: ['above_forecast'] })
  })

  it('raises an above_mean alert alone before the band is ready', () => {
    // Forecasts start at -60 but the band needs six graded ones first.
    const step = latest([...flat(13), sample(0, 400)])

    expect(step.forecast).toEqual({ value: 100, lower: null, upper: null })
    expect(step.alert).toEqual({ reasons: ['above_mean'] })
  })

  it('marks a fast success below the band without an alert', () => {
    const flatStep = latest([...flat(24), sample(0, 60)])
    expect(flatStep).toMatchObject({ fast: true, alert: null })

    const durations = [120, 135, 110, 125, 100, 130, 115, 140, 105, 120]
    const noisy = latest([
      ...every5([...durations, ...durations]),
      sample(0, 30),
    ])
    expect(noisy.forecast!.lower).toBeGreaterThan(30)
    expect(noisy).toMatchObject({ fast: true, alert: null })
  })

  it('does not mark a success inside the band or without a band', () => {
    expect(latest([...flat(24), sample(0, 100)])).toMatchObject({
      fast: false,
      alert: null,
    })
    expect(latest([...flat(13), sample(0, 1)]).fast).toBe(false)
  })
})

describe('forecastAt', () => {
  it('forecasts a later time from the hour before it', () => {
    const steps = analyzeLatency(flat(24))

    expect(forecastAt(steps, T)).toEqual({ value: 100, lower: 100, upper: 100 })
  })

  it('leaves out checks older than the hour before it', () => {
    const steps = analyzeLatency([
      ...hourOf([10, 20, 30, 40, 50, 60]).map((s) => ({
        ...s,
        checkedAtMs: s.checkedAtMs - 5 * MIN,
      })),
    ])

    // The hour before T no longer holds the success at -65.
    expect(forecastAt(steps, T)).toBeNull()
    expect(forecastAt(steps, T - 5 * MIN)!.value).toBeCloseTo(40.5883, 10)
  })

  it('is null without history', () => {
    expect(forecastAt([], T)).toBeNull()
  })
})

describe('known earlier history', () => {
  // The first sample is 59 minutes before the evaluated check.
  const samples = () => [
    ...[10, 20, 30, 40, 50, 60].map((d, i) => sample(-59 + i * 10, d)),
    sample(0, 50),
  ]

  it('counts an earlier saved check that is not among the samples', () => {
    expect(latest(samples()).baseline.mean).toBeNull()
    expect(
      evaluateLatest(samples(), { historyStartMs: T - 3 * 60 * MIN })!.baseline
        .mean,
    ).toBe(35)
  })

  it('applies to forecastAt too', () => {
    const list = samples().slice(0, 6)
    const steps = analyzeLatency(list)

    expect(forecastAt(steps, T)).toBeNull()
    expect(
      forecastAt(steps, T, { historyStartMs: T - 3 * 60 * MIN }),
    ).not.toBeNull()
  })
})

describe('evaluateLatest', () => {
  it('returns null without samples', () => {
    expect(evaluateLatest([])).toBeNull()
  })

  it('returns the step of the newest sample by time, then ID', () => {
    const newest = sample(0, 400)
    const samples: LatencySample[] = [newest, ...flat(24)]
    const step: LatencyStep<LatencySample> = evaluateLatest(samples)!

    expect(step.sample).toBe(newest)
    expect(step).toEqual(analyzeLatency(samples).at(-1))
    expect(step.alert).toEqual({ reasons: ['above_mean', 'above_forecast'] })
  })
})

// Recorded for the README: one-step errors of the smoothed forecast against
// the previous successful duration, over the same checks.
describe('forecast against the last observation', () => {
  it('has lower errors on a noisy series with a spike and a level shift', () => {
    const noise = [0, 15, -10, 5, -20, 10, -5, 20, -15, 0]
    const samples = Array.from({ length: 36 }, (_, i) =>
      sample(
        i * 5,
        (i < 24 ? 120 : 160) + noise[i % 10] + (i === 18 ? 480 : 0),
      ),
    )
    const steps = analyzeLatency(samples)

    const smoothed: number[] = []
    const naive: number[] = []
    steps.forEach(({ sample, forecast }, i) => {
      if (!forecast) return
      smoothed.push(sample.durationMs - forecast.value)
      naive.push(sample.durationMs - samples[i - 1].durationMs)
    })
    const rmse = (e: number[]) =>
      Math.sqrt(e.reduce((sum, x) => sum + x * x, 0) / e.length)
    const mae = (e: number[]) =>
      e.reduce((sum, x) => sum + Math.abs(x), 0) / e.length

    expect(smoothed).toHaveLength(24)
    expect(rmse(smoothed)).toBeCloseTo(102.99, 2)
    expect(mae(smoothed)).toBeCloseTo(45.43, 2)
    expect(rmse(naive)).toBeCloseTo(133.01, 2)
    expect(mae(naive)).toBeCloseTo(56.04, 2)
  })
})
