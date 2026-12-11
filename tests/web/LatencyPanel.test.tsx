import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LatencySeries } from '../../src/shared/latency'
import { LatencyPanel } from '../../src/web/LatencyPanel'
import { clockTime } from '../../src/web/latency-text'
import type { Connection } from '../../src/web/live-checks'
import { refreshLatency, type NewestCheck } from '../../src/web/use-latency'
import {
  fast,
  point,
  series,
  SNAPSHOT_AT,
  spike,
  steady,
  timeout,
} from './latency-fixtures'

type Reply = { status?: number; body: unknown }
// Used up in order. The last reply repeats. A promise holds its response
// back until it settles.
let replies: (Reply | Promise<Reply>)[]
let requests: number
let urls: string[]

beforeEach(() => {
  replies = []
  requests = 0
  urls = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  // Like a server that answers even after the browser gave up on it.
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.startsWith('/api/v1/latency')) {
      throw new Error(`Unexpected request: ${url}`)
    }
    urls.push(url)
    requests++
    const { status = 200, body } = await (replies.length > 1
      ? replies.shift()!
      : replies[0])
    return new Response(JSON.stringify(body), { status })
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

type Props = {
  newestCheck: NewestCheck | null
  connection: Connection
  demo?: boolean
}

function renderPanel(
  props: Props = { newestCheck: null, connection: 'connecting' },
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  // Not in StrictMode, which repeats the first request (App.test.tsx uses it).
  const panel = (next: Props) => (
    <QueryClientProvider client={client}>
      <LatencyPanel {...next} />
    </QueryClientProvider>
  )
  const { rerender } = render(panel(props))
  return {
    client,
    update: async (next: Props) => {
      await act(async () => rerender(panel(next)))
    },
  }
}

// The newest check in the history. By default it was saved at the
// snapshot, so the first view should hold it.
const newest = (id: string, checkedAt = SNAPSHOT_AT): NewestCheck => ({
  id,
  checkedAt,
})

const live = (id: string, checkedAt?: string): Props => ({
  newestCheck: newest(id, checkedAt),
  connection: 'live',
})

const away = (id: string): Props => ({
  newestCheck: newest(id),
  connection: 'reconnecting',
})

function deferred() {
  let resolve: (reply: Reply) => void = () => {}
  const promise = new Promise<Reply>((r) => (resolve = r))
  return { promise, resolve }
}

const announced = () =>
  document.querySelector('[aria-live="polite"]')?.textContent ?? ''

const failure = {
  status: 500,
  body: { error: { code: 'internal_error', message: 'Something went wrong' } },
}

// A slow spike, a timeout and a fast success among normal checks, then
// recovery.
function incident(): LatencySeries {
  const points = steady(25)
  points[14] = spike(10)
  points[16] = timeout(8)
  points[19] = fast(5)
  return series(points)
}

// The same view a check later: the spike and timeout are still there and
// a new HTTP 503 has arrived.
function later(): LatencySeries {
  const base = incident()
  const points = [
    ...base.points.slice(1),
    point(-1, {
      id: 'p-1',
      outcome: 'http_error',
      statusCode: 503,
      durationMs: 180,
      alert: { reasons: ['failure'] },
    }),
  ]
  return { ...base, snapshotAt: points.at(-1)!.checkedAt, points }
}

describe('LatencyPanel', () => {
  it('shows loading, then the chart and each alert with its reasons', async () => {
    replies = [{ body: incident() }]
    renderPanel()

    expect(screen.getByText('Loading the latency chart…')).toBeDefined()
    const list = await screen.findByRole('region', {
      name: 'Alerts in the last 24 hours (2)',
    })
    // One outer item per check.
    const [newest, oldest] = list.querySelectorAll(':scope > ul > li')

    expect(newest.textContent).toContain('Failed: Timeout after 5,000 ms')
    expect(oldest.textContent).toContain(
      'Slower than the rolling mean + 3 standard deviations (mean 110 ms, standard deviation 8 ms)',
    )
    expect(oldest.textContent).toContain(
      'Above the estimated prediction band (upper 144 ms)',
    )
    // A fast success is marked on the chart, not listed as an alert.
    expect(list.textContent).not.toContain('Fast')
    expect(await screen.findByText(/Chart data as a table/)).toBeDefined()
    expect(screen.queryByText('Loading the latency chart…')).toBeNull()
  })

  it('reaches the alerts and the data table by keyboard', async () => {
    replies = [{ body: incident() }]
    renderPanel()
    await screen.findByText(/Chart data as a table/)

    await userEvent.tab()
    expect(document.activeElement?.textContent).toMatch(
      /^Chart data as a table/,
    )
    await userEvent.keyboard('{Enter}')
    await userEvent.tab()
    expect(document.activeElement?.getAttribute('aria-label')).toBe(
      'Latency data',
    )
    expect(document.activeElement?.textContent).toContain('3,000 ms')
    await userEvent.tab()
    expect(document.activeElement?.getAttribute('aria-labelledby')).toBe(
      'latency-alerts-heading',
    )
  })

  it('says so when there are no checks yet', async () => {
    replies = [
      { body: series([], { nextForecast: null, partialHistory: true }) },
    ]
    renderPanel()

    expect(
      await screen.findByText(/No checks in the last 24 hours yet/),
    ).toBeDefined()
    expect(screen.queryByText(/Chart data as a table/)).toBeNull()
    expect(screen.queryByText(/Saved history does not reach/)).toBeNull()
  })

  it('explains warm-up and partial history', async () => {
    const warm = { sampleCount: 2, mean: null, standardDeviation: null }
    const points = [
      point(2, { baseline: warm, forecast: null }),
      timeout(1, { baseline: warm, forecast: null }),
      point(0, { baseline: warm, forecast: null }),
    ]
    replies = [
      { body: series(points, { nextForecast: null, partialHistory: true }) },
    ]
    renderPanel()

    const status = await screen.findByText(/^Warming up/)
    expect(status.getAttribute('role')).toBe('status')
    expect(screen.getByText(/Saved history does not reach/)).toBeDefined()
    // Failures alert during warm-up too.
    expect(
      screen.getByRole('region', { name: 'Alerts in the last 24 hours (1)' }),
    ).toBeDefined()
    expect(
      await screen.findByText(/Chart data as a table \(3 checks\)/),
    ).toBeDefined()
  })

  it('says there are no alerts', async () => {
    replies = [{ body: series(steady(3)) }]
    renderPanel()

    expect(
      await screen.findByText('No failed or unusually slow checks.'),
    ).toBeDefined()
    expect(screen.queryByText(/^Warming up/)).toBeNull()
  })

  it('offers a retry when the chart cannot load', async () => {
    replies = [failure]
    renderPanel()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(
      'Could not load the latency chart. Something went wrong',
    )
    replies = [{ body: incident() }]
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))

    await screen.findByText(/Chart data as a table/)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: 'Latency, last 24 hours' }),
    )
    expect(requests).toBe(2)
  })
})

