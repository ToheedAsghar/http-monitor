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

function streamOf(...chunks: (string | number[])[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          typeof chunk === 'string'
            ? new TextEncoder().encode(chunk)
            : new Uint8Array(chunk),
        )
      }
      controller.close()
    },
  })
}

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength

describe('runCheck body cap (16 bytes)', () => {
  it.each([
    ['one byte under', ['123456789012345'], '123456789012345', 15],
    ['exactly at', ['1234567890123456'], '1234567890123456', 16],
    [
      'at, across chunks,',
      ['12345678', '90123456', ''],
      '1234567890123456',
      16,
    ],
  ])('keeps a body %s the cap', async (_, chunks, body, size) => {
    const result = await run(replying(streamOf(...chunks)))

    expect(result).toMatchObject({
      responseBody: body,
      responseSizeBytes: size,
      responseTruncated: false,
    })
  })

  it.each([
    ['in one chunk', ['12345678901234567']],
    ['in a later chunk', ['1234567890123456', '7']],
    ['partway through a chunk', ['1234567890', '1234567890']],
  ])('truncates a body that overflows %s', async (_, chunks) => {
    const result = await run(replying(streamOf(...chunks), { status: 500 }))

    expect(result).toMatchObject({
      outcome: 'http_error',
      responseBody: chunks.join('').slice(0, 16),
      responseSizeBytes: null,
      responseTruncated: true,
    })
  })

  it('stops reading an endless body at the cap and cancels it', async () => {
    const cancel = vi.fn()
    let pulls = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(new TextEncoder().encode('abcdefgh'))
      },
      cancel,
    })

    const result = await run(replying(endless))

    expect(result).toMatchObject({
      outcome: 'success',
      responseBody: 'abcdefghabcdefgh',
      responseTruncated: true,
    })
    expect(pulls).toBeLessThan(6)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('decodes a character split across chunks', async () => {
    // U+20AC is the three bytes e2 82 ac.
    const result = await run(
      replying(streamOf([0xe2], [0x82], [0xac], [0xef, 0xbb, 0xbf])),
    )

    expect(result).toMatchObject({
      responseBody: '€﻿',
      responseSizeBytes: 6,
      responseTruncated: false,
    })
  })

  it('drops a character split by the cap', async () => {
    const result = await run(replying('12345678901234€'))

    expect(result).toMatchObject({
      responseBody: '12345678901234',
      responseTruncated: true,
    })
  })

  it('keeps stored text within the cap when invalid bytes expand', async () => {
    // Each invalid byte decodes to U+FFFD, which is three bytes of UTF-8.
    const result = await run(replying(streamOf(Array<number>(10).fill(0xff))))

    expect(result).toMatchObject({
      responseBody: '�'.repeat(5),
      responseSizeBytes: 10,
      responseTruncated: true,
    })
    expect(byteLength(result.responseBody!)).toBeLessThanOrEqual(16)
  })
})

describe('runCheck when the body cannot be read', () => {
  const unread = {
    outcome: 'response_read_error',
    responseBody: null,
    responseContentType: 'text/plain',
    responseSizeBytes: null,
    responseTruncated: false,
  }
  const headers = { 'content-type': 'text/plain' }

  it.each([200, 502])(
    'keeps status %i and no partial body when the stream fails',
    async (status) => {
      let pulls = 0
      const broken = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulls++ === 0) controller.enqueue(new Uint8Array([65]))
          else controller.error(new Error('reset by peer token=hunter2'))
        },
      })

      const result = await run(replying(broken, { status, headers }))

      expect(result).toMatchObject({
        ...unread,
        statusCode: status,
        errorMessage: 'Failed to read the response body',
      })
      expect(JSON.stringify(result)).not.toContain('hunter2')
    },
  )

  it('times out a stalled body that ignores the abort signal', async () => {
    const cancel = vi.fn()
    const fetch = replying(new ReadableStream({ cancel }), { headers })
    const pending = run(fetch)

    await vi.advanceTimersByTimeAsync(5000)

    await expect(pending).resolves.toMatchObject({
      ...unread,
      statusCode: 200,
      errorMessage: 'Timed out while reading the response body',
    })
    expect(cancel).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0]![1].signal!.aborted).toBe(true)
  })

  it('reports a timeout when the abort errors the stream', async () => {
    const pending = run(
      stubFetch(async (init) => {
        const body = new ReadableStream({
          start(controller) {
            init.signal!.addEventListener('abort', () =>
              controller.error(new DOMException('aborted', 'AbortError')),
            )
          },
        })
        return new Response(body, { headers })
      }),
    )

    await vi.advanceTimersByTimeAsync(5000)

    await expect(pending).resolves.toMatchObject({
      ...unread,
      errorMessage: 'Timed out while reading the response body',
    })
  })

  it('spends one timeout across headers and body', async () => {
    let settled = false
    const pending = run(
      stubFetch(
        () =>
          new Promise<Response>((resolve) =>
            setTimeout(
              () => resolve(new Response(new ReadableStream(), { headers })),
              4000,
            ),
          ),
      ),
    ).finally(() => (settled = true))

    await vi.advanceTimersByTimeAsync(4999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    await expect(pending).resolves.toMatchObject(unread)
  })
})

