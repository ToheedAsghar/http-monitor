import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckList, CheckSummary } from '../../src/shared/checks'
import type { PageParams } from '../../src/web/checks-api'
import {
  createLiveChecks,
  type Connection,
  type SocketHandlers,
} from '../../src/web/live-checks'
import { mergeChecks } from '../../src/web/merge-checks'
import { check, page } from './fixtures'

type FakeSocket = SocketHandlers & { sent: string[]; closed: boolean }

function setup() {
  const sockets: FakeSocket[] = []
  const requests: {
    params: PageParams
    signal: AbortSignal
    resolve: (page: CheckList) => void
    reject: (error: Error) => void
  }[] = []
  const connections: Connection[] = []
  const state = { rows: [] as CheckSummary[], active: true, settled: 0 }

  const live = createLiveChecks({
    openSocket(handlers) {
      const socket = { ...handlers, sent: [] as string[], closed: false }
      sockets.push(socket)
      return {
        send: (data) => socket.sent.push(data),
        close: () => (socket.closed = true),
      }
    },
    fetchPage: (params, signal) =>
      new Promise((resolve, reject) => {
        requests.push({ params, signal, resolve, reject })
      }),
    onChecks: (items) => (state.rows = mergeChecks(state.rows, items)),
    onConnection: (connection) => connections.push(connection),
    onSocketSettled: () => state.settled++,
    isPageActive: () => state.active,
  })

  return {
    live,
    sockets,
    requests,
    connections,
    state,
    socket: () => sockets[sockets.length - 1],
    ids: () => state.rows.map(({ id }) => Number(id)),
    event: (id: number) =>
      sockets[sockets.length - 1].message(
        JSON.stringify({ type: 'check.created', data: check(id) }),
      ),
    // Answers request number `index` and lets the controller continue.
    async answer(index: number, result: CheckList | Error) {
      if (result instanceof Error) requests[index].reject(result)
      else requests[index].resolve(result)
      await vi.advanceTimersByTimeAsync(0)
    },
  }
}

// Start, open the first socket and finish the first sync from cursor c2.
async function connected() {
  const t = setup()
  t.live.start()
  await vi.advanceTimersByTimeAsync(0)
  t.socket().open()
  t.live.historyLoaded(page([2, 1]))
  await t.answer(0, page([]))
  return t
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('initial connection', () => {
  it('asks for history only once the socket is open', async () => {
    const t = setup()
    t.live.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(t.sockets).toHaveLength(1)
    expect(t.state.settled).toBe(0)

    t.socket().open()
    expect(t.state.settled).toBe(1)
  })

  it('asks for history anyway when the socket cannot connect', async () => {
    const t = setup()
    t.live.start()
    await vi.advanceTimersByTimeAsync(0)
    t.socket().close()

    expect(t.state.settled).toBe(1)
    expect(t.connections.at(-1)).toBe('reconnecting')
  })

  it('gives up on a socket that never opens', async () => {
    const t = setup()
    t.live.start()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(t.socket().closed).toBe(true)
    expect(t.state.settled).toBe(1)
  })

  it('buffers events until history has loaded', async () => {
    const t = setup()
    t.live.start()
    await vi.advanceTimersByTimeAsync(0)
    t.socket().open()
    t.event(3)

    expect(t.ids()).toEqual([])

    t.live.historyLoaded(page([2, 1]))
    await t.answer(0, page([]))

    expect(t.ids()).toEqual([3])
    expect(t.requests[0].params).toEqual({ after: 'c2' })
    expect(t.connections.at(-1)).toBe('live')
  })

  it('recovers saves made while the socket was not yet open', async () => {
    const t = setup()
    t.live.start()
    await vi.advanceTimersByTimeAsync(0)
    t.socket().close()
    t.live.historyLoaded(page([2, 1]))

    await vi.advanceTimersByTimeAsync(1_000)
    t.socket().open()
    await t.answer(0, page([3]))

    expect(t.requests[0].params).toEqual({ after: 'c2' })
    expect(t.ids()).toEqual([3])
  })

  it('ignores pong and messages that are not check events', async () => {
    const t = await connected()
    for (const data of ['pong', 'not json', 'null', '{"type":"other"}', 7]) {
      t.socket().message(data)
    }

    expect(t.ids()).toEqual([])
  })
})

describe('failed history', () => {
  it('releases buffered events and stops showing connecting', async () => {
    const t = setup()
    t.live.start()
    await vi.advanceTimersByTimeAsync(0)
    t.socket().open()
    t.event(3)
    t.live.historyFailed()

    expect(t.ids()).toEqual([3])
    expect(t.connections.at(-1)).toBe('live')
    t.event(4)
    expect(t.ids()).toEqual([4, 3])

    // A later socket is live too, and history still sets the sync point.
    t.socket().close()
    await vi.advanceTimersByTimeAsync(1_000)
    t.socket().open()
    expect(t.connections.at(-1)).toBe('live')
    expect(t.requests).toHaveLength(0)
    t.live.historyLoaded(page([4, 3]))
    expect(t.requests[0].params).toEqual({ after: 'c4' })
  })

  it('stays reconnecting when the socket is down too', async () => {
    const t = setup()
    t.live.start()
    await vi.advanceTimersByTimeAsync(0)
    t.socket().close()
    t.live.historyFailed()

    expect(t.connections.at(-1)).toBe('reconnecting')
  })
})

describe('catch-up after a reconnect', () => {
  it('reads every page and keeps a live event received meanwhile', async () => {
    const t = await connected()
    t.socket().close()
    await vi.advanceTimersByTimeAsync(1_000)
    t.socket().open()

    await t.answer(1, page([3, 4], 'c4'))
    t.event(7)
    t.event(6)
    await t.answer(2, page([5, 6], null))

    expect(t.requests.slice(1).map((r) => r.params)).toEqual([
      { after: 'c2' },
      { after: 'c4' },
    ])
    expect(t.ids()).toEqual([7, 6, 5, 4, 3])
    expect(t.connections.at(-1)).toBe('live')

    // The sync point is the last catch-up item, not the live event.
    t.socket().close()
    await vi.advanceTimersByTimeAsync(1_000)
    t.socket().open()
    expect(t.requests[3].params).toEqual({ after: 'c6' })
  })

  it('keeps the cursor when a later page fails, then retries', async () => {
    const t = await connected()
    t.socket().close()
    await vi.advanceTimersByTimeAsync(1_000)
    t.socket().open()
    await t.answer(1, page([3], 'c3'))
    t.event(5)
    await t.answer(2, new Error('offline'))

    expect(t.connections.at(-1)).toBe('reconnecting')
    expect(t.ids()).toEqual([5, 3])
    // Live events still show while the retry waits.
    t.event(6)
    expect(t.ids()).toEqual([6, 5, 3])

    await vi.advanceTimersByTimeAsync(1_000)
    expect(t.requests[3].params).toEqual({ after: 'c2' })
    await t.answer(3, page([3, 4, 5, 6]))

    expect(t.ids()).toEqual([6, 5, 4, 3])
    expect(t.connections.at(-1)).toBe('live')
  })

  it('backs off while catch-up keeps failing', async () => {
    const t = await connected()
    t.socket().close()
    await vi.advanceTimersByTimeAsync(1_000)
    t.socket().open()

    await t.answer(1, new Error('down'))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(t.requests).toHaveLength(3)

    await t.answer(2, new Error('down'))
    await vi.advanceTimersByTimeAsync(1_999)
    expect(t.requests).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.requests).toHaveLength(4)
  })

  it('pages back with before when history was empty', async () => {
    const t = setup()
    t.live.start()
    await vi.advanceTimersByTimeAsync(0)
    t.socket().open()
    t.live.historyLoaded(page([]))

    await t.answer(0, page([4, 3], 'c3'))
    await t.answer(1, page([2, 1]))

    expect(t.requests.map((r) => r.params)).toEqual([{}, { before: 'c3' }])
    expect(t.ids()).toEqual([4, 3, 2, 1])

    t.socket().close()
    await vi.advanceTimersByTimeAsync(1_000)
    t.socket().open()
    expect(t.requests[2].params).toEqual({ after: 'c4' })
  })

  it('abandons a catch-up whose socket closed', async () => {
    const t = await connected()
    t.socket().close()
    await vi.advanceTimersByTimeAsync(1_000)
    t.socket().open()
    t.socket().close()

    expect(t.requests[1].signal.aborted).toBe(true)
    await t.answer(1, page([3], 'c3'))

    expect(t.requests).toHaveLength(2)
    expect(t.ids()).toEqual([])
  })
})

