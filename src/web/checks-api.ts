import type { ApiError, CheckDetail, CheckList } from '../shared/checks'
import type { LatencySeries } from '../shared/latency'

const REQUEST_TIMEOUT_MS = 15_000

export type PageParams = { before?: string; after?: string }

// The API has no such record, so asking again will not help.
export class NotFoundError extends Error {}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  // A hung request must fail, or catch-up would never be retried.
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as ApiError | null
      const message =
        body?.error?.message ?? `Request failed with status ${response.status}`
      throw response.status === 404
        ? new NotFoundError(message)
        : new Error(message)
    }
    return (await response.json()) as T
  } catch (error) {
    // The browser's own wording for this does not help a reader.
    if (timeout.aborted) {
      throw new Error('The request timed out', { cause: error })
    }
    throw error
  }
}

export function fetchChecks(
  params: PageParams,
  signal?: AbortSignal,
): Promise<CheckList> {
  const query = new URLSearchParams(params).toString()
  return getJson(`/api/v1/checks${query && `?${query}`}`, signal)
}

export function fetchCheck(
  id: string,
  signal?: AbortSignal,
): Promise<CheckDetail> {
  return getJson(`/api/v1/checks/${encodeURIComponent(id)}`, signal)
}

// `demo` selects the API's fixed synthetic series instead of saved checks.
export function fetchLatency(
  signal?: AbortSignal,
  demo?: 'spike',
): Promise<LatencySeries> {
  return getJson(`/api/v1/latency${demo ? `?demo=${demo}` : ''}`, signal)
}
