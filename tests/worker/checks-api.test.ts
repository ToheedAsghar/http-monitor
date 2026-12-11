import { reset } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ApiError,
  CheckDetail,
  CheckList,
  CheckSummary,
} from '../../src/shared/checks'
import worker from '../../src/worker/index'
import type { CheckResult } from '../../src/worker/monitor/check'
import { getMonitor } from '../../src/worker/storage/monitor-object'

const T0 = Date.UTC(2026, 0, 2, 12)

const success: CheckResult = {
  targetUrl: 'https://target.test/anything',
  checkedAtMs: T0,
  durationMs: 43,
  statusCode: 200,
  outcome: 'success',
  requestJson: '{"id":"1"}',
  responseBody: 'hello',
  responseContentType: 'text/plain',
  responseSizeBytes: 5,
  responseTruncated: false,
  errorMessage: null,
}

// Saves one row per time, so IDs run from 1 in the given order.
async function seed(times: number[]) {
  const monitor = getMonitor(env)
  for (const checkedAtMs of times) {
    await monitor.saveCheck({ ...success, checkedAtMs })
  }
}

// Every row shares one timestamp, so only the saved ID can order them.
const seedSameTime = (count: number) => seed(Array<number>(count).fill(T0))

const request = (path: string, bindings: Env = env) =>
  worker.fetch(new Request(`https://monitor.test${path}`), bindings)

async function list(query = '') {
  const response = await request(`/api/v1/checks${query}`)
  expect(response.status).toBe(200)
  return response.json<CheckList>()
}

const ids = (items: CheckSummary[]) => items.map((item) => Number(item.id))

// The summary of a saved row, as a client would hold it.
async function summary(id: number) {
  const { items } = await list('?limit=100')
  return items.find((item) => item.id === String(id))!
}

afterEach(async () => {
  await reset()
})

describe('GET /api/v1/checks', () => {
  it('returns an empty history', async () => {
    expect(await list()).toEqual({ items: [], nextCursor: null })
  })

  it('returns summaries without request or response payloads', async () => {
    await seed([T0])

    expect((await list()).items).toEqual([
      {
        id: '1',
        cursor: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
        targetUrl: success.targetUrl,
        checkedAt: '2026-01-02T12:00:00.000Z',
        statusCode: 200,
        durationMs: 43,
        outcome: 'success',
      },
    ])
  })

  it('orders by save order, newest first, not by check time', async () => {
    await seed([T0 + 2000, T0, T0 + 1000])

    expect(ids((await list()).items)).toEqual([3, 2, 1])
  })

  it('defaults to 50 items and allows up to 100', async () => {
    await seedSameTime(101)

    const first = await list()

    expect(first.items).toHaveLength(50)
    expect(ids(first.items).slice(0, 2)).toEqual([101, 100])
    expect(first.nextCursor).toBe(first.items.at(-1)!.cursor)
    expect((await list('?limit=100')).items).toHaveLength(100)
  })

  it('has no next cursor when the last page is exactly full', async () => {
    await seedSameTime(4)

    expect((await list('?limit=4')).nextCursor).toBeNull()
  })

  it('pages back through older history with before', async () => {
    await seedSameTime(7)

    let page = await list('?limit=3')
    const pages = [ids(page.items)]
    while (page.nextCursor) {
      page = await list(`?limit=3&before=${page.nextCursor}`)
      pages.push(ids(page.items))
    }

    expect(pages).toEqual([[7, 6, 5], [4, 3, 2], [1]])
  })

  it('catches up with after, in ascending save order, until none remain', async () => {
    await seedSameTime(8)
    let cursor = (await summary(1)).cursor

    const pages: number[][] = []
    for (;;) {
      const page = await list(`?limit=3&after=${cursor}`)
      pages.push(ids(page.items))
      if (!page.nextCursor) break
      expect(page.nextCursor).toBe(page.items.at(-1)!.cursor)
      cursor = page.nextCursor
    }

    expect(pages).toEqual([[2, 3, 4], [5, 6, 7], [8]])
  })

  it('returns an empty page after the newest item, then later saves', async () => {
    await seedSameTime(2)
    const { cursor } = await summary(2)

    expect(await list(`?after=${cursor}`)).toEqual({
      items: [],
      nextCursor: null,
    })

    await seedSameTime(1)
    expect(ids((await list(`?after=${cursor}`)).items)).toEqual([3])
  })

  it('includes from and excludes to', async () => {
    await seed([T0, T0 + 1000, T0 + 2000])
    const at = (ms: number) => new Date(ms).toISOString()

    const both = await list(`?from=${at(T0 + 1000)}&to=${at(T0 + 2000)}`)

    expect(ids(both.items)).toEqual([2])
    expect(ids((await list(`?from=${at(T0 + 1000)}`)).items)).toEqual([3, 2])
    expect(ids((await list(`?to=${at(T0 + 1000)}`)).items)).toEqual([1])
  })

  it('accepts a time zone offset', async () => {
    await seed([T0 - 1, T0])
    const from = encodeURIComponent('2026-01-02T17:00:00+05:00')

    expect(ids((await list(`?from=${from}`)).items)).toEqual([2])
  })

  it('does not round a sub-millisecond bound down', async () => {
    await seed([T0, T0 + 1])
    const bound = '2026-01-02T12:00:00.000500Z'

    expect(ids((await list(`?from=${bound}`)).items)).toEqual([2])
    expect(ids((await list(`?to=${bound}`)).items)).toEqual([1])
  })

  it('keeps the filter while paging in both directions', async () => {
    // Odd IDs fall inside the range.
    await seed(
      Array.from({ length: 9 }, (_, i) => (i % 2 === 0 ? T0 : T0 - 1000)),
    )
    const filter = `limit=2&from=${new Date(T0).toISOString()}`

    const newest = await list(`?${filter}`)
    expect(ids(newest.items)).toEqual([9, 7])
    const older = await list(`?${filter}&before=${newest.nextCursor}`)
    expect(ids(older.items)).toEqual([5, 3])
    const newer = await list(`?${filter}&after=${older.items.at(-1)!.cursor}`)
    expect(ids(newer.items)).toEqual([5, 7])
    expect(newer.nextCursor).toBe(newer.items.at(-1)!.cursor)
  })

  const cursorOf = (text: string) =>
    btoa(text).replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_')

  it.each([
    'limit=0',
    'limit=101',
    'limit=-1',
    'limit=2.5',
    'limit=ten',
    'limit=',
    'limit=1&limit=2',
    'before=',
    'before=3',
    'before=%21%21',
    'before=a',
    `after=${cursorOf('v1:0')}`,
    `after=${cursorOf('v2:1')}`,
    `after=${cursorOf('v1:1 OR 1=1')}`,
    `after=${cursorOf('v1:99999999999999999999')}`,
    `before=${cursorOf('v1:2')}&after=${cursorOf('v1:1')}`,
    'from=yesterday',
    'from=2026-01-02',
    'from=2026-01-02T12:00:00',
    'from=2026-13-02T12:00:00Z',
    'to=2026-02-30T12:00:00Z',
    'to=1767355200000',
  ])('rejects %s', async (query) => {
    const response = await request(`/api/v1/checks?${query}`)

    expect(response.status).toBe(400)
    expect(await response.json<ApiError>()).toEqual({
      error: { code: 'invalid_request', message: expect.any(String) },
    })
  })

  it('names the invalid parameter', async () => {
    const response = await request('/api/v1/checks?limit=500')

    expect((await response.json<ApiError>()).error.message).toContain('limit')
  })
})

