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
} from '../../src/worker/storage/queries'

const TARGET = 'https://target.test/anything'
const testEnv = { ...env, TARGET_URL: TARGET } as unknown as Env

const NOW = Date.UTC(2026, 0, 3, 12)
const MIN = 60_000
const HOUR = 60 * MIN
const VIEW_START = NOW - 24 * HOUR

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
      partialHistory: true,
      points: [],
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
    })
    expect(body.points.at(-1)).toEqual({
      id: '8',
      checkedAt: '2026-01-03T12:00:00.000Z',
      durationMs: 300,
      outcome: 'success',
      statusCode: 200,
      baseline: READY,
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

  it('marks partial history when the oldest check is later than an hour before the view', async () => {
    await seed([{ checkedAtMs: VIEW_START - HOUR + 1 }, { checkedAtMs: NOW }])

    expect((await series()).partialHistory).toBe(true)
  })

  it('has full history when the oldest check is exactly an hour before the view', async () => {
    await seed([{ checkedAtMs: VIEW_START - HOUR }, { checkedAtMs: NOW }])

    expect((await series()).partialHistory).toBe(false)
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

// `rowsRead` counts what SQLite scanned, not only what a query returned.
// https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
describe('latency read cost', () => {
  const params = {
    targetUrl: TARGET,
    fromMs: VIEW_START - 2 * HOUR,
    toMs: NOW,
    limit: 400,
  }

  it('walks the time index without a sort', async () => {
    await runInDurableObject(getMonitor(env), (_, { storage }) => {
      const plan = storage.sql
        .exec<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${LATENCY_ROWS_SQL}`,
          params.fromMs,
          params.toMs,
          params.targetUrl,
          params.limit + 1,
        )
        .toArray()
        .map((row) => row.detail)

      expect(plan).toEqual([
        'SEARCH checks USING INDEX checks_checked_at_idx (checked_at_ms>? AND checked_at_ms<?)',
      ])
    })
  })

  it('reads only rows inside the time bounds and the cap', async () => {
    await runInDurableObject(getMonitor(env), (_, { storage }) => {
      // 2000 rows before the lookback, 500 inside it.
      for (let i = 0; i < 2000; i++) {
        insertCheck(storage.sql, {
          ...success,
          checkedAtMs: params.fromMs - 1 - i,
        })
      }
      for (let i = 0; i < 500; i++) {
        insertCheck(storage.sql, { ...success, checkedAtMs: NOW - i * MIN })
      }
      const reads: SqlStorageCursor<Record<string, SqlStorageValue>>[] = []
      const counting = {
        exec: (query: string, ...values: unknown[]) => {
          const result = storage.sql.exec(query, ...values)
          reads.push(result)
          return result
        },
      } as unknown as SqlStorage

      const { rows, capped } = listLatencyRows(counting, params)

      expect(rows).toHaveLength(400)
      expect(capped).toBe(true)
      expect(reads).toHaveLength(1)
      expect(reads[0].rowsRead).toBeLessThanOrEqual(401)
    })
  })
})
