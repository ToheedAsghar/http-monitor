import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckDetail } from '../../src/shared/checks'
import { App } from '../../src/web/App'
import { check, page } from './fixtures'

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
const requested: string[] = []

const socket = () => FakeWebSocket.all.at(-1)!

beforeEach(() => {
  replies = {}
  requested.length = 0
  FakeWebSocket.all = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.stubGlobal('fetch', async (url: string) => {
    requested.push(url)
    const queue = replies[url]
    if (!queue) throw new Error(`Unexpected request: ${url}`)
    const { status = 200, body } = queue.length > 1 ? queue.shift()! : queue[0]
    return new Response(JSON.stringify(body), { status })
  })
})

afterEach(() => {
  cleanup()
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
  errorMessage: null,
}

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

  it('offers a retry when history cannot be loaded', async () => {
    replies['/api/v1/checks'] = [failure, { body: page([1]) }]
    replies['/api/v1/checks?after=c1'] = [{ body: page([]) }]
    renderApp()
    await openSocket()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Something went wrong')
    await userEvent.click(
      within(alert).getByRole('button', { name: 'Try again' }),
    )

    await screen.findByRole('table')
    expect(screen.queryByRole('alert')).toBeNull()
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

  it('loads older checks on request', async () => {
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
    expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull()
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

  it('offers a retry when details cannot be loaded', async () => {
    replies['/api/v1/checks/2'] = [failure]
    await expand()

    await screen.findByText(/Could not load details/)
    replies['/api/v1/checks/2'] = [{ body: detail }]
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText(detail.requestJson)).toBeDefined()
  })
})
