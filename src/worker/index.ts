import { Hono } from 'hono'
import { runCheck, safeName, type CheckResult } from './monitor/check'
import { parseMonitorConfig, type MonitorConfig } from './monitor/config'
import { apiError, checks } from './routes/checks'
import { getMonitor } from './storage/monitor-object'
import type { SavedCheck } from './storage/queries'

export { MonitorObject } from './storage/monitor-object'

const app = new Hono<{ Bindings: Env }>()

app.route('/api/v1/checks', checks)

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

// Credentials and query strings may hold secrets, so logs carry neither.
function loggableUrl(value: string): string | null {
  if (!URL.canParse(value)) return null
  const { protocol, origin, pathname } = new URL(value)
  return protocol === 'http:' || protocol === 'https:'
    ? origin + pathname
    : null
}

// Errors are rethrown so the invocation is reported as failed.
async function runScheduledCheck(env: Env): Promise<void> {
  const targetUrl = loggableUrl(env.TARGET_URL)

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

export default {
  fetch: app.fetch,
  scheduled(_controller, env) {
    return runScheduledCheck(env)
  },
} satisfies ExportedHandler<Env>
