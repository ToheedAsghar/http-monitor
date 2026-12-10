// Keeps the dashboard's rows complete across a socket that comes and goes.
// Each time the socket opens, it reads over REST whatever was saved since the
// last sync, so a save is never lost to a gap between connections.
import type { CheckList, CheckSummary } from '../shared/checks'
import type { PageParams } from './checks-api'

const CONNECT_TIMEOUT_MS = 10_000
const PING_INTERVAL_MS = 30_000
const PONG_TIMEOUT_MS = 10_000
const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000

export type Connection = 'connecting' | 'live' | 'reconnecting'

export type SocketHandlers = {
  open: () => void
  message: (data: unknown) => void
  close: () => void
}

export type Socket = {
  send: (data: string) => void
  close: () => void
}

export type LiveChecksOptions = {
  openSocket: (handlers: SocketHandlers) => Socket
  fetchPage: (params: PageParams, signal: AbortSignal) => Promise<CheckList>
  onChecks: (checks: CheckSummary[]) => void
  onConnection: (connection: Connection) => void
  // The socket opened or failed, so history can be requested. Called on every
  // such change, not only the first.
  onSocketSettled: () => void
  isPageActive: () => boolean
}

export function retryDelay(attempt: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** attempt, MAX_RETRY_MS)
}

export function openLiveSocket(handlers: SocketHandlers): Socket {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  const socket = new WebSocket(`${scheme}://${location.host}/api/v1/live`)
  socket.onopen = () => handlers.open()
  socket.onmessage = (event) => handlers.message(event.data)
  // An error is always followed by a close.
  socket.onclose = () => handlers.close()
  return {
    send: (data) => socket.send(data),
    close: () => socket.close(),
  }
}

function createdCheck(data: unknown): CheckSummary | null {
  if (typeof data !== 'string') return null
  try {
    const event = JSON.parse(data)
    return event?.type === 'check.created' ? event.data : null
  } catch {
    // `pong` ends up here too.
    return null
  }
}

export function createLiveChecks(options: LiveChecksOptions) {
  let stopped = false
  let socket: Socket | null = null
  // Rises whenever a socket is abandoned, so its late callbacks are ignored.
  let generation = 0
  let open = false

  // Position of the newest check read over REST. Live events never move it:
  // an event that failed to arrive would then be skipped for good.
  let cursor: string | null = null
  let historyReady = false
  // The first history request failed, so events are no longer held for it.
  let historyUnavailable = false
  let syncing: AbortController | null = null
  let buffer: CheckSummary[] = []

  let connectAttempts = 0
  let syncAttempts = 0
  let connectTimer: ReturnType<typeof setTimeout> | undefined
  let openTimer: ReturnType<typeof setTimeout> | undefined
  let syncTimer: ReturnType<typeof setTimeout> | undefined
  let pingTimer: ReturnType<typeof setInterval> | undefined
  let pongTimer: ReturnType<typeof setTimeout> | undefined

  function flush() {
    if (buffer.length === 0) return
    options.onChecks(buffer)
    buffer = []
  }

  const awaitingHistory = () => !historyReady && !historyUnavailable

  function closeSocket() {
    generation++
    open = false
    clearTimeout(openTimer)
    clearTimeout(syncTimer)
    clearInterval(pingTimer)
    clearTimeout(pongTimer)
    pongTimer = undefined
    syncing?.abort()
    syncing = null
    socket?.close()
    socket = null
  }

  function drop() {
    closeSocket()
    // Buffered rows are saved checks, so show them while disconnected.
    if (!awaitingHistory()) flush()
    options.onConnection('reconnecting')
    options.onSocketSettled()
    connectTimer = setTimeout(connect, retryDelay(connectAttempts++))
  }

  function connect() {
    connectTimer = undefined
    const mine = ++generation
    openTimer = setTimeout(drop, CONNECT_TIMEOUT_MS)
    socket = options.openSocket({
      open() {
        if (mine !== generation) return
        clearTimeout(openTimer)
        open = true
        pingTimer = setInterval(ping, PING_INTERVAL_MS)
        options.onSocketSettled()
        if (historyReady) void sync()
        else if (historyUnavailable) options.onConnection('live')
      },
      message(data) {
        if (mine !== generation) return
        if (data === 'pong') {
          clearTimeout(pongTimer)
          pongTimer = undefined
          return
        }
        const check = createdCheck(data)
        if (!check) return
        if (awaitingHistory() || syncing) buffer.push(check)
        else options.onChecks([check])
      },
      close() {
        if (mine === generation) drop()
      },
    })
  }

  function ping() {
    if (pongTimer !== undefined) return
    socket?.send('ping')
    pongTimer = setTimeout(() => {
      pongTimer = undefined
      // A hidden page may be throttled, so only an active one is judged.
      if (options.isPageActive()) drop()
    }, PONG_TIMEOUT_MS)
  }

  // Delivers every check saved after the cursor and returns the new cursor.
  async function catchUp(signal: AbortSignal): Promise<string | null> {
    async function read(params: PageParams) {
      const page = await options.fetchPage(params, signal)
      signal.throwIfAborted()
      options.onChecks(page.items)
      return page
    }

    if (cursor === null) {
      // History was empty, so everything saved since is new.
      let page = await read({})
      const newest = page.items[0]?.cursor ?? null
      while (page.nextCursor !== null) {
        page = await read({ before: page.nextCursor })
      }
      return newest
    }

    let last = cursor
    let after: string | null = cursor
    while (after !== null) {
      const page: CheckList = await read({ after })
      last = page.items.at(-1)?.cursor ?? last
      after = page.nextCursor
    }
    return last
  }

  async function sync() {
    const attempt = new AbortController()
    syncing = attempt
    try {
      const synced = await catchUp(attempt.signal)
      if (attempt.signal.aborted) return
      cursor = synced
      syncing = null
      connectAttempts = 0
      syncAttempts = 0
      flush()
      options.onConnection('live')
    } catch {
      if (attempt.signal.aborted) return
      syncing = null
      flush()
      options.onConnection('reconnecting')
      syncTimer = setTimeout(sync, retryDelay(syncAttempts++))
    }
  }

  return {
    start() {
      options.onConnection('connecting')
      // Deferred, so a mount that is undone at once never opens a socket.
      connectTimer = setTimeout(connect, 0)
    },
    stop() {
      stopped = true
      clearTimeout(connectTimer)
      closeSocket()
      buffer = []
    },
    // Takes the first unfiltered history page. Later calls change nothing.
    historyLoaded(page: CheckList) {
      if (stopped || historyReady) return
      historyReady = true
      cursor = page.items[0]?.cursor ?? null
      if (open) void sync()
      else flush()
    },
    // History could not be read. Show live rows meanwhile.
    historyFailed() {
      if (stopped || !awaitingHistory()) return
      historyUnavailable = true
      flush()
      if (open) options.onConnection('live')
    },
    // The page became active again: check the socket without waiting.
    wake() {
      if (stopped) return
      if (open) ping()
      else if (!socket && connectTimer !== undefined) {
        clearTimeout(connectTimer)
        connect()
      }
    },
  }
}
