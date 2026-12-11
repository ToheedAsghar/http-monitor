import { Hono } from 'hono'
import { runCheck, safeName, type CheckResult } from './monitor/check'
import { parseMonitorConfig, type MonitorConfig } from './monitor/config'
import { publicUrl } from './public-url'
import { apiError, checks } from './routes/checks'
import { latency } from './routes/latency'
import { live } from './routes/live'
import { getMonitor } from './storage/monitor-object'
import type { SavedCheck } from './storage/queries'

export { MonitorObject } from './storage/monitor-object'

const app = new Hono<{ Bindings: Env }>()

app.route('/api/v1/checks', checks)
app.route('/api/v1/latency', latency)
app.route('/api/v1/live', live)

app.notFound((c) => c.json(apiError('not_found', 'Route not found'), 404))

// The response and the log leave out the message, which may quote stored data.
app.onError((error, c) => {
  console.error({
    event: 'api.failed',
    path: c.req.path,
    errorName: error.name,
  })
  return c.json(apiError('internal_error', 'Something went wrong'), 500)
})

// Errors are rethrown so the invocation is reported as failed.
async function runScheduledCheck(env: Env): Promise<void> {
  const targetUrl = publicUrl(env.TARGET_URL)

  let config: MonitorConfig
  try {
    config = parseMonitorConfig(env)
  } catch (error) {
    console.error({
      event: 'check.failed',
      errorCategory: 'config',
      targetUrl,
      // Names the invalid variable and never its value.
      message: (error as Error).message,
    })
    throw error
  }

  let fetchErrorName: string | undefined
  const result: CheckResult = await runCheck(config, {
    onError: (name) => (fetchErrorName = name),
  })
  const { outcome, statusCode, durationMs } = result

  let saved: SavedCheck
  try {
    saved = await getMonitor(env).saveCheck(result)
  } catch (error) {
    console.error({
      event: 'check.failed',
      errorCategory: 'storage',
      targetUrl,
      outcome,
      statusCode,
      fetchErrorName,
      errorName: safeName(error),
    })
    throw error
  }

  console.log({
    event: 'check.saved',
    checkId: saved.id,
    targetUrl,
    outcome,
    statusCode,
    durationMs,
    fetchErrorName,
  })
}

// Never throws, so that it cannot change how the check is reported.
async function runRetention(env: Env, nowMs: number): Promise<void> {
  try {
    const result = await getMonitor(env).applyRetention(nowMs)
    if (result && (result.deleted > 0 || result.cleared > 0)) {
      console.log({ event: 'retention.applied', ...result })
    }
  } catch (error) {
    console.error({
      event: 'retention.failed',
      errorCategory: 'storage',
      errorName: safeName(error),
    })
  }
}

export default {
  fetch: app.fetch,
  async scheduled(controller, env) {
    // The check goes first. Cleanup runs whether or not it was saved.
    try {
      await runScheduledCheck(env)
    } finally {
      await runRetention(env, controller.scheduledTime)
    }
  },
} satisfies ExportedHandler<Env>
