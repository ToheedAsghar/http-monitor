import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckDetail } from '../../src/shared/checks'
import { App } from '../../src/web/App'
import { check, page } from './fixtures'
import { series } from './latency-fixtures'

class FakeWebSocket {
  static all: FakeWebSocket[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  closed = false
  url: string

  constructor(url: string) {
    this.url = url
    FakeWebSocket.all.push(this)
  }
  send() {}
  close() {
    this.closed = true
  }
}

type Reply = { status?: number; body: unknown }
// Replies by URL. A list is used up in order and its last entry repeats.
let replies: Record<string, Reply[]>
// History and detail requests. The latency chart's are counted apart.
const requested: string[] = []
const latencyRequested: string[] = []
const emptyLatency = series([], { nextForecast: null })

const socket = () => FakeWebSocket.all.at(-1)!

beforeEach(() => {
  replies = { '/api/v1/latency': [{ body: emptyLatency }] }
  requested.length = 0
  latencyRequested.length = 0
  FakeWebSocket.all = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.stubGlobal('fetch', async (url: string) => {
    ;(url.startsWith('/api/v1/latency') ? latencyRequested : requested).push(
      url,
    )
    const queue = replies[url]
    if (!queue) throw new Error(`Unexpected request: ${url}`)
    const { status = 200, body } = queue.length > 1 ? queue.shift()! : queue[0]
    return new Response(JSON.stringify(body), { status })
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function renderApp() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>
    </StrictMode>,
  )
}

// The socket is opened a tick after mount.
async function openSocket() {
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
  await act(async () => socket().onopen?.())
}

const failure = {
  status: 500,
  body: { error: { code: 'internal_error', message: 'Something went wrong' } },
}

const detail: CheckDetail = {
  ...check(2),
  requestJson: '{"nonce":"abc"}',
  responseBody: '<img src=x onerror=alert(1)>',
  responseContentType: 'text/html',
  responseSizeBytes: 70_000,
  responseTruncated: true,
  responseBodyExpired: false,
  errorMessage: null,
}

const receive = (id: number) =>
  socket().onmessage?.({
    data: JSON.stringify({ type: 'check.created', data: check(id) }),
  })

const bodyRows = () => screen.getAllByRole('row').slice(1)

describe('history', () => {
  it('shows loading, then a row for each check', async () => {
    replies['/api/v1/checks'] = [
      {
        body: {
          items: [check(2, { outcome: 'timeout', statusCode: null }), check(1)],
          nextCursor: null,
        },
      },
    ]
    replies['/api/v1/checks?after=c2'] = [{ body: page([]) }]
    renderApp()

    expect(screen.getByText('Loading check history…')).toBeDefined()
    await openSocket()
    await screen.findByRole('table')

    const [newest, oldest] = bodyRows()
    expect(newest.textContent).toContain('Timeout')
    expect(newest.textContent).toContain('102 ms')
    expect(oldest.textContent).toContain('Success · 200')
    expect(oldest.querySelector('time')?.getAttribute('dateTime')).toBe(
      check(1).checkedAt,
    )
    expect(screen.queryByText('Loading check history…')).toBeNull()
  })

  it('opens one socket under StrictMode and closes it on unmount', async () => {
    replies['/api/v1/checks'] = [{ body: page([]) }]
    const { unmount } = renderApp()
    await openSocket()

    expect(FakeWebSocket.all).toHaveLength(1)
    expect(socket().url).toBe(`ws://${location.host}/api/v1/live`)
    unmount()
    expect(socket().closed).toBe(true)
  })

  it('shows the empty state, then the first live check', async () => {
    replies['/api/v1/checks'] = [{ body: page([]) }]
    renderApp()
    await openSocket()

    await screen.findByText(/No checks saved yet/)
    await screen.findByText('Live updates connected.')
    await act(async () =>
      socket().onmessage?.({
        data: JSON.stringify({ type: 'check.created', data: check(1) }),
      }),
    )

    expect(bodyRows()).toHaveLength(1)
  })

  it('keeps the retry button focused, then moves focus on success', async () => {
    replies['/api/v1/checks'] = [failure]
    renderApp()
    await openSocket()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Something went wrong')
    const retry = screen.getByRole('button', { name: 'Try again' })
    await userEvent.click(retry)
    // Still failing: the same alert and button stay, and keep focus.
    await vi.waitFor(() => expect(requested).toHaveLength(2))
    await vi.waitFor(() =>
      expect(retry.getAttribute('aria-disabled')).toBe('false'),
    )
    expect(screen.getByRole('alert')).toBe(alert)
    expect(document.activeElement).toBe(retry)

    replies['/api/v1/checks'] = [{ body: page([1]) }]
    replies['/api/v1/checks?after=c1'] = [{ body: page([]) }]
    await userEvent.click(retry)
    await screen.findByRole('table')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: 'Check history' }),
    )
  })

  it('shows live rows and retries by itself while history fails', async () => {
    vi.useFakeTimers()
    replies['/api/v1/checks'] = [failure]
    renderApp()
    await act(() => vi.advanceTimersByTimeAsync(0))
    await act(async () => socket().onopen?.())
    await act(async () => receive(2))
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(screen.getByText('Live updates connected.')).toBeDefined()
    expect(bodyRows()).toHaveLength(1)
    const alert = screen.getByRole('alert')

    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(requested).toHaveLength(2)
    await act(() => vi.advanceTimersByTimeAsync(1_900))
    expect(requested).toHaveLength(2)
    expect(screen.getByRole('alert')).toBe(alert)

    replies['/api/v1/checks'] = [{ body: page([2, 1]) }]
    replies['/api/v1/checks?after=c2'] = [{ body: page([]) }]
    await act(() => vi.advanceTimersByTimeAsync(100))
    await act(() => vi.advanceTimersByTimeAsync(10))

    expect(requested.slice(2)).toEqual([
      '/api/v1/checks',
      '/api/v1/checks?after=c2',
    ])
    expect(bodyRows()).toHaveLength(2)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('refetches failed history as soon as the socket reopens', async () => {
    replies['/api/v1/checks'] = [failure]
    renderApp()
    await openSocket()
    await screen.findByRole('alert')

    replies['/api/v1/checks'] = [{ body: page([1]) }]
    replies['/api/v1/checks?after=c1'] = [{ body: page([]) }]
    await act(async () => socket().onclose?.())

    // Sooner than the first backoff retry, which takes a second.
    await screen.findByRole('table', {}, { timeout: 500 })
  })

  it('announces loading and empty in one live region', async () => {
    replies['/api/v1/checks'] = [{ body: page([]) }]
    renderApp()
    const region = screen.getByText('Loading check history…')
    expect(region.getAttribute('role')).toBe('status')
    await openSocket()

    await vi.waitFor(() =>
      expect(region.textContent).toContain('No checks saved yet'),
    )
  })

  it.each([
    ['the page becomes visible', () => document, 'visibilitychange'],
    ['the browser comes online', () => window, 'online'],
  ])('reconnects at once when %s', async (_, target, type) => {
    replies['/api/v1/checks'] = [{ body: page([1]) }]
    replies['/api/v1/checks?after=c1'] = [{ body: page([]) }]
    renderApp()
    await openSocket()
    await screen.findByText('Live updates connected.')
    await act(async () => socket().onclose?.())

    await act(async () => {
      target().dispatchEvent(new Event(type))
    })

    expect(FakeWebSocket.all).toHaveLength(2)
  })

  it('keeps rows visible while reconnecting', async () => {
    replies['/api/v1/checks'] = [{ body: page([1]) }]
    replies['/api/v1/checks?after=c1'] = [{ body: page([]) }]
    renderApp()
    await openSocket()
    await screen.findByText('Live updates connected.')

    await act(async () => socket().onclose?.())

    expect(screen.getByText(/Reconnecting/)).toBeDefined()
    expect(bodyRows()).toHaveLength(1)
  })

  it('loads older checks and keeps focus after the last page', async () => {
    replies['/api/v1/checks'] = [{ body: page([3], 'c3') }]
    replies['/api/v1/checks?after=c3'] = [{ body: page([]) }]
    replies['/api/v1/checks?before=c3'] = [failure, { body: page([2, 1]) }]
    renderApp()
    await openSocket()

    const button = await screen.findByRole('button', { name: 'Load older' })
    await userEvent.click(button)
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not load older checks',
    )

    await userEvent.click(button)
    await vi.waitFor(() => expect(bodyRows()).toHaveLength(3))
    expect(button.textContent).toBe('No older checks')
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(button)
  })

  it('merges a live event that arrives while older checks load', async () => {
    replies['/api/v1/checks'] = [{ body: page([3], 'c3') }]
    replies['/api/v1/checks?after=c3'] = [{ body: page([]) }]
    replies['/api/v1/checks?before=c3'] = [{ body: page([2, 1]) }]
    renderApp()
    await openSocket()
    await screen.findByText('Live updates connected.')
    const fetch = globalThis.fetch
    let release = () => {}
    vi.stubGlobal('fetch', async (url: string) => {
      // The live event also refreshes the latency chart, which is not held.
      if (url !== '/api/v1/latency') {
        await new Promise<void>((resolve) => (release = resolve))
      }
      return fetch(url)
    })

    await userEvent.click(screen.getByRole('button', { name: 'Load older' }))
    await act(async () => receive(4))
    expect(bodyRows()).toHaveLength(2)
    await act(async () => release())

    await vi.waitFor(() => expect(bodyRows()).toHaveLength(4))
    const times = bodyRows().map((row) =>
      row.querySelector('time')?.getAttribute('dateTime'),
    )
    expect(times).toEqual([4, 3, 2, 1].map((id) => check(id).checkedAt))
  })
})

describe('latency chart', () => {
  it('leaves the history usable when the chart cannot load', async () => {
    replies['/api/v1/latency'] = [failure]
    replies['/api/v1/checks'] = [{ body: page([1]) }]
    replies['/api/v1/checks?after=c1'] = [{ body: page([]) }]
    renderApp()
    await openSocket()

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not load the latency chart',
    )
    await screen.findByRole('table')
    expect(bodyRows()).toHaveLength(1)
    expect(screen.getByRole('button', { name: /^Details/ })).toBeDefined()
  })
})

