import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCheck } from '../../src/worker/monitor/check'

const config = {
  targetUrl: 'https://target.test/anything',
  timeoutMs: 5000,
  bodyCapBytes: 16,
}

const startedAtMs = Date.UTC(2026, 0, 2, 3, 4, 5)

// Returns the given monotonic readings in order.
function clock(...readings: number[]) {
  return () => readings.shift() ?? Number.NaN
}

function stubFetch(respond: (init: RequestInit) => Promise<Response>) {
  return vi.fn((_url: string, init: RequestInit) => respond(init))
}

function replying(body: BodyInit | null, init?: ResponseInit) {
  return stubFetch(async () => new Response(body, init))
}

function run(
  fetch: ReturnType<typeof stubFetch>,
  overrides: Partial<typeof config> = {},
) {
  return runCheck(
    { ...config, ...overrides },
    { fetch, now: () => startedAtMs, monotonicNow: clock(100, 142.6) },
  )
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  // Every path must clear its timeout.
  expect(vi.getTimerCount()).toBe(0)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('runCheck request', () => {
  it('POSTs the recorded JSON to the configured URL without following redirects', async () => {
    const fetch = replying('ok')

    const result = await run(fetch)

    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(config.targetUrl)
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('manual')
    expect(new Headers(init.headers).get('content-type')).toBe(
      'application/json',
    )
    expect(init.body).toBe(result.requestJson)
    expect(JSON.parse(result.requestJson)).toEqual({
      source: 'http-monitor',
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      sentAt: '2026-01-02T03:04:05.000Z',
    })
  })

  it('sends a fresh payload on each attempt', async () => {
    const first = await run(replying('ok'))
    const second = await run(replying('ok'))

    expect(first.requestJson).not.toBe(second.requestJson)
  })

  it('uses the global fetch and real clocks by default', async () => {
    vi.stubGlobal('fetch', replying('ok'))

    const result = await runCheck(config)

    expect(result.outcome).toBe('success')
    expect(result.checkedAtMs).toBe(Date.now())
    expect(Number.isInteger(result.durationMs)).toBe(true)
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })
})

describe('runCheck with a complete response', () => {
  it('records a successful check', async () => {
    const result = await run(
      replying('hello', { headers: { 'content-type': 'text/plain' } }),
    )

    expect(result).toEqual({
      targetUrl: config.targetUrl,
      checkedAtMs: startedAtMs,
      durationMs: 43,
      statusCode: 200,
      outcome: 'success',
      requestJson: expect.any(String),
      responseBody: 'hello',
      responseContentType: 'text/plain',
      responseSizeBytes: 5,
      responseTruncated: false,
      errorMessage: null,
    })
  })

  it.each([
    [200, 'success'],
    [299, 'success'],
    [302, 'http_error'],
    [404, 'http_error'],
    [503, 'http_error'],
  ])('classifies status %i as %s', async (status, outcome) => {
    const result = await run(replying('x', { status }))

    expect(result).toMatchObject({
      statusCode: status,
      outcome,
      errorMessage: null,
    })
  })

  it('records a missing body as empty without content', async () => {
    const result = await run(replying(null, { status: 204 }))

    expect(result).toMatchObject({
      outcome: 'success',
      responseBody: null,
      responseContentType: null,
      responseSizeBytes: 0,
      responseTruncated: false,
    })
  })

  it('never records a negative duration', async () => {
    const result = await runCheck(config, {
      fetch: replying('ok'),
      monotonicNow: clock(100, 99),
    })

    expect(result.durationMs).toBe(0)
  })
})

describe('runCheck without a response', () => {
  const noResponse = {
    statusCode: null,
    responseBody: null,
    responseContentType: null,
    responseSizeBytes: null,
    responseTruncated: false,
  }

  it('records a network error without exposing the exception', async () => {
    const result = await run(
      stubFetch(async () => {
        throw new TypeError('connect failed for token=hunter2')
      }),
    )

    expect(result).toMatchObject({
      ...noResponse,
      outcome: 'network_error',
      durationMs: 43,
      errorMessage: 'Request failed before response headers were received',
    })
    expect(JSON.stringify(result)).not.toContain('hunter2')
  })

  it.each([
    [
      'honours the abort signal',
      (init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init.signal!.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          )
        }),
    ],
    ['ignores the abort signal', () => new Promise<Response>(() => {})],
  ])('times out when fetch %s', async (_, respond) => {
    const fetch = stubFetch(respond)
    let settled = false
    const pending = run(fetch).finally(() => (settled = true))

    await vi.advanceTimersByTimeAsync(4999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    await expect(pending).resolves.toMatchObject({
      ...noResponse,
      outcome: 'timeout',
      errorMessage: 'Request timed out before response headers were received',
    })
    expect(fetch.mock.calls[0]![1].signal!.aborted).toBe(true)
  })

  it('cancels a body that arrives after the timeout', async () => {
    const cancel = vi.fn()
    let deliver!: (response: Response) => void
    const pending = run(
      stubFetch(() => new Promise<Response>((resolve) => (deliver = resolve))),
    )
    await vi.advanceTimersByTimeAsync(5000)
    await pending

    deliver(new Response(new ReadableStream({ cancel })))
    await vi.advanceTimersByTimeAsync(0)

    expect(cancel).toHaveBeenCalledOnce()
  })

  it('treats a status the checks table cannot store as a network error', async () => {
    const cancel = vi.fn()
    // The Response constructor refuses such statuses, so fake the shape.
    const response = {
      status: 999,
      headers: new Headers(),
      body: new ReadableStream({ cancel }),
    } as unknown as Response

    const result = await run(stubFetch(async () => response))

    expect(result).toMatchObject({
      ...noResponse,
      outcome: 'network_error',
      errorMessage: 'Response had an invalid HTTP status code',
    })
    expect(cancel).toHaveBeenCalledOnce()
  })
})
