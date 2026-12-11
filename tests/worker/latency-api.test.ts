import { reset, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiError } from '../../src/shared/checks'
import type { LatencySeries } from '../../src/shared/latency'
import worker from '../../src/worker/index'
import type { CheckResult } from '../../src/worker/monitor/check'
import { getMonitor } from '../../src/worker/storage/monitor-object'
import {
  insertCheck,
  LATENCY_ROWS_SQL,
  listLatencyRows,
  PREVIOUS_LATENCY_ROW_SQL,
} from '../../src/worker/storage/queries'

const TARGET = 'https://target.test/anything'
const testEnv = { ...env, TARGET_URL: TARGET } as unknown as Env

const NOW = Date.UTC(2026, 0, 3, 12)
const MIN = 60_000
const HOUR = 60 * MIN
const VIEW_START = NOW - 24 * HOUR

// The subquery walks the time index down from the range, at most `limit`
// rows, and the outer query takes the newest of them for the target.
const PREVIOUS_PLAN = [
  'CO-ROUTINE (subquery-1)',
  'SEARCH checks USING INDEX checks_checked_at_idx (checked_at_ms<?)',
  'SEARCH (subquery-1)',
]

const success: CheckResult = {
  targetUrl: TARGET,
  checkedAtMs: NOW,
  durationMs: 40,
  statusCode: 200,
  outcome: 'success',
  requestJson: '{"id":"1"}',
  responseBody: 'private body',
  responseContentType: 'text/plain',
  responseSizeBytes: 12,
  responseTruncated: false,
  errorMessage: null,
}

const timeout: CheckResult = {
  ...success,
  durationMs: 5000,
  statusCode: null,
  outcome: 'timeout',
  responseBody: null,
  responseContentType: null,
  responseSizeBytes: null,
  errorMessage: 'The operation was aborted',
}

// Saves the rows in the given order, so IDs run from 1.
async function seed(rows: Partial<CheckResult>[]) {
  await runInDurableObject(getMonitor(env), (_, { storage }) => {
    for (const row of rows) insertCheck(storage.sql, { ...success, ...row })
  })
}

// Successes at the given offsets in minutes from `atMs`, with these durations.
const successes = (atMs: number, entries: [number, number][]) =>
  entries.map(([minutes, durationMs]) => ({
    checkedAtMs: atMs + minutes * MIN,
    durationMs,
  }))

// The hour before `atMs`, with a hand-calculated baseline of mean 35 and
// standard deviation sqrt(350).
const hourBefore = (atMs: number) =>
  successes(atMs, [
    [-60, 10],
    [-50, 20],
    [-40, 30],
    [-30, 40],
    [-20, 50],
    [-10, 60],
  ])
const READY = { sampleCount: 6, mean: 35, standardDeviation: Math.sqrt(350) }

async function series(bindings: Env = testEnv) {
  const response = await worker.fetch(
    new Request('https://monitor.test/api/v1/latency'),
    bindings,
  )
  expect(response.status).toBe(200)
  return response.json<LatencySeries>()
}

const ids = (body: LatencySeries) => body.points.map((point) => point.id)

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await reset()
})

