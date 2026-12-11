import { DurableObject } from 'cloudflare:workers'
import type { ApiError, CheckCreated } from '../../shared/checks'
import { safeName, type CheckResult } from '../monitor/check'
import { publicUrl } from '../public-url'
import { applyMigrations } from './migrations'
import {
  getCheck,
  insertCheck,
  listChecks,
  listLatencyRows,
  summarize,
  type ListChecksParams,
  type ListLatencyRowsParams,
  type SavedCheck,
} from './queries'
import { applyRetention } from './retention'

// Anyone may connect, so this bounds what one broadcast has to do.
const MAX_LIVE_SOCKETS = 100

export class MonitorObject extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // No request reaches the object until the schema is current.
    ctx.blockConcurrencyWhile(async () => applyMigrations(ctx.storage))
    // Keepalives are answered without waking a hibernating object.
    // https://developers.cloudflare.com/durable-objects/api/state/#setwebsocketautoresponse
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('ping', 'pong'),
    )
  }

  // Only `/api/v1/live` upgrade requests are forwarded here. Accepting through
  // `ctx` lets the object hibernate while sockets stay connected.
  // https://developers.cloudflare.com/durable-objects/best-practices/websockets/
  fetch(): Response {
    if (this.ctx.getWebSockets().length >= MAX_LIVE_SOCKETS) {
      const body: ApiError = {
        error: {
          code: 'too_many_connections',
          message: 'Too many live connections. Try again later',
        },
      }
      return Response.json(body, { status: 503 })
    }
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    return new Response(null, { status: 101, webSocket: client })
  }

  // The socket only sends events. The runtime answers `ping` itself, so
  // anything that arrives here is not part of the protocol.
  webSocketMessage(socket: WebSocket): void {
    socket.close(1008, 'Messages are not accepted')
  }

  // Replies to the peer's close. The Vitest pool needs this: without it a client
  // close never completes there. It has not been shown to be necessary under
  // the Vite dev server or in production. Reserved codes cannot be sent back.
  webSocketClose(socket: WebSocket, code: number): void {
    socket.close([1004, 1005, 1006, 1015].includes(code) ? undefined : code)
  }

  webSocketError(_socket: WebSocket, error: unknown): void {
    console.error({ event: 'live.socket_error', errorName: safeName(error) })
  }

  // The insert commits on its own, so anything after it may announce the row.
  saveCheck(result: CheckResult): SavedCheck {
    const saved = insertCheck(this.ctx.storage.sql, result)
    this.broadcast(saved)
    return saved
  }

  // Never throws, because the row is already saved. A client that misses the
  // event recovers it from the history API.
  private broadcast(saved: SavedCheck): void {
    const logFailure = (error: unknown) =>
      console.error({
        event: 'live.delivery_failed',
        errorCategory: 'delivery',
        checkId: saved.id,
        targetUrl: publicUrl(saved.targetUrl),
        errorName: safeName(error),
      })

    try {
      const event: CheckCreated = {
        type: 'check.created',
        data: summarize(saved),
      }
      const message = JSON.stringify(event)
      for (const socket of this.ctx.getWebSockets()) {
        // One broken socket must not stop the others.
        try {
          socket.send(message)
        } catch (error) {
          logFailure(error)
        }
      }
    } catch (error) {
      logFailure(error)
    }
  }

  listChecks(params: ListChecksParams) {
    return listChecks(this.ctx.storage.sql, params)
  }

  listLatencyRows(params: ListLatencyRowsParams) {
    return listLatencyRows(this.ctx.storage.sql, params)
  }

  getCheck(id: number) {
    return getCheck(this.ctx.storage.sql, id)
  }

  applyRetention(nowMs: number) {
    return applyRetention(this.ctx.storage, nowMs)
  }
}

// One object holds the whole history.
export function getMonitor(env: Env) {
  return env.MONITOR.getByName('monitor')
}