describe('GET /api/v1/checks/:id', () => {
  async function detail(id: string) {
    const response = await request(`/api/v1/checks/${id}`)
    expect(response.status).toBe(200)
    return response.json<CheckDetail>()
  }

  it('returns the summary with the payloads of a successful check', async () => {
    await getMonitor(env).saveCheck({ ...success, responseTruncated: true })
    const [item] = (await list()).items

    expect(await detail('1')).toEqual({
      ...item,
      requestJson: success.requestJson,
      responseBody: 'hello',
      responseContentType: 'text/plain',
      responseSizeBytes: 5,
      responseTruncated: true,
      errorMessage: null,
    })
  })

  it('returns the error of a check that timed out', async () => {
    await getMonitor(env).saveCheck({
      ...success,
      outcome: 'timeout',
      statusCode: null,
      responseBody: null,
      responseContentType: null,
      responseSizeBytes: null,
      errorMessage: 'Request timed out',
    })

    expect(await detail('1')).toMatchObject({
      outcome: 'timeout',
      statusCode: null,
      requestJson: success.requestJson,
      responseBody: null,
      responseContentType: null,
      responseSizeBytes: null,
      responseTruncated: false,
      errorMessage: 'Request timed out',
    })
  })

  it('returns 404 for an unknown ID', async () => {
    await seed([T0])

    const response = await request('/api/v1/checks/2')

    expect(response.status).toBe(404)
    expect(await response.json<ApiError>()).toEqual({
      error: { code: 'not_found', message: 'Check not found' },
    })
  })

  it.each(['0', '-1', '01', '1.0', '1e3', 'abc', '99999999999999999999'])(
    'rejects the ID %s',
    async (id) => {
      const response = await request(`/api/v1/checks/${id}`)

      expect(response.status).toBe(400)
      expect(await response.json<ApiError>()).toEqual({
        error: { code: 'invalid_request', message: expect.any(String) },
      })
    },
  )
})

describe('public target URL', () => {
  // The configuration refuses these now, but a row may predate that rule.
  it.each([
    [
      'https://admin:hunter2@target.test/anything?token=hunter2#hunter2',
      'https://target.test/anything',
    ],
    ['http://hunter2@target.test:8080/a/b?', 'http://target.test:8080/a/b'],
    ['https://target.test/anything#hunter2', 'https://target.test/anything'],
    // Neither can be saved by the Worker, so nothing of them is repeated.
    ['hunter2', ''],
    ['data:text/plain,hunter2', ''],
  ])('shows a stored %s as %j', async (stored, shown) => {
    await getMonitor(env).saveCheck({ ...success, targetUrl: stored })

    const [item] = (await list()).items
    const detail = await (await request('/api/v1/checks/1')).json<CheckDetail>()

    expect(item.targetUrl).toBe(shown)
    expect(detail.targetUrl).toBe(shown)
    expect(JSON.stringify([item, detail])).not.toContain('hunter2')
  })
})

describe('unexpected storage errors', () => {
  const fail = async () => {
    throw new Error('disk full at /secret/path')
  }
  const failing = {
    ...env,
    MONITOR: { getByName: () => ({ listChecks: fail, getCheck: fail }) },
  } as unknown as Env

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each(['/api/v1/checks', '/api/v1/checks/1'])(
    'answers %s with a safe 500 and logs the failure',
    async (path) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})

      const response = await request(path, failing)

      expect(response.status).toBe(500)
      expect(await response.json<ApiError>()).toEqual({
        error: { code: 'internal_error', message: 'Something went wrong' },
      })
      expect(error).toHaveBeenCalledWith({
        event: 'api.failed',
        path,
        errorName: 'Error',
      })
      expect(JSON.stringify(error.mock.calls)).not.toContain('secret')
    },
  )
})
