import {
  createScheduledController,
  reset,
  runInDurableObject,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckDetail, CheckList } from '../../src/shared/checks'
import worker from '../../src/worker/index'
import type { CheckResult } from '../../src/worker/monitor/check'
import { getMonitor } from '../../src/worker/storage/monitor-object'
import { insertCheck } from '../../src/worker/storage/queries'
import {
  applyRetention,
  RETENTION_BATCH_SIZE,
} from '../../src/worker/storage/retention'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 5, 1, 12)

// Inserts `count` rows a millisecond apart, ending at `newestMs`.
function seed(
  sql: SqlStorage,
  count: number,
  newestMs: number,
  body: string | null = 'hello',
) {
  sql.exec(
    `WITH RECURSIVE n(i) AS (
       SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?1
     )
     INSERT INTO checks (
       target_url, checked_at_ms, duration_ms, status_code, outcome,
       request_json, response_body, response_content_type,
       response_size_bytes
     )
     SELECT 'https://target.test/anything', ?2 - i, 43, 200, 'success',
       '{"id":"1"}', ?3, 'text/plain', 5
     FROM n`,
    count,
    newestMs,
    body,
  )
}

const saved = (checkedAtMs: number, responseBody: string): CheckResult => ({
  targetUrl: 'https://target.test/anything',
  checkedAtMs,
  durationMs: 43,
  statusCode: 200,
  outcome: 'success',
  requestJson: '{"id":"1"}',
  responseBody,
  responseContentType: 'text/plain',
  responseSizeBytes: responseBody.length,
  responseTruncated: false,
  errorMessage: null,
})

const count = (sql: SqlStorage, where = '1') =>
  sql
    .exec<{ n: number }>(`SELECT count(*) AS n FROM checks WHERE ${where}`)
    .one().n

const inMonitor = <T>(run: (storage: DurableObjectStorage) => T) =>
  runInDurableObject(getMonitor(env), (_, state) => run(state.storage))

const request = (path: string) =>
  worker.fetch(new Request(`https://monitor.test${path}`), env)

const detail = async (id: number) =>
  (await request(`/api/v1/checks/${id}`)).json<CheckDetail>()

afterEach(async () => {
  await reset()
})

describe('applyRetention', () => {
  it.each([
    ['exactly 7 days', 7 * DAY, 'hello', 0],
    ['older than 7 days', 7 * DAY + 1, null, 1],
  ])('treats a body %s old correctly', async (_, age, body, expired) => {
    await inMonitor((storage) => {
      seed(storage.sql, 1, NOW - age)
      applyRetention(storage, NOW)

      expect(storage.sql.exec('SELECT * FROM checks').one()).toMatchObject({
        response_body: body,
        response_body_expired: expired,
      })
    })
  })

  it.each([
    ['exactly 90 days', 90 * DAY, 1],
    ['older than 90 days', 90 * DAY + 1, 0],
  ])('treats a record %s old correctly', async (_, age, kept) => {
    await inMonitor((storage) => {
      seed(storage.sql, 1, NOW - age)
      applyRetention(storage, NOW)

      expect(count(storage.sql)).toBe(kept)
    })
  })

  it('keeps the metadata of an expired body and leaves an absent one unmarked', async () => {
    await inMonitor((storage) => {
      seed(storage.sql, 1, NOW - 8 * DAY)
      seed(storage.sql, 1, NOW - 8 * DAY, null)
    })
    const before = [await detail(1), await detail(2)]

    await getMonitor(env).applyRetention(NOW)

    expect(await detail(1)).toEqual({
      ...before[0],
      responseBody: null,
      responseBodyExpired: true,
    })
    expect(await detail(2)).toEqual(before[1])
  })

  it('runs once per UTC day', async () => {
    await inMonitor((storage) => {
      const midnight = Date.UTC(2026, 5, 2)
      applyRetention(storage, midnight - 2)
      seed(storage.sql, 1, midnight - 8 * DAY)

      expect(applyRetention(storage, midnight - 1)).toBeNull()
      expect(count(storage.sql, 'response_body IS NULL')).toBe(0)

      expect(applyRetention(storage, midnight)).toEqual({
        deleted: 0,
        cleared: 1,
      })
    })
  })

  it('works through a backlog in bounded batches, then stops for the day', async () => {
    const extra = 3
    const recent = 2 * RETENTION_BATCH_SIZE + extra
    await inMonitor((storage) => {
      seed(storage.sql, RETENTION_BATCH_SIZE + extra, NOW - 100 * DAY)
      seed(storage.sql, recent, NOW - 10 * DAY)

      // The oldest rows go first, and the clear batch starts with what is left
      // of them.
      expect(applyRetention(storage, NOW)).toEqual({
        deleted: RETENTION_BATCH_SIZE,
        cleared: RETENTION_BATCH_SIZE,
      })
      expect(applyRetention(storage, NOW)).toEqual({
        deleted: extra,
        cleared: RETENTION_BATCH_SIZE,
      })
      expect(applyRetention(storage, NOW)).toEqual({
        deleted: 0,
        cleared: 2 * extra,
      })
      expect(applyRetention(storage, NOW)).toBeNull()
      expect(count(storage.sql)).toBe(recent)
      expect(count(storage.sql, 'response_body_expired = 1')).toBe(recent)
    })
  })

  // `workerd` cannot open the temporary file that one statement over many large
  // rows would need. Bodies this size sit in the table pages or beside them.
  it.each([2000, 65_536])(
    'cleans up a full batch of %i byte bodies',
    async (bytes) => {
      const body = 'a'.repeat(bytes)
      // Saved a few at a time, as one transaction cannot hold them all.
      for (let from = 0; from < RETENTION_BATCH_SIZE; from += 10) {
        await inMonitor((storage) => {
          for (let i = from; i < from + 10; i++) {
            for (const age of [100 * DAY, 10 * DAY]) {
              insertCheck(storage.sql, saved(NOW - age - i, body))
            }
          }
        })
      }

      expect(await getMonitor(env).applyRetention(NOW)).toEqual({
        deleted: RETENTION_BATCH_SIZE,
        cleared: RETENTION_BATCH_SIZE,
      })
    },
  )

  it('does not read rows it has already dealt with', async () => {
    await inMonitor((storage) => {
      seed(storage.sql, 3 * RETENTION_BATCH_SIZE, NOW - 10 * DAY)
      while (applyRetention(storage, NOW) !== null);
      seed(storage.sql, 1, NOW - 6.5 * DAY)

      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = []
      const counted = {
        kv: storage.kv,
        sql: {
          exec: (query: string, ...values: SqlStorageValue[]) => {
            const cursor = storage.sql.exec(query, ...values)
            cursors.push(cursor)
            return cursor
          },
        },
      } as unknown as DurableObjectStorage

      expect(applyRetention(counted, NOW + DAY)).toEqual({
        deleted: 0,
        cleared: 1,
      })

      const rowsRead = cursors.reduce((sum, c) => sum + c.rowsRead, 0)
      expect(rowsRead).toBeLessThan(20)
    })
  })

  it('still catches up from the cursor of a deleted row', async () => {
    await inMonitor((storage) => {
      seed(storage.sql, 1, NOW - 91 * DAY)
    })
    const old = await (await request('/api/v1/checks')).json<CheckList>()
    await inMonitor((storage) => seed(storage.sql, 1, NOW))

    await getMonitor(env).applyRetention(NOW)

    const after = await request(`/api/v1/checks?after=${old.items[0].cursor}`)
    expect((await after.json<CheckList>()).items.map((c) => c.id)).toEqual([
      '2',
    ])
    expect((await request('/api/v1/checks/1')).status).toBe(404)
  })
})

