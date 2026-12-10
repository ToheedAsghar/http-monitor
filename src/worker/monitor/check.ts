import type { MonitorConfig } from './config'

export type CheckOutcome =
  | 'success'
  | 'http_error'
  | 'timeout'
  | 'network_error'
  | 'response_read_error'

// One row of the spec's `checks` table, without its ID.
export type CheckResult = {
  targetUrl: string
  checkedAtMs: number
  durationMs: number
  statusCode: number | null
  outcome: CheckOutcome
  requestJson: string
  responseBody: string | null
  responseContentType: string | null
  responseSizeBytes: number | null
  responseTruncated: boolean
  errorMessage: string | null
}

export type CheckDependencies = {
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  now?: () => number
  monotonicNow?: () => number
}

type ResponseFields = Pick<
  CheckResult,
  | 'statusCode'
  | 'outcome'
  | 'responseBody'
  | 'responseContentType'
  | 'responseSizeBytes'
  | 'responseTruncated'
  | 'errorMessage'
>

export async function runCheck(
  config: MonitorConfig,
  {
    // Wrapped because workerd rejects a fetch called with another `this`.
    fetch: send = (url, init) => fetch(url, init),
    now = Date.now,
    monotonicNow = () => performance.now(),
  }: CheckDependencies = {},
): Promise<CheckResult> {
  const checkedAtMs = now()
  const requestJson = JSON.stringify({
    source: 'http-monitor',
    id: crypto.randomUUID(),
    sentAt: new Date(checkedAtMs).toISOString(),
  })
  const startedAt = monotonicNow()
  const response = await attempt(config, send, requestJson)

  return {
    targetUrl: config.targetUrl,
    checkedAtMs,
    durationMs: Math.max(0, Math.round(monotonicNow() - startedAt)),
    requestJson,
    ...response,
  }
}

async function attempt(
  { targetUrl, timeoutMs }: MonitorConfig,
  send: NonNullable<CheckDependencies['fetch']>,
  requestJson: string,
): Promise<ResponseFields> {
  const controller = new AbortController()
  let timer: number | null = null
  // Raced against I/O, so a source that ignores the signal cannot hang a check.
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error('expired'))
    }, timeoutMs)
  })

  try {
    let response: Response
    try {
      const pending = send(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestJson,
        redirect: 'manual',
        signal: controller.signal,
      })
      // Release a response that arrives after the check has already timed out.
      pending.then(
        (late) => {
          if (controller.signal.aborted) discard(late)
        },
        () => {},
      )
      response = await Promise.race([pending, expired])
    } catch {
      return controller.signal.aborted
        ? failed(
            'timeout',
            'Request timed out before response headers were received',
          )
        : failed(
            'network_error',
            'Request failed before response headers were received',
          )
    }

    const { status } = response
    // The checks table only stores statuses in this range.
    if (status < 100 || status > 599) {
      discard(response)
      return failed('network_error', 'Response had an invalid HTTP status code')
    }

    const body = await response.text()
    return {
      statusCode: status,
      outcome: status >= 200 && status <= 299 ? 'success' : 'http_error',
      responseBody: response.body ? body : null,
      responseContentType: response.headers.get('content-type'),
      responseSizeBytes: new TextEncoder().encode(body).byteLength,
      responseTruncated: false,
      errorMessage: null,
    }
  } finally {
    clearTimeout(timer)
  }
}

function discard(response: Response): void {
  response.body?.cancel().catch(() => {})
}

function failed(
  outcome: 'timeout' | 'network_error',
  errorMessage: string,
): ResponseFields {
  return {
    statusCode: null,
    outcome,
    responseBody: null,
    responseContentType: null,
    responseSizeBytes: null,
    responseTruncated: false,
    errorMessage,
  }
}
