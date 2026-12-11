import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LatencySeries } from '../../src/shared/latency'
import { LatencyPanel } from '../../src/web/LatencyPanel'
import { fast, point, series, spike, steady, timeout } from './latency-fixtures'

type Reply = { status?: number; body: unknown }
// Used up in order. The last reply repeats.
let replies: Reply[]
let requests: number

beforeEach(() => {
  replies = []
  requests = 0
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('fetch', async (url: string) => {
    if (url !== '/api/v1/latency') throw new Error(`Unexpected request: ${url}`)
    requests++
    const { status = 200, body } =
      replies.length > 1 ? replies.shift()! : replies[0]
    return new Response(JSON.stringify(body), { status })
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <LatencyPanel />
    </QueryClientProvider>,
  )
  return client
}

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
      'Slower than the rolling mean + 3 SD (mean 110 ms, SD 8 ms)',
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