describe('GET /api/v1/latency', () => {
  it('returns an empty series with partial history for an empty database', async () => {
    expect(await series()).toEqual({
      snapshotAt: '2026-01-03T12:00:00.000Z',
      viewStart: '2026-01-02T12:00:00.000Z',
      targetUrl: TARGET,
      demo: false,
      partialHistory: true,
      points: [],
      nextForecast: null,
    })
  })

  it('returns points without payloads and with the baseline from the hour before', async () => {
    await seed([
      ...hourBefore(NOW),
      { ...timeout, checkedAtMs: NOW - 5 * MIN },
      { checkedAtMs: NOW, durationMs: 300 },
    ])

    const body = await series()

    expect(body.points.at(-2)).toEqual({
      id: '7',
      checkedAt: '2026-01-03T11:55:00.000Z',
      durationMs: 5000,
      outcome: 'timeout',
      statusCode: null,
      baseline: { sampleCount: 6, mean: null, standardDeviation: null },
      forecast: null,
      fast: false,
      alert: { reasons: ['failure'] },
    })
    expect(body.points.at(-1)).toEqual({
      id: '8',
      checkedAt: '2026-01-03T12:00:00.000Z',
      durationMs: 300,
      outcome: 'success',
      statusCode: 200,
      baseline: READY,
      // 10, then 0.3 x + 0.7 level through 20 to 60. No graded forecasts yet.
      forecast: {
        value: expect.closeTo(40.5883, 10),
        lower: null,
        upper: null,
      },
      fast: false,
      alert: { reasons: ['above_mean'] },
    })
    // From the hour before 12:05: 20, then 0.3 x + 0.7 level through 30 to
    // 60 and 300: 23, 28.1, 34.67, 42.269, 119.5883.
    expect(body.nextForecast).toEqual({
      at: '2026-01-03T12:05:00.000Z',
      value: expect.closeTo(119.5883, 10),
      lower: null,
      upper: null,
    })
    expect(JSON.stringify(body)).not.toMatch(
      /private body|requestJson|responseBody|aborted/,
    )
  })

  it('returns only the 24-hour view and uses two earlier hours for warm-up', async () => {
    await seed([
      // Before the lookback: neither read nor returned.
      { checkedAtMs: VIEW_START - 2 * HOUR - 1, durationMs: 9999 },
      // The lookback: read for the baseline, not returned.
      { checkedAtMs: VIEW_START - 2 * HOUR, durationMs: 9999 },
      ...hourBefore(VIEW_START),
      {
        checkedAtMs: VIEW_START - 1,
        durationMs: 9999,
        outcome: 'http_error',
        statusCode: 503,
      },
      // The view, both bounds included.
      { checkedAtMs: VIEW_START },
      { checkedAtMs: NOW },
      // After the snapshot.
      { checkedAtMs: NOW + 1 },
    ])

    const body = await series()

    expect(ids(body)).toEqual(['10', '11'])
    expect(body.points[0].baseline).toEqual(READY)
    expect(body.partialHistory).toBe(false)
  })

  it('keeps checks of earlier targets out of the points and the baseline', async () => {
    const other = 'https://old.test/anything'
    await seed([
      ...hourBefore(NOW),
      ...successes(NOW, [
        [-55, 5000],
        [-45, 5000],
        [-35, 5000],
      ]).map((row) => ({ ...row, targetUrl: other })),
      { checkedAtMs: NOW, targetUrl: other },
      { checkedAtMs: NOW },
    ])

    const body = await series()

    expect(ids(body)).toEqual(['1', '2', '3', '4', '5', '6', '11'])
    expect(body.points.at(-1)!.baseline).toEqual(READY)
    expect(JSON.stringify(body)).not.toContain('old.test')
  })

  it('orders checks with the same time by ID and gives them the same baseline', async () => {
    await seed([
      { checkedAtMs: NOW, durationMs: 900 },
      ...hourBefore(NOW),
      { checkedAtMs: NOW, durationMs: 800 },
    ])

    const body = await series()

    expect(ids(body)).toEqual(['2', '3', '4', '5', '6', '7', '1', '8'])
    expect(body.points[6].baseline).toEqual(READY)
    expect(body.points[7].baseline).toEqual(READY)
  })

  it('reports a failure with its status, even during warm-up', async () => {
    await seed([
      { ...timeout, checkedAtMs: NOW - 5 * MIN },
      {
        checkedAtMs: NOW,
        durationMs: 80,
        outcome: 'http_error',
        statusCode: 503,
      },
    ])

    const [timedOut, unavailable] = (await series()).points

    expect(timedOut).toMatchObject({
      outcome: 'timeout',
      statusCode: null,
      forecast: null,
      alert: { reasons: ['failure'] },
    })
    expect(unavailable).toMatchObject({
      outcome: 'http_error',
      statusCode: 503,
      forecast: null,
      alert: { reasons: ['failure'] },
    })
  })

  describe('partial history', () => {
    const LOOKBACK_START = VIEW_START - 2 * HOUR

    it('is false when the oldest check is exactly at the start of the lookback', async () => {
      await seed([{ checkedAtMs: LOOKBACK_START }, { checkedAtMs: NOW }])

      expect((await series()).partialHistory).toBe(false)
    })

    it('is true when the oldest check is later and none is saved before it', async () => {
      await seed([{ checkedAtMs: LOOKBACK_START + 1 }, { checkedAtMs: NOW }])

      expect((await series()).partialHistory).toBe(true)
    })

    it('is false when the target has a check before the lookback', async () => {
      await seed([
        { checkedAtMs: LOOKBACK_START - 3 * HOUR },
        { checkedAtMs: LOOKBACK_START + 3 * MIN },
        { checkedAtMs: NOW },
      ])

      expect((await series()).partialHistory).toBe(false)
    })

    it('is true when only another target has a check before the lookback', async () => {
      await seed([
        { checkedAtMs: LOOKBACK_START - 1, targetUrl: 'https://old.test/' },
        { checkedAtMs: NOW },
      ])

      expect((await series()).partialHistory).toBe(true)
    })

    it('looks back over at most 400 checks before the lookback', async () => {
      const earlier = (others: number) => [
        { checkedAtMs: LOOKBACK_START - 1000 },
        ...Array.from({ length: others }, (_, i) => ({
          checkedAtMs: LOOKBACK_START - others + i,
          targetUrl: 'https://old.test/',
        })),
        { checkedAtMs: NOW },
      ]

      await seed(earlier(399))
      expect((await series()).partialHistory).toBe(false)

      await reset()
      await seed(earlier(400))
      expect((await series()).partialHistory).toBe(true)
    })

    it('counts a check before the lookback as observed history', async () => {
      await seed([
        { ...timeout, checkedAtMs: VIEW_START - 3 * HOUR },
        // The oldest check read is only 59 minutes before the view.
        ...successes(VIEW_START, [
          [-59, 10],
          [-49, 20],
          [-39, 30],
          [-29, 40],
          [-19, 50],
          [-9, 60],
        ]),
        { checkedAtMs: VIEW_START },
      ])

      const [point] = (await series()).points

      expect(point.baseline).toEqual(READY)
    })
  })

  describe('next forecast', () => {
    // Every five minutes for two hours up to the snapshot, all 100 ms.
    const steady = () =>
      Array.from({ length: 25 }, (_, i) => ({
        checkedAtMs: NOW - (24 - i) * 5 * MIN,
        durationMs: 100,
      }))

    it.each([
      ['on a boundary', 0],
      ['between boundaries', 2.5 * MIN],
      ['just before a boundary', 5 * MIN - 1],
    ])('is for the next five-minute boundary %s', async (_, offsetMs) => {
      await seed(steady())
      vi.setSystemTime(NOW + offsetMs)

      expect((await series()).nextForecast).toEqual({
        at: '2026-01-03T12:05:00.000Z',
        value: 100,
        lower: 100,
        upper: 100,
      })
    })

    it('is null while the hour before the boundary has too few successes', async () => {
      // From 11:05, only 11:05 to 11:25 remain.
      await seed(steady().slice(0, 18))

      expect((await series()).nextForecast).toBeNull()
    })
  })

  describe('row cap', () => {
    // Every 3 minutes from the start of the lookback, so the oldest rows
    // reach back far enough that only the cap can make the history partial.
    const everyThreeMinutes = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        checkedAtMs: VIEW_START - 2 * HOUR + i * 3 * MIN,
      }))

    it('reads 400 rows without marking partial history', async () => {
      await seed(everyThreeMinutes(400))

      const body = await series()

      expect(body.partialHistory).toBe(false)
      // Rows 41 onwards are in the view.
      expect(body.points).toHaveLength(360)
      expect(body.points.at(-1)!.id).toBe('400')
    })

    it('marks partial history when more rows match than the cap', async () => {
      await seed(everyThreeMinutes(401))

      const body = await series()

      expect(body.partialHistory).toBe(true)
      expect(body.points).toHaveLength(361)
      expect(body.points.at(-1)!.id).toBe('401')
    })

    it('keeps the newest rows', async () => {
      await seed(
        Array.from({ length: 401 }, (_, i) => ({
          checkedAtMs: NOW - (400 - i) * MIN,
        })),
      )

      const body = await series()

      expect(body.points).toHaveLength(400)
      expect(body.points[0].id).toBe('2')
      expect(body.points.at(-1)!.id).toBe('401')
      expect(body.partialHistory).toBe(true)
    })

    it('does not count earlier history across checks the cap dropped', async () => {
      await seed([
        { checkedAtMs: VIEW_START - 3 * HOUR },
        ...Array.from({ length: 401 }, (_, i) => ({
          checkedAtMs: NOW - (400 - i) * MIN,
        })),
      ])

      const { points } = await series()

      // The oldest kept check is the start of observed history, so the
      // checks in the hour after it warm up even with many samples.
      expect(points[10].baseline).toEqual({
        sampleCount: 10,
        mean: null,
        standardDeviation: null,
      })
      expect(points[60].baseline.mean).toBe(40)
    })
  })

  it('shows the configured target without its query string or credentials', async () => {
    const body = await series({
      ...testEnv,
      TARGET_URL: 'https://user:hunter2@target.test/anything?token=hunter2',
    } as unknown as Env)

    expect(body.targetUrl).toBe(TARGET)
  })

  describe('failures', () => {
    const silence = () =>
      vi.spyOn(console, 'error').mockImplementation(() => {})

    it('answers a storage error with a safe 500', async () => {
      const error = silence()
      const failing = {
        ...testEnv,
        MONITOR: {
          getByName: () => ({
            listLatencyRows: async () => {
              throw new Error('disk full at /secret/path')
            },
          }),
        },
      } as unknown as Env

      const response = await worker.fetch(
        new Request('https://monitor.test/api/v1/latency'),
        failing,
      )

      expect(response.status).toBe(500)
      expect(await response.json<ApiError>()).toEqual({
        error: { code: 'internal_error', message: 'Something went wrong' },
      })
      expect(error).toHaveBeenCalledWith({
        event: 'api.failed',
        path: '/api/v1/latency',
        errorName: 'Error',
      })
      expect(JSON.stringify(error.mock.calls)).not.toContain('secret')
    })

    it('answers an unusable target with a safe 500', async () => {
      silence()

      const response = await worker.fetch(
        new Request('https://monitor.test/api/v1/latency'),
        { ...testEnv, TARGET_URL: 'hunter2' } as unknown as Env,
      )

      expect(response.status).toBe(500)
      expect(await response.text()).not.toContain('hunter2')
    })
  })
})

