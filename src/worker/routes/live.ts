import { Hono } from 'hono'
import { getMonitor } from '../storage/monitor-object'
import { apiError } from './checks'

// No Origin check: the socket is read-only, takes no credentials and carries
// only the summaries that anyone can already read from `/api/v1/checks`.
export const live = new Hono<{ Bindings: Env }>().get('/', (c) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    c.header('Upgrade', 'websocket')
    return c.json(
      apiError(
        'upgrade_required',
        'This route only accepts WebSocket connections',
      ),
      426,
    )
  }
  // The object holds the socket, so it can hibernate and broadcast.
  return getMonitor(c.env).fetch(c.req.raw)
})