describe('runCheck when reading is cut short at the cap', () => {
  // Sends the chunks, then either never produces again or errors.
  function cutShort(
    ending: 'stalls' | 'errors',
    chunks: (string | number[])[],
    cancel = () => {},
  ) {
    const queue = chunks.map((chunk) =>
      typeof chunk === 'string'
        ? new TextEncoder().encode(chunk)
        : new Uint8Array(chunk),
    )
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = queue.shift()
        if (next) controller.enqueue(next)
        else if (ending === 'errors') controller.error(new Error('reset'))
        else return new Promise<void>(() => {})
      },
      cancel,
    })
  }

  // Lets a stalled read reach the timeout. An errored one has settled already.
  async function finish(body: ReadableStream, status = 200) {
    const pending = run(replying(body, { status }))
    await vi.advanceTimersByTimeAsync(5000)
    return pending
  }

  describe.each(['stalls', 'errors'] as const)(
    'when the stream %s',
    (ending) => {
      it.each([
        [200, 'success'],
        [500, 'http_error'],
      ])('classifies status %i as %s', async (status, outcome) => {
        const body = cutShort(ending, ['12345678', '90123456'])

        await expect(finish(body, status)).resolves.toMatchObject({
          statusCode: status,
          outcome,
          responseBody: '1234567890123456',
          responseSizeBytes: null,
          responseTruncated: false,
          errorMessage: null,
        })
      })

      it('stays a read error one byte below the cap', async () => {
        const body = cutShort(ending, ['123456789012345'])

        await expect(finish(body)).resolves.toMatchObject({
          outcome: 'response_read_error',
          responseBody: null,
          responseSizeBytes: null,
          responseTruncated: false,
        })
      })

      it('drops a character left incomplete at the cap', async () => {
        // The first three of the four bytes of U+1F600.
        const body = cutShort(ending, ['1234567890123', [0xf0, 0x9f, 0x98]])

        await expect(finish(body)).resolves.toMatchObject({
          outcome: 'success',
          responseBody: '1234567890123',
          responseSizeBytes: null,
          responseTruncated: true,
        })
      })
    },
  )

  it('cancels a reader stalled at the cap', async () => {
    const cancel = vi.fn()

    await finish(cutShort('stalls', ['1234567890123456'], cancel))

    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe('runCheck status boundaries', () => {
  // The Response constructor refuses some of these, so fake the shape.
  function answering(status: number) {
    const response = {
      status,
      headers: new Headers(),
      body: null,
    } as unknown as Response
    return stubFetch(async () => response)
  }

  it.each([
    [100, 'http_error'],
    [199, 'http_error'],
    [200, 'success'],
    [299, 'success'],
    [300, 'http_error'],
    [599, 'http_error'],
  ])('stores status %i as %s', async (status, outcome) => {
    const result = await run(answering(status))

    expect(result).toMatchObject({ statusCode: status, outcome })
  })

  it.each([99, 600])('does not store status %i', async (status) => {
    const result = await run(answering(status))

    expect(result).toMatchObject({
      statusCode: null,
      outcome: 'network_error',
      errorMessage: 'Response had an invalid HTTP status code',
    })
  })
})

describe('runCheck stored text', () => {
  const bom = [0xef, 0xbb, 0xbf]

  it('keeps a byte order mark at the start of the body', async () => {
    const result = await run(replying(streamOf(bom, 'a')))

    expect(result).toMatchObject({
      responseBody: '﻿a',
      responseSizeBytes: 4,
      responseTruncated: false,
    })
  })

  it('keeps a leading byte order mark when trimming expanded text', async () => {
    const result = await run(
      replying(streamOf(bom, Array<number>(10).fill(0xff))),
    )

    expect(result).toMatchObject({
      responseBody: '﻿' + '�'.repeat(4),
      responseTruncated: true,
    })
  })

  it('drops a four-byte character when the cap keeps three of its bytes', async () => {
    // A replacement character would also fit, so trimming cannot hide it.
    const result = await run(replying('1234567890123\u{1f600}'))

    expect(result).toMatchObject({
      responseBody: '1234567890123',
      responseSizeBytes: null,
      responseTruncated: true,
    })
  })
})

describe('runCheck content type', () => {
  it('stores at most 256 characters of it', async () => {
    const result = await run(
      replying('ok', { headers: { 'content-type': 'a'.repeat(1000) } }),
    )

    expect(result.responseContentType).toBe('a'.repeat(256))
  })
})

describe('runCheck error names', () => {
  const failing = (error: unknown) =>
    stubFetch(async () => {
      throw error
    })

  async function reported(fetch: ReturnType<typeof stubFetch>) {
    const onError = vi.fn()
    const result = await runCheck(config, { fetch, onError })
    return { result, names: onError.mock.calls.flat() }
  }

  it('reports the name of a fetch failure without its message', async () => {
    const { result, names } = await reported(
      failing(new TypeError('token=hunter2')),
    )

    expect(names).toEqual(['TypeError'])
    expect(JSON.stringify(result)).not.toContain('TypeError')
  })

  it('reports the name of a body read failure', async () => {
    const broken = new ReadableStream({
      start: (controller) => controller.error(new RangeError('token=hunter2')),
    })

    const { names } = await reported(replying(broken))

    expect(names).toEqual(['RangeError'])
  })

  it.each([
    ['a name that is not a plain identifier', { name: 'token=hunter2' }],
    ['a thrown string', 'token=hunter2'],
  ])('reports Unknown for %s', async (_, thrown) => {
    const { names } = await reported(failing(thrown))

    expect(names).toEqual(['Unknown'])
  })

  it('reports nothing for a timeout', async () => {
    const onError = vi.fn()
    const pending = runCheck(config, {
      fetch: stubFetch(() => new Promise<Response>(() => {})),
      onError,
    })

    await vi.advanceTimersByTimeAsync(5000)
    await pending

    expect(onError).not.toHaveBeenCalled()
  })
})