describe('latency chart refresh', () => {
  async function liveWithHistory() {
    replies['/api/v1/checks'] = [{ body: page([1]) }]
    replies['/api/v1/checks?after=c1'] = [{ body: page([]) }]
    renderApp()
    await openSocket()
    await screen.findByText('Live updates connected.')
    // Settle the chart's first request.
    await screen.findByText(/No checks in the last 24 hours yet/)
    return latencyRequested.length
  }

  it('refreshes once for a live save and not for its duplicate', async () => {
    const before = await liveWithHistory()

    await act(async () => receive(2))
    await vi.waitFor(() => expect(latencyRequested).toHaveLength(before + 1))
    await act(async () => receive(2))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))

    expect(latencyRequested).toHaveLength(before + 1)
    expect(bodyRows()).toHaveLength(2)
  })

  it('refreshes once after catching up on checks missed while away', async () => {
    const before = await liveWithHistory()

    await act(async () => socket().onclose?.())
    expect(screen.getByText(/Reconnecting/)).toBeDefined()
    // The new socket's catch-up reads two missed checks over two pages.
    replies['/api/v1/checks?after=c1'] = [
      { body: { items: [check(2)], nextCursor: 'c2' } },
    ]
    replies['/api/v1/checks?after=c2'] = [{ body: page([3]) }]
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    expect(latencyRequested).toHaveLength(before)
    await act(async () => socket().onopen?.())

    await screen.findByText('Live updates connected.')
    expect(bodyRows()).toHaveLength(3)
    await vi.waitFor(() => expect(latencyRequested).toHaveLength(before + 1))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(latencyRequested).toHaveLength(before + 1)
  })
})

