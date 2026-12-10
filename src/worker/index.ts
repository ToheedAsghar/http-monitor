import { Hono } from 'hono'

export { MonitorObject } from './storage/monitor-object'

const app = new Hono<{ Bindings: Env }>()

app.notFound((c) =>
  c.json({ error: { code: 'not_found', message: 'Route not found' } }, 404),
)

export default {
  fetch: app.fetch,
  // Scaffold only: the outbound check and persistence are not implemented yet.
  scheduled(controller, env) {
    console.log({
      event: 'check.scheduled',
      cron: controller.cron,
      targetUrl: env.TARGET_URL,
      timeoutMs: env.TIMEOUT_MS,
      bodyCapBytes: env.BODY_CAP_BYTES,
    })
  },
} satisfies ExportedHandler<Env>