describe('heartbeat and backoff', () => {
  it('pings every 30 seconds and stays connected on pong', async () => {
    const t = await connected()

    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(30_000)
      t.socket().message('pong')
    }

    expect(t.socket().sent).toEqual(['ping', 'ping', 'ping'])
    expect(t.sockets).toHaveLength(1)
  })

  it('reconnects when a pong is overdue', async () => {
    const t = await connected()
    await vi.advanceTimersByTimeAsync(40_000)

    expect(t.socket().closed).toBe(true)
    expect(t.connections.at(-1)).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(t.sockets).toHaveLength(2)
  })

  it('waits for the page to be active before judging a pong', async () => {
    const t = await connected()
    t.state.active = false
    await vi.advanceTimersByTimeAsync(100_000)

    expect(t.sockets).toHaveLength(1)

    t.state.active = true
    t.live.wake()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.socket().closed).toBe(true)
  })

  it('doubles the delay up to 30 seconds and resets after a sync', async () => {
    const t = setup()
    t.live.start()
    await vi.advanceTimersByTimeAsync(0)

    for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
      const count = t.sockets.length
      t.socket().close()
      await vi.advanceTimersByTimeAsync(delay * 1_000 - 1)
      expect(t.sockets).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      expect(t.sockets).toHaveLength(count + 1)
    }

    t.socket().open()
    t.live.historyLoaded(page([1]))
    await t.answer(0, page([]))
    t.socket().close()
    const count = t.sockets.length
    await vi.advanceTimersByTimeAsync(1_000)
    expect(t.sockets).toHaveLength(count + 1)
  })

  it('reconnects at once when woken during a backoff', async () => {
    const t = await connected()
    t.socket().close()
    t.live.wake()

    expect(t.sockets).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.sockets).toHaveLength(2)
  })
})

describe('stop', () => {
  it.each(['connected', 'backing off', 'retrying catch-up'])(
    'leaves no timer or socket behind while %s',
    async (when) => {
      const t = await connected()
      await vi.advanceTimersByTimeAsync(30_000)
      if (when !== 'connected') t.socket().close()
      if (when === 'retrying catch-up') {
        await vi.advanceTimersByTimeAsync(1_000)
        t.socket().open()
        await t.answer(1, new Error('down'))
      }

      t.live.stop()
      const { length } = t.sockets

      expect(t.socket().closed || when === 'backing off').toBe(true)
      expect(vi.getTimerCount()).toBe(0)

      // Late callbacks from the old socket change nothing.
      t.socket().open()
      t.socket().close()
      t.live.wake()
      expect(t.sockets).toHaveLength(length)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('never opens a socket when stopped immediately', async () => {
    const t = setup()
    t.live.start()
    t.live.stop()
    await vi.advanceTimersByTimeAsync(1_000)

    expect(t.sockets).toHaveLength(0)
  })
})