describe('latency demo', () => {
  afterEach(() => window.history.replaceState(null, '', '/'))

  it('shows the demo chart beside the real history', async () => {
    window.history.replaceState(null, '', '/?demo=spike')
    replies['/api/v1/latency?demo=spike'] = [
      {
        body: series([], {
          nextForecast: null,
          demo: true,
          targetUrl: 'https://demo.invalid/latency-spike',
        }),
      },
    ]
    replies['/api/v1/checks'] = [{ body: page([1]) }]
    replies['/api/v1/checks?after=c1'] = [{ body: page([]) }]
    renderApp()
    await openSocket()

    await screen.findByText('Live updates connected.')
    expect(
      screen.getByRole('link', { name: 'Return to live data' }),
    ).toBeDefined()
    await act(async () => receive(2))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))

    expect(bodyRows()).toHaveLength(2)
    expect(new Set(latencyRequested)).toEqual(
      new Set(['/api/v1/latency?demo=spike']),
    )
  })

  it('shows the live view for any other demo value', async () => {
    window.history.replaceState(null, '', '/?demo=other')
    replies['/api/v1/checks'] = [{ body: page([]) }]
    renderApp()
    await openSocket()

    await screen.findByText(/No checks in the last 24 hours yet/)
    expect(new Set(latencyRequested)).toEqual(new Set(['/api/v1/latency']))
    expect(
      screen.queryByRole('link', { name: 'Return to live data' }),
    ).toBeNull()
  })
})

