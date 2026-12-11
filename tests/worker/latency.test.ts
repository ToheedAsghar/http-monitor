import { describe, expect, it } from 'vitest'
import {
  analyzeLatency,
  type LatencySample,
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

  it('does not change earlier baselines when later samples are added', () => {
    const history = [...hourOf([10, 20, 30, 40, 50, 60]), sample(0, 70)]
    const before = analyzeLatency(history).map((step) => step.baseline)

    const after = analyzeLatency([
      ...history,
      sample(1, 10_000),
      sample(5, 20_000),
    ]).map((step) => step.baseline)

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
