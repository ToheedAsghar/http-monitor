import { DurableObject } from 'cloudflare:workers'
import type { CheckCreated } from '../../shared/checks'
import { loggableUrl } from '../loggable-url'
import { safeName, type CheckResult } from '../monitor/check'
import { applyMigrations } from './migrations'
import {
  getCheck,
  insertCheck,
  listChecks,
  summarize,
  type ListChecksParams,
  type SavedCheck,
} from './queries'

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
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    return new Response(null, { status: 101, webSocket: client })
  }

  // Replies to the peer's close. The documented automatic reply did not reach
  // the client in local workerd. Reserved codes cannot be sent back.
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

  // A failed delivery is only logged. The row is saved, and that client
  // recovers it from the history API.
  private broadcast(saved: SavedCheck): void {
    const event: CheckCreated = {
      type: 'check.created',
      data: summarize(saved),
    }
    const message = JSON.stringify(event)
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(message)
      } catch (error) {
        console.error({
          event: 'live.delivery_failed',
          errorCategory: 'delivery',
          checkId: saved.id,
          targetUrl: loggableUrl(saved.targetUrl),
          errorName: safeName(error),
        })
      }
    }
  }

  listChecks(params: ListChecksParams) {
    return listChecks(this.ctx.storage.sql, params)
  }

  getCheck(id: number) {
    return getCheck(this.ctx.storage.sql, id)
  }
}

// One object holds the whole history.
export function getMonitor(env: Env) {
  return env.MONITOR.getByName('monitor')
}