describe('row details', () => {
  beforeEach(() => {
    replies['/api/v1/checks'] = [{ body: page([2]) }]
    replies['/api/v1/checks?after=c2'] = [{ body: page([]) }]
  })

  async function expand() {
    renderApp()
    await openSocket()
    const button = await screen.findByRole('button', { name: /^Details/ })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    button.focus()
    await userEvent.keyboard('{Enter}')
    expect(button.getAttribute('aria-expanded')).toBe('true')
    return button
  }

  it('opens by keyboard, renders payloads as text and closes', async () => {
    replies['/api/v1/checks/2'] = [{ body: detail }]
    const button = await expand()

    expect(await screen.findByText(detail.requestJson)).toBeDefined()
    expect(screen.getByText(detail.responseBody!)).toBeDefined()
    expect(document.querySelector('img')).toBeNull()
    expect(screen.getByText('text/html')).toBeDefined()
    expect(screen.getByText(/70,000 bytes/).textContent).toContain('truncated')
    const panel = button.getAttribute('aria-controls')!
    expect(document.getElementById(panel)).not.toBeNull()

    await userEvent.keyboard(' ')
    expect(screen.queryByText(detail.requestJson)).toBeNull()
    expect(requested).toContain('/api/v1/checks/2')
  })

  it('shows the recorded error when there is no response', async () => {
    replies['/api/v1/checks/2'] = [
      {
        body: {
          ...detail,
          statusCode: null,
          outcome: 'network_error',
          responseBody: null,
          responseContentType: null,
          responseSizeBytes: null,
          responseTruncated: false,
          errorMessage: 'Connection refused',
        },
      },
    ]
    await expand()

    expect(await screen.findByText('Connection refused')).toBeDefined()
    expect(screen.getByText('No response body was recorded.')).toBeDefined()
  })

  it('keeps focus through a failed and a successful retry', async () => {
    replies['/api/v1/checks/2'] = [failure]
    await expand()

    const alert = await screen.findByRole('alert')
    const retry = screen.getByRole('button', { name: 'Try again' })
    await userEvent.click(retry)
    await vi.waitFor(() =>
      expect(retry.getAttribute('aria-disabled')).toBe('false'),
    )
    expect(screen.getByRole('alert')).toBe(alert)
    expect(document.activeElement).toBe(retry)

    replies['/api/v1/checks/2'] = [{ body: detail }]
    await userEvent.click(retry)
    const payload = await screen.findByText(detail.requestJson)
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement?.contains(payload)).toBe(true)
  })

  it('says that an expired response body was removed', async () => {
    replies['/api/v1/checks/2'] = [
      { body: { ...detail, responseBody: null, responseBodyExpired: true } },
    ]
    await expand()

    expect(await screen.findByText('Response body expired')).toBeDefined()
    expect(screen.queryByText('No response body was recorded.')).toBeNull()
    expect(screen.getByText(/70,000 bytes/).textContent).toContain(
      'was truncated',
    )
  })

  const gone = {
    status: 404,
    body: { error: { code: 'not_found', message: 'Check not found' } },
  }

  it('explains a deleted check without offering a retry', async () => {
    replies['/api/v1/checks/2'] = [gone]
    await expand()

    expect(
      await screen.findByText(/no longer in the history.*after 90 days/),
    ).toBeDefined()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.queryByText('Loading details…')).toBeNull()
  })

  it('drops the retry when it finds the check deleted', async () => {
    replies['/api/v1/checks/2'] = [failure]
    await expand()
    const retry = await screen.findByRole('button', { name: 'Try again' })

    replies['/api/v1/checks/2'] = [gone]
    await userEvent.click(retry)

    expect(await screen.findByText(/no longer in the history/)).toBeDefined()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('names each payload region after its check', async () => {
    replies['/api/v1/checks/2'] = [{ body: detail }]
    await expand()

    expect(
      await screen.findByRole('region', { name: /^Request JSON, check 2 at/ }),
    ).toBeDefined()
    expect(
      screen.getByRole('region', { name: /^Response body, check 2 at/ }),
    ).toBeDefined()
  })
})