describe('live refresh', () => {
  it('refreshes once for a new check and announces only its alert', async () => {
    replies = [{ body: incident() }]
    const { update } = renderPanel(live('p0'))
    await screen.findByRole('region', { name: /Alerts.*\(2\)/ })
    expect(requests).toBe(1)
    // The alerts already in the first view are not news.
    expect(announced()).toBe('')

    replies = [{ body: later() }]
    await update(live('b'))
    await screen.findByRole('region', { name: /Alerts.*\(3\)/ })

    expect(requests).toBe(2)
    expect(announced()).toBe(
      `New alert: ${clockTime(later().snapshotAt)}, Failed: HTTP error (HTTP 503) after 180 ms.`,
    )
  })

  it('ignores duplicate events and refreshes that bring no new alert', async () => {
    replies = [{ body: incident() }]
    const { client, update } = renderPanel(live('p0'))
    await screen.findByRole('region', { name: /Alerts.*\(2\)/ })
    replies = [{ body: later() }]
    await update(live('b'))
    await screen.findByRole('region', { name: /Alerts.*\(3\)/ })
    const message = announced()
    const region = document.querySelector('[aria-live="polite"]')!
    const changes: string[] = []
    new MutationObserver(() => changes.push(region.textContent!)).observe(
      region,
      { subtree: true, childList: true, characterData: true },
    )

    // The same event again leaves the newest check, so nothing is fetched.
    await update(live('b'))
    expect(requests).toBe(2)
    // A refresh with the same alerts, as a burst of events could cause.
    await act(() => client.refetchQueries({ queryKey: ['latency'] }))
    expect(requests).toBe(3)

    expect(changes).toEqual([])
    expect(announced()).toBe(message)
    const list = screen.getByRole('region', { name: /Alerts.*\(3\)/ })
    expect(list.querySelectorAll(':scope > ul > li')).toHaveLength(3)
  })

  it('waits for the catch-up after a disconnect, then refreshes once', async () => {
    replies = [{ body: incident() }]
    const { update } = renderPanel(live('p0'))
    await screen.findByRole('region', { name: /Alerts.*\(2\)/ })

    // Checks saved while disconnected arrive in catch-up pages.
    await update(away('p0'))
    await update(away('b'))
    await update(away('c'))
    expect(requests).toBe(1)

    replies = [{ body: later() }]
    await update(live('c'))
    await screen.findByRole('region', { name: /Alerts.*\(3\)/ })
    expect(requests).toBe(2)
    expect(announced()).toMatch(/^New alert: .*HTTP 503/)
  })

  it('refreshes after a reconnect that missed nothing', async () => {
    replies = [{ body: incident() }]
    const { update } = renderPanel(live('p0'))
    await screen.findByRole('region', { name: /Alerts.*\(2\)/ })

    await update(away('p0'))
    await update(live('p0'))

    await vi.waitFor(() => expect(requests).toBe(2))
  })

  it('does not refresh when the first connection goes live', async () => {
    replies = [{ body: incident() }]
    const { update } = renderPanel()
    await screen.findByRole('region', { name: /Alerts.*\(2\)/ })

    await update(live('p0'))
    expect(requests).toBe(1)
  })

  it('never lets an older response replace a newer one', async () => {
    const slow = deferred()
    replies = [{ body: incident() }, slow.promise, { body: later() }]
    const { update } = renderPanel(live('p0'))
    await screen.findByRole('region', { name: /Alerts.*\(2\)/ })

    // A save starts a refresh, and another save lands while it is out.
    await update(live('b'))
    expect(requests).toBe(2)
    await update(live('c'))
    await screen.findByRole('region', { name: /Alerts.*\(3\)/ })
    expect(requests).toBe(3)
    const asOf = `as of ${clockTime(later().snapshotAt)}.`
    expect(screen.getByText(new RegExp(asOf))).toBeDefined()

    // The first refresh answers last, with the older view.
    await act(async () => slow.resolve({ body: incident() }))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(screen.getByText(new RegExp(asOf))).toBeDefined()
    expect(screen.getByRole('region', { name: /Alerts.*\(3\)/ })).toBeDefined()
  })

  it('catches up a check saved after the first view was read', async () => {
    replies = [{ body: incident() }]
    const { update } = renderPanel()
    await screen.findByRole('region', { name: /Alerts.*\(2\)/ })

    // The history's first sync finds a check the chart's view lacks.
    replies = [{ body: later() }]
    await update(live('p-1', later().snapshotAt))
    await screen.findByRole('region', { name: /Alerts.*\(3\)/ })
    expect(requests).toBe(2)
  })

  it('compares once the first view settles if it is still loading', async () => {
    const slow = deferred()
    replies = [slow.promise, { body: later() }]
    renderPanel(live('p-1', later().snapshotAt))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(requests).toBe(1)

    await act(async () => slow.resolve({ body: incident() }))
    await screen.findByRole('region', { name: /Alerts.*\(3\)/ })
    expect(requests).toBe(2)
  })

  it('does not refresh for a newest check outside the view', async () => {
    replies = [{ body: incident() }]
    const { update } = renderPanel()
    await screen.findByRole('region', { name: /Alerts.*\(2\)/ })

    // Older than the 24-hour view, for example after a target change.
    await update(live('old', '2026-11-29T12:00:00.000Z'))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(requests).toBe(1)
  })

  it('keeps a newer view when a refresh returns an older snapshot', async () => {
    replies = [{ body: later() }]
    const { update } = renderPanel(live('p0'))
    await screen.findByRole('region', { name: /Alerts.*\(3\)/ })

    replies = [{ body: incident() }]
    await update(live('b'))
    await vi.waitFor(() => expect(requests).toBe(2))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))

    expect(screen.getByRole('region', { name: /Alerts.*\(3\)/ })).toBeDefined()
    expect(
      screen.getByText(new RegExp(`as of ${clockTime(later().snapshotAt)}`)),
    ).toBeDefined()
  })

  it('keeps the last good chart when a refresh fails, and retries', async () => {
    replies = [{ body: incident() }]
    const { update } = renderPanel(live('p0'))
    await screen.findByRole('region', { name: /Alerts.*\(2\)/ })

    replies = [failure]
    await update(live('b'))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(
      `Could not refresh the latency chart, so it shows checks up to ${clockTime(incident().snapshotAt)}. Something went wrong`,
    )
    expect(screen.getByText(/Chart data as a table/)).toBeDefined()
    expect(screen.getByRole('region', { name: /Alerts.*\(2\)/ })).toBeDefined()

    replies = [{ body: later() }]
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByRole('region', { name: /Alerts.*\(3\)/ })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('demo', () => {
  const demoSeries = () => ({
    ...incident(),
    demo: true,
    targetUrl: 'https://demo.invalid/latency-spike',
  })

  it('shows the labelled demo from its own query', async () => {
    replies = [{ body: demoSeries() }]
    const { client } = renderPanel({ ...live('p0'), demo: true })

    await screen.findByRole('region', { name: 'Demo alerts, synthetic (2)' })
    expect(urls).toEqual(['/api/v1/latency?demo=spike'])
    expect(client.getQueryData(['latency', 'demo', 'spike'])).toEqual(
      demoSeries(),
    )
    expect(client.getQueryData(['latency'])).toBeUndefined()
    expect(
      screen.getByRole('heading', { name: 'Latency, last 24 hours (demo)' }),
    ).toBeDefined()
    // On the banner and on the chart itself.
    expect(
      await screen.findAllByText(
        'Demo data — synthetic checks, not production.',
      ),
    ).toHaveLength(2)
    expect(
      screen
        .getByRole('link', { name: 'Return to live data' })
        .getAttribute('href'),
    ).toBe('/')
  })

  it('stays fixed and silent when live checks arrive', async () => {
    replies = [{ body: demoSeries() }]
    const { update } = renderPanel({ ...live('p0'), demo: true })
    await screen.findByRole('region', { name: /Demo alerts/ })

    await update({ ...live('p-1', later().snapshotAt), demo: true })
    await update({ ...away('p-1'), demo: true })
    await update({ ...live('p-2', later().snapshotAt), demo: true })
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))

    expect(requests).toBe(1)
    expect(announced()).toBe('')
  })

  it('is not refreshed by the live chart', async () => {
    replies = [{ body: demoSeries() }]
    const { client } = renderPanel({ ...live('p0'), demo: true })
    await screen.findByRole('region', { name: /Demo alerts/ })

    await act(() => refreshLatency(client))
    expect(requests).toBe(1)
  })

  it('leaves the live view unlabelled', async () => {
    replies = [{ body: incident() }]
    renderPanel(live('p0'))
    await screen.findByRole('region', { name: /^Alerts in the last 24 hours/ })

    expect(urls).toEqual(['/api/v1/latency'])
    expect(screen.queryByText(/Demo data/)).toBeNull()
    expect(
      screen.queryByRole('link', { name: 'Return to live data' }),
    ).toBeNull()
  })
})
