export type MonitorConfig = {
  targetUrl: string
  timeoutMs: number
  bodyCapBytes: number
}

// setTimeout fires immediately for longer delays.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1
// A SQLite row in a Durable Object has a size limit, and an oversized insert
// would lose the attempt. 1 MiB leaves ample headroom for the other columns.
// https://developers.cloudflare.com/durable-objects/platform/limits/
const MAX_BODY_CAP_BYTES = 1024 * 1024

export function parseMonitorConfig(env: {
  TARGET_URL?: string
  TIMEOUT_MS?: string
  BODY_CAP_BYTES?: string
}): MonitorConfig {
  return {
    targetUrl: parseTargetUrl(env.TARGET_URL),
    timeoutMs: parsePositiveInteger(
      'TIMEOUT_MS',
      env.TIMEOUT_MS,
      MAX_TIMER_DELAY_MS,
    ),
    bodyCapBytes: parsePositiveInteger(
      'BODY_CAP_BYTES',
      env.BODY_CAP_BYTES,
      MAX_BODY_CAP_BYTES,
    ),
  }
}

// The target is shown to anyone who reads the history, so it must be public.
// Credentials, query strings and fragments are refused because they commonly
// carry secrets. Messages name the variable only, so a rejected value is never
// logged.
function parseTargetUrl(value = ''): string {
  const url = URL.canParse(value) ? new URL(value) : null
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    // Checked on the raw text: `search` and `hash` are empty for a bare mark.
    /[?#]/.test(value)
  ) {
    throw new Error(
      'TARGET_URL must be an http or https URL without credentials, a query string or a fragment',
    )
  }
  return value
}

function parsePositiveInteger(name: string, value = '', max: number): number {
  const parsed = Number(value)
  if (!/^[1-9]\d*$/.test(value) || parsed > max) {
    throw new Error(`${name} must be a positive integer no greater than ${max}`)
  }
  return parsed
}
