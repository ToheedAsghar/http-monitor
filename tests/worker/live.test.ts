import { evictDurableObject, reset, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiError, CheckCreated, CheckList } from '../../src/shared/checks'
import worker from '../../src/worker/index'
import type { CheckResult } from '../../src/worker/monitor/check'
import { getMonitor } from '../../src/worker/storage/monitor-object'

const result: CheckResult = {
  targetUrl: 'https://admin:hunter2@target.test/anything?token=hunter2#hunter2',
  checkedAtMs: Date.UTC(2026, 0, 2, 12),
  durationMs: 43,
  statusCode: 200,
  outcome: 'success',
  requestJson: '{"id":"1"}',
  responseBody: 'private body',
  responseContentType: 'text/plain',
  responseSizeBytes: 12,
  responseTruncated: false,
  errorMessage: null,
}

const request = (path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://monitor.test${path}`, init), env)

// A connected client that hands out received messages in order.
async function connect(upgrade = 'websocket') {
  const response = await request('/api/v1/live', {
    headers: { Upgrade: upgrade },
  })
  expect(response.status).toBe(101)
  const socket = response.webSocket!
  const received: string[] = []
  const waiting: ((message: string) => void)[] = []
  socket.addEventListener('message', (event) => {
    const message = event.data as string
    const resolve = waiting.shift()
    if (resolve) resolve(message)
    else received.push(message)
  })
  socket.accept()

  return {
    socket,
    next: () =>
      new Promise<string>((resolve) => {
        const message = received.shift()
        if (message === undefined) waiting.push(resolve)
        else resolve(message)
      }),
  }
}

const event = async (client: Awaited<ReturnType<typeof connect>>) =>
  JSON.parse(await client.next()) as CheckCreated

afterEach(async () => {
  vi.restoreAllMocks()
  await reset()
})

describe('GET /api/v1/live', () => {
  it.each([
    ['no Upgrade header', {}],
    ['another protocol', { Upgrade: 'h2c' }],
  ])('answers 426 to a request with %s', async (_, headers) => {
    const response = await request('/api/v1/live', { headers })

    expect(response.status).toBe(426)
    expect(response.headers.get('Upgrade')).toBe('websocket')
    expect(await response.json<ApiError>()).toEqual({
      error: {
        code: 'upgrade_required',
        message: 'This route only accepts WebSocket connections',
      },
    })
  })

  it('accepts the Upgrade value in any case', async () => {
    const { socket } = await connect('WebSocket')

    expect(socket.readyState).toBe(WebSocket.OPEN)
  })
})

describe('connection limit', () => {
  const upgrade = () =>
    request('/api/v1/live', { headers: { Upgrade: 'websocket' } })

  it('answers 503 at 100 sockets until one leaves', async () => {
    const clients = []
    for (let i = 0; i < 100; i++) clients.push(await connect())

    const refused = await upgrade()

    expect(refused.status).toBe(503)
    expect(refused.webSocket).toBeNull()
    expect(await refused.json<ApiError>()).toEqual({
      error: {
        code: 'too_many_connections',
        message: 'Too many live connections. Try again later',
      },
    })

    const { socket } = clients[0]
    const closed = new Promise((resolve) =>
      socket.addEventListener('close', resolve),
    )
    socket.close(1000)
    await closed

    await connect()
  })
})

describe('live events', () => {
  it('sends the summary of a saved check, which is already readable', async () => {
    const client = await connect()

    await getMonitor(env).saveCheck(result)

    const received = await event(client)
    const list = await (await request('/api/v1/checks')).json<CheckList>()
    expect(received).toEqual({ type: 'check.created', data: list.items[0] })
    expect(received.data.targetUrl).toBe('https://target.test/anything')
    expect(Object.keys(received.data).sort()).toEqual([
      'checkedAt',
      'cursor',
      'durationMs',
      'id',
      'outcome',
      'statusCode',
      'targetUrl',
    ])
    expect((await request(`/api/v1/checks/${received.data.id}`)).status).toBe(
      200,
    )
  })

  it('reaches every connected socket', async () => {
    const clients = [await connect(), await connect()]

    const { id } = await getMonitor(env).saveCheck(result)

    for (const client of clients) {
      expect((await event(client)).data.id).toBe(String(id))
    }
  })

  it('sends nothing when the insert fails', async () => {
    const client = await connect()
    await runInDurableObject(getMonitor(env), (monitor) => {
      expect(() => monitor.saveCheck({ ...result, durationMs: -1 })).toThrow(
        /SQLITE_CONSTRAINT/,
      )
    })

    await getMonitor(env).saveCheck({ ...result, durationMs: 7 })

    // Messages arrive in order, so an earlier event would be read first.
    expect((await event(client)).data.durationMs).toBe(7)
  })

  it('keeps the saved row when the event cannot be built', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await connect()

    // A valid integer for the column, but beyond what a Date can format.
    const saved = await getMonitor(env).saveCheck({
      ...result,
      checkedAtMs: 8_700_000_000_000_000,
    })

    expect(saved.id).toBe(1)
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'live.delivery_failed',
        checkId: 1,
        errorName: 'RangeError',
      }),
    )
  })

  it('saves and reaches the other sockets when one send fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const clients = [await connect(), await connect()]

    const saved = await runInDurableObject(
      getMonitor(env),
      (monitor, state) => {
        // A closed socket stays listed until the peer replies, and send throws.
        state.getWebSockets()[0].close(1011, 'broken')
        return monitor.saveCheck(result)
      },
    )

    expect(saved.id).toBe(1)
    // Which client was closed is not specified, so take the one still open.
    const first = await Promise.race(clients.map((client) => event(client)))
    expect(first.data.id).toBe('1')
    expect(error).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalledWith({
      event: 'live.delivery_failed',
      errorCategory: 'delivery',
      checkId: 1,
      targetUrl: 'https://target.test/anything',
      errorName: 'TypeError',
    })
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/hunter2|private/)
  })
})

