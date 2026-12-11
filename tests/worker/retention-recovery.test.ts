import {
  createScheduledController,
  evictDurableObject,
  reset,
  runInDurableObject,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CheckCreated, CheckList } from '../../src/shared/checks'
import worker from '../../src/worker/index'
import type { CheckResult } from '../../src/worker/monitor/check'
import { getMonitor } from '../../src/worker/storage/monitor-object'
import { insertCheck } from '../../src/worker/storage/queries'
import { RETENTION_BATCH_SIZE } from '../../src/worker/storage/retention'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 5, 1, 12)

const check = (checkedAtMs: number): CheckResult => ({
  targetUrl: 'https://target.test/anything',
  checkedAtMs,
  durationMs: 43,
  statusCode: 200,
  outcome: 'success',
  requestJson: '{"id":"1"}',
  responseBody: 'hello',
  responseContentType: 'text/plain',
  responseSizeBytes: 5,
  responseTruncated: false,
  errorMessage: null,
})

const inMonitor = <T>(run: (storage: DurableObjectStorage) => T) =>
  runInDurableObject(getMonitor(env), (_, state) => run(state.storage))

const save = (...times: number[]) =>
  inMonitor((storage) => {
    for (const time of times) insertCheck(storage.sql, check(time))
  })

const bodies = () =>
  inMonitor((storage) =>
    Array.from(
      storage.sql
        .exec(
          `SELECT id, response_body IS NOT NULL AS kept, response_body_expired
           FROM checks ORDER BY id`,
        )
        .raw(),
    ),
  )

const request = (path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://monitor.test${path}`, init), env)

const list = async (query = '') =>
  (await request(`/api/v1/checks${query}`)).json<CheckList>()

const ids = async (query: string) => (await list(query)).items.map((c) => c.id)

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})

describe('body expiry position', () => {
  const apply = () => getMonitor(env).applyRetention(NOW)

  it('misses no row when one timestamp spans several batches', async () => {
    const total = 2 * RETENTION_BATCH_SIZE + 1
    await save(...Array<number>(total).fill(NOW - 8 * DAY))

    expect((await apply())?.cleared).toBe(RETENTION_BATCH_SIZE)
    await evictDurableObject(getMonitor(env))
    expect((await apply())?.cleared).toBe(RETENTION_BATCH_SIZE)
    await evictDurableObject(getMonitor(env))
    expect((await apply())?.cleared).toBe(1)

    expect(await apply()).toBeNull()
    expect((await bodies()).filter(([, kept]) => kept)).toEqual([])
  })

  it('follows check time rather than save order', async () => {
    // Saved newest first, so that IDs run against time.
    const times = Array.from(
      { length: RETENTION_BATCH_SIZE + 2 },
      (_, i) => NOW - 8 * DAY - i,
    )
    await save(NOW - DAY, ...times)

    await apply()
    await apply()

    expect((await bodies()).filter(([, kept]) => kept)).toEqual([[1, 1, 0]])
  })

  it('still advances after the row it points at has been deleted', async () => {
    await save(NOW - 89 * DAY, NOW - 6 * DAY)
    await apply()

    // Row 1 holds the stored position and is now past the record window.
    const later = NOW + 2 * DAY
    expect(await getMonitor(env).applyRetention(later)).toEqual({
      deleted: 1,
      cleared: 1,
    })
  })
})

describe('a delete-only backlog', () => {
  it('stays open for the day while records remain to be deleted', async () => {
    const extra = 3
    await save(
      ...Array<number>(RETENTION_BATCH_SIZE + extra).fill(NOW - 80 * DAY),
    )
    const apply = (nowMs: number) => getMonitor(env).applyRetention(nowMs)
    // The bodies expire first, which takes the position past every row.
    await apply(NOW)
    await apply(NOW)

    const later = NOW + 11 * DAY
    expect(await apply(later)).toEqual({
      deleted: RETENTION_BATCH_SIZE,
      cleared: 0,
    })
    expect(await apply(later)).toEqual({ deleted: extra, cleared: 0 })
    expect(await apply(later)).toBeNull()
    expect(await ids('')).toEqual([])
  })
})

describe('cursors from deleted checks', () => {
  it('pages both ways and never reuses a deleted ID', async () => {
    await save(NOW - 91 * DAY, NOW - 91 * DAY + 1, NOW - DAY)
    const [newest, middle] = (await list()).items

    await getMonitor(env).applyRetention(NOW)

    expect(await ids(`?before=${middle.cursor}`)).toEqual([])
    expect(await ids(`?after=${middle.cursor}`)).toEqual([newest.id])
    expect(await ids(`?before=${newest.cursor}`)).toEqual([])

    // With the table emptied, the next save must still move past the cursor.
    await getMonitor(env).applyRetention(NOW + 100 * DAY)
    await save(NOW + 100 * DAY)
    expect(await ids(`?after=${newest.cursor}`)).toEqual(['4'])
  })
})

describe('a cleanup that fails partway inside the object', () => {
  it('keeps saving and broadcasting, then finishes once the fault clears', async () => {
    vi.stubGlobal('fetch', async () => new Response('fresh'))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await save(NOW - 8 * DAY, NOW - 8 * DAY + 1, NOW - 8 * DAY + 2)
    await inMonitor((storage) => {
      storage.sql.exec(
        `CREATE TRIGGER fail_second BEFORE UPDATE ON checks WHEN old.id = 2
         BEGIN SELECT RAISE(ABORT, 'injected'); END`,
      )
    })

    const response = await request('/api/v1/live', {
      headers: { Upgrade: 'websocket' },
    })
    const socket = response.webSocket!
    const message = new Promise<string>((resolve) =>
      socket.addEventListener('message', (e) => resolve(e.data as string)),
    )
    socket.accept()

    await worker.scheduled(
      createScheduledController({ scheduledTime: new Date(NOW) }),
      { ...env, TARGET_URL: 'https://target.test/anything' } as unknown as Env,
    )

    expect((JSON.parse(await message) as CheckCreated).data.id).toBe('4')
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'retention.failed' }),
    )
    // What was cleared before the fault stays cleared and marked.
    expect((await bodies()).slice(0, 3)).toEqual([
      [1, 0, 1],
      [2, 1, 0],
      [3, 1, 0],
    ])

    await inMonitor((storage) => {
      storage.sql.exec('DROP TRIGGER fail_second')
    })
    expect(await getMonitor(env).applyRetention(NOW)).toEqual({
      deleted: 0,
      cleared: 2,
    })
    expect((await bodies()).filter(([, kept]) => kept)).toEqual([[4, 1, 0]])
    socket.close()
  })
})
