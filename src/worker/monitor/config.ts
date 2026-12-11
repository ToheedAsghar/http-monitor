export type MonitorConfig = {
  targetUrl: string
  timeoutMs: number
  bodyCapBytes: number
}

// setTimeout fires immediately for longer delays.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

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
    bodyCapBytes: parsePositiveInteger('BODY_CAP_BYTES', env.BODY_CAP_BYTES),
  }
}

// Messages name the variable only, so a rejected value is never logged.
function parseTargetUrl(value = ''): string {
  const url = URL.canParse(value) ? new URL(value) : null
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error(
      'TARGET_URL must be an http or https URL without credentials',
    )
  }
  return value
}

function parsePositiveInteger(
  name: string,
  value = '',
  max = Number.MAX_SAFE_INTEGER,
): number {
  const parsed = Number(value)
  if (!/^[1-9]\d*$/.test(value) || parsed > max) {
    throw new Error(`${name} must be a positive integer no greater than ${max}`)
  }
  return parsed
}