describe('keepalive', () => {
  it('answers a text ping with pong and sends no event', async () => {
    const client = await connect()

    client.socket.send('ping')

    expect(await client.next()).toBe('pong')
  })

  it.each<[string, string | ArrayBuffer]>([
    ['other text', 'hello'],
    ['binary data', new ArrayBuffer(4)],
  ])('closes a socket that sends %s with 1008', async (_, message) => {
    const { socket } = await connect()
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener('close', resolve),
    )

    socket.send(message)

    expect((await closed).code).toBe(1008)
    // Answer the close, as a browser would.
    socket.close(1000)
    await vi.waitFor(() =>
      runInDurableObject(getMonitor(env), (_, state) => {
        expect(state.getWebSockets()).toHaveLength(0)
      }),
    )
  })

  it('keeps sockets working after the object is evicted', async () => {
    const client = await connect()
    await runInDurableObject(getMonitor(env), (monitor) => {
      Object.assign(monitor, { beforeEviction: true })
    })

    await evictDurableObject(getMonitor(env))
    client.socket.send('ping')

    expect(await client.next()).toBe('pong')

    const { id } = await getMonitor(env).saveCheck(result)

    expect((await event(client)).data.id).toBe(String(id))
    await runInDurableObject(getMonitor(env), (monitor) => {
      // The instance was really replaced, so the socket outlived it.
      expect(monitor).not.toHaveProperty('beforeEviction')
    })
  })

  it.each<[string, number | undefined, number]>([
    ['a code', 1000, 1000],
    ['no code', undefined, 1005],
  ])(
    'completes a client close with %s and forgets the socket',
    async (_, sent, echoed) => {
      const { socket } = await connect()
      const closed = new Promise<CloseEvent>((resolve) =>
        socket.addEventListener('close', resolve),
      )

      socket.close(sent)

      expect((await closed).code).toBe(echoed)
      await runInDurableObject(getMonitor(env), (_, state) => {
        expect(state.getWebSockets()).toHaveLength(0)
      })
    },
  )

  it('logs a socket error without its message', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await connect()

    await runInDurableObject(getMonitor(env), (monitor, state) => {
      const [socket] = state.getWebSockets()
      monitor.webSocketError(socket, new RangeError('token=hunter2'))
    })

    expect(error).toHaveBeenCalledWith({
      event: 'live.socket_error',
      errorName: 'RangeError',
    })
  })
})
