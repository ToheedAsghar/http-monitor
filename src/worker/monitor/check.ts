import type { MonitorConfig } from './config'

export type CheckOutcome =
  'success' | 'http_error' | 'timeout' | 'network_error' | 'response_read_error'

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
  // Receives the name of a request or read failure, for logs. Not stored.
  onError?: (errorName: string) => void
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
    onError = () => {},
  }: CheckDependencies = {},
): Promise<CheckResult> {
  const checkedAtMs = now()
  const requestJson = JSON.stringify({
    source: 'http-monitor',
    id: crypto.randomUUID(),
    sentAt: new Date(checkedAtMs).toISOString(),
  })
  const startedAt = monotonicNow()
  const response = await attempt(config, send, requestJson, onError)

  return {
    targetUrl: config.targetUrl,
    checkedAtMs,
    durationMs: Math.max(0, Math.round(monotonicNow() - startedAt)),
    requestJson,
    ...response,
  }
}

async function attempt(
  { targetUrl, timeoutMs, bodyCapBytes }: MonitorConfig,
  send: NonNullable<CheckDependencies['fetch']>,
  requestJson: string,
  onError: NonNullable<CheckDependencies['onError']>,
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
    } catch (error) {
      if (controller.signal.aborted) {
        return failed(
          'timeout',
          'Request timed out before response headers were received',
        )
      }
      onError(safeName(error))
      return failed(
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

    const contentType =
      response.headers.get('content-type')?.slice(0, MAX_CONTENT_TYPE_LENGTH) ??
      null
    let body: CappedBody
    try {
      body = await readCapped(response.body, bodyCapBytes, expired)
    } catch (error) {
      if (!controller.signal.aborted) onError(safeName(error))
      return {
        statusCode: status,
        outcome: 'response_read_error',
        responseBody: null,
        responseContentType: contentType,
        responseSizeBytes: null,
        responseTruncated: false,
        errorMessage: controller.signal.aborted
          ? 'Timed out while reading the response body'
          : 'Failed to read the response body',
      }
    }
    return {
      statusCode: status,
      outcome: status >= 200 && status <= 299 ? 'success' : 'http_error',
      responseBody: body.text,
      responseContentType: contentType,
      responseSizeBytes: body.size,
      responseTruncated: body.truncated,
      errorMessage: null,
    }
  } finally {
    clearTimeout(timer)
  }
}

type CappedBody = {
  text: string | null
  // Null when reading stopped before the full size was known.
  size: number | null
  truncated: boolean
}

const MAX_CONTENT_TYPE_LENGTH = 256

// Keeps a leading byte order mark, so stored text matches the bytes received.
const DECODER_OPTIONS = { fatal: false, ignoreBOM: true }

// Never holds more than the cap plus the chunk being read.
async function readCapped(
  stream: ReadableStream<Uint8Array> | null,
  cap: number,
  expired: Promise<never>,
): Promise<CappedBody> {
  if (!stream) return { text: null, size: 0, truncated: false }

  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  let overflowed = false
  let cutShort = false
  try {
    while (!overflowed) {
      const { done, value } = await Promise.race([reader.read(), expired])
      if (done) break
      // A body exactly at the cap is read to its end before it counts as whole.
      overflowed = value.byteLength > cap - length
      const kept = value.slice(0, cap - length)
      chunks.push(kept)
      length += kept.byteLength
    }
  } catch (error) {
    // At the cap nothing more could be stored, so the body counts as read.
    if (length < cap) throw error
    cutShort = true
  } finally {
    // Not awaited: a source may never settle its cancellation.
    reader.cancel().catch(() => {})
  }

  const decoded = await new Blob(chunks).arrayBuffer()
  const decoder = new TextDecoder('utf-8', DECODER_OPTIONS)
  // `stream` drops a character the cap cut in half instead of replacing it.
  let text = decoder.decode(decoded, { stream: overflowed || cutShort })
  // Flushing shows whether such a character was dropped, which omits bytes.
  const droppedCharacter = cutShort && decoder.decode() !== ''
  // Replacement characters can make invalid input longer than the bytes read.
  const encoded = new TextEncoder().encode(text)
  const expanded = encoded.byteLength > cap
  if (expanded) {
    text = new TextDecoder('utf-8', DECODER_OPTIONS).decode(
      encoded.subarray(0, cap),
      { stream: true },
    )
  }

  return {
    text,
    size: overflowed || cutShort ? null : length,
    truncated: overflowed || droppedCharacter || expanded,
  }
}

function discard(response: Response): void {
  response.body?.cancel().catch(() => {})
}

// Only a plain identifier is passed on, so no message or payload can leak.
export function safeName(error: unknown): string {
  const name = error instanceof Object && 'name' in error ? error.name : null
  return typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name)
    ? name
    : 'Unknown'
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