describe('scheduled cleanup', () => {
  const testEnv = {
    ...env,
    TARGET_URL: 'https://target.test/anything',
  } as unknown as Env
  const log = vi.fn()
  const error = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('fetch', async () => new Response('fresh'))
    vi.spyOn(console, 'log').mockImplementation(log)
    vi.spyOn(console, 'error').mockImplementation(error)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    log.mockReset()
    error.mockReset()
  })

  const invoke = (bindings: Env = testEnv) =>
    worker.scheduled(
      createScheduledController({ scheduledTime: new Date(NOW) }),
      bindings,
    )

  const seedExpired = () =>
    inMonitor((storage) => seed(storage.sql, 1, NOW - 91 * DAY))

  const oldRows = () =>
    inMonitor((storage) => count(storage.sql, `checked_at_ms < ${NOW - DAY}`))

  it('cleans up at the scheduled time and logs the counts', async () => {
    await seedExpired()

    await invoke()

    expect(await oldRows()).toBe(0)
    expect(log).toHaveBeenCalledWith({
      event: 'retention.applied',
      deleted: 1,
      cleared: 0,
    })
  })

  it('cleans up when the check cannot run', async () => {
    await seedExpired()

    await expect(
      invoke({ ...testEnv, TIMEOUT_MS: 'soon' } as unknown as Env),
    ).rejects.toThrow('TIMEOUT_MS')

    expect(await oldRows()).toBe(0)
  })

  const failingMonitor = (methods: object) =>
    ({ ...testEnv, MONITOR: { getByName: () => methods } }) as unknown as Env

  it('cleans up when the save fails', async () => {
    const applyRetention = vi.fn(async () => null)
    const bindings = failingMonitor({
      saveCheck: async () => {
        throw new Error('disk full')
      },
      applyRetention,
    })

    await expect(invoke(bindings)).rejects.toThrow('disk full')

    expect(applyRetention).toHaveBeenCalledWith(NOW)
  })

  it('logs a cleanup failure without failing the saved check', async () => {
    const saveCheck = vi.fn(async () => ({ id: 1 }))
    const bindings = failingMonitor({
      saveCheck,
      applyRetention: async () => {
        throw new RangeError('private body')
      },
    })

    await expect(invoke(bindings)).resolves.toBeUndefined()

    expect(saveCheck).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalledWith({
      event: 'retention.failed',
      errorCategory: 'storage',
      errorName: 'RangeError',
    })
    expect(JSON.stringify(error.mock.calls)).not.toContain('private body')
  })
})