describe('GET /api/v1/latency?demo=spike', () => {
  // No storage at all: any use of the binding throws.
  const noStorage = {
    ...testEnv,
    MONITOR: {
      getByName: () => {
        throw new Error('storage used by the demo')
      },
    },
  } as unknown as Env

  const demo = async (query = '?demo=spike', bindings = noStorage) => {
    const response = await worker.fetch(
      new Request(`https://monitor.test/api/v1/latency${query}`),
      bindings,
    )
    return { status: response.status, body: await response.json() }
  }

  const reasonsOf = (body: LatencySeries) =>
    body.points.flatMap(({ alert }) => (alert ? [alert.reasons] : []))

  it('serves a labelled synthetic series without storage or logs', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const { status, body } = await demo()

    expect(status).toBe(200)
    const series = body as LatencySeries
    expect(series).toMatchObject({
      demo: true,
      snapshotAt: '2026-01-03T12:00:00.000Z',
      viewStart: '2026-01-02T12:00:00.000Z',
      targetUrl: 'https://demo.invalid/latency-spike',
      partialHistory: false,
      nextForecast: { at: '2026-01-03T12:05:00.000Z' },
    })
    expect(series.nextForecast?.lower).not.toBeNull()
    expect(log).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('fills the view every five minutes up to the boundary before the request', async () => {
    vi.setSystemTime(NOW + 2 * MIN + 30_000)

    const series = (await demo()).body as LatencySeries

    expect(series.snapshotAt).toBe('2026-01-03T12:02:30.000Z')
    expect(series.points.at(-1)?.checkedAt).toBe('2026-01-03T12:00:00.000Z')
    expect(series.points[0].checkedAt).toBe('2026-01-02T12:05:00.000Z')
    expect(series.points).toHaveLength(288)
    // Every point has its baseline: the lookback is full.
    expect(series.points.every(({ baseline }) => baseline.mean !== null)).toBe(
      true,
    )
  })

  it('holds a slow spike, a timeout, an HTTP 503, a fast point and recovery', async () => {
    const series = (await demo()).body as LatencySeries

    expect(reasonsOf(series)).toEqual([
      ['above_mean', 'above_forecast'],
      ['failure'],
      ['failure'],
    ])
    const alerting = series.points.filter(({ alert }) => alert)
    expect(
      alerting.map(({ outcome, statusCode, durationMs }) => ({
        outcome,
        statusCode,
        durationMs,
      })),
    ).toEqual([
      { outcome: 'success', statusCode: 200, durationMs: 900 },
      { outcome: 'timeout', statusCode: null, durationMs: 5000 },
      { outcome: 'http_error', statusCode: 503, durationMs: 84 },
    ])
    const fast = series.points.filter((point) => point.fast)
    expect(fast).toEqual([
      expect.objectContaining({
        outcome: 'success',
        durationMs: 60,
        alert: null,
      }),
    ])
    // The checks after the last failure recover to normal successes.
    const last = series.points.indexOf(alerting.at(-1)!)
    const after = series.points.slice(last + 1)
    expect(after.length).toBeGreaterThan(6)
    expect(after.every(({ outcome }) => outcome === 'success')).toBe(true)
  })

  it('gives the same body for the same request time', async () => {
    const first = await demo()
    const second = await demo()

    expect(second.body).toEqual(first.body)
  })

  it.each([
    '?demo=',
    '?demo=SPIKE',
    '?demo=spike2',
    '?demo=failure',
    '?demo=spike&demo=other',
  ])('refuses %s with a 400', async (query) => {
    const { status, body } = await demo(query)

    expect(status).toBe(400)
    expect(body).toEqual({
      error: {
        code: 'invalid_request',
        message: 'demo must be spike',
      },
    })
  })
})

// `rowsRead` counts what SQLite scanned, not only what a query returned.
// https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
describe('latency read cost', () => {
  const params = {
    targetUrl: TARGET,
    fromMs: VIEW_START - 2 * HOUR,
    toMs: NOW,
    limit: 400,
  }

  const planOf = (sql: SqlStorage, query: string, ...values: unknown[]) =>
    sql
      .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...values)
      .toArray()
      .map((row) => row.detail)

  it('walks the time index without a sort', async () => {
    await runInDurableObject(getMonitor(env), (_, { storage }) => {
      expect(
        planOf(
          storage.sql,
          LATENCY_ROWS_SQL,
          params.fromMs,
          params.toMs,
          params.targetUrl,
          params.limit + 1,
        ),
      ).toEqual([
        'SEARCH checks USING INDEX checks_checked_at_idx (checked_at_ms>? AND checked_at_ms<?)',
      ])
      expect(
        planOf(
          storage.sql,
          PREVIOUS_LATENCY_ROW_SQL,
          params.fromMs,
          params.limit,
          params.targetUrl,
        ),
      ).toEqual(PREVIOUS_PLAN)
    })
  })

  // Counts the rows each statement scanned.
  function readCost(
    storage: DurableObjectStorage,
    seedRows: (insert: (row: Partial<CheckResult>) => void) => void,
  ) {
    seedRows((row) => insertCheck(storage.sql, { ...success, ...row }))
    const reads: SqlStorageCursor<Record<string, SqlStorageValue>>[] = []
    const counting = {
      exec: (query: string, ...values: unknown[]) => {
        const result = storage.sql.exec(query, ...values)
        reads.push(result)
        return result
      },
    } as unknown as SqlStorage
    const result = listLatencyRows(counting, params)
    return { result, rowsRead: reads.map((read) => read.rowsRead) }
  }

  it('reads only rows inside the time bounds and the cap', async () => {
    await runInDurableObject(getMonitor(env), (_, { storage }) => {
      const { result, rowsRead } = readCost(storage, (insert) => {
        // 2000 rows before the lookback, 500 inside it.
        for (let i = 0; i < 2000; i++) {
          insert({ checkedAtMs: params.fromMs - 1 - i })
        }
        for (let i = 0; i < 500; i++) insert({ checkedAtMs: NOW - i * MIN })
      })

      expect(result.rows).toHaveLength(400)
      expect(result.capped).toBe(true)
      expect(result.previousMs).toBe(params.fromMs - 1)
      // The range up to the cap, then at most `limit` checks before it.
      expect(rowsRead).toHaveLength(2)
      expect(rowsRead[0]).toBeLessThanOrEqual(401)
      expect(rowsRead[1]).toBeLessThanOrEqual(400)
    })
  })

  it('also visits checks of other targets inside the range', async () => {
    await runInDurableObject(getMonitor(env), (_, { storage }) => {
      const { result, rowsRead } = readCost(storage, (insert) => {
        // 300 checks of the target and 300 of another, interleaved.
        for (let i = 0; i < 300; i++) {
          insert({ checkedAtMs: NOW - i * MIN })
          insert({ checkedAtMs: NOW - i * MIN, targetUrl: 'https://old.test/' })
        }
      })

      expect(result.rows).toHaveLength(300)
      expect(result.capped).toBe(false)
      // The index walk is by time only, so it reads every check in the
      // range, whatever its target, until the cap of the target is reached.
      expect(rowsRead[0]).toBeGreaterThan(401)
      expect(rowsRead[0]).toBeLessThanOrEqual(600)
    })
  })

  it('stops looking for an earlier check after 400 checks of other targets', async () => {
    await runInDurableObject(getMonitor(env), (_, { storage }) => {
      const { result, rowsRead } = readCost(storage, (insert) => {
        insert({ checkedAtMs: params.fromMs - 5000 })
        for (let i = 0; i < 2000; i++) {
          insert({
            checkedAtMs: params.fromMs - 1 - i,
            targetUrl: 'https://old.test/',
          })
        }
      })

      expect(result).toEqual({ rows: [], capped: false, previousMs: null })
      expect(rowsRead[1]).toBeLessThanOrEqual(400)
    })
  })
})
