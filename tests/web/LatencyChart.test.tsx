import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildChartModel } from '../../src/web/latency-chart-data'
import { LatencyChart, PlotBoundary } from '../../src/web/LatencyChart'
import { LatencyPlot } from '../../src/web/LatencyPlot'
import { fast, point, series, spike, steady, timeout } from './latency-fixtures'

// jsdom has no layout, so Recharts draws little. These tests read the text
// that carries every value; latency-chart-data.test.ts covers the geometry.
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// 25 normal checks with a three-second spike, a five-second timeout and a
// fast success, then recovery.
function incident() {
  const points = steady(25)
  points[14] = spike(10)
  points[16] = timeout(8)
  points[19] = fast(5)
  return series(points)
}

async function openTable() {
  await userEvent.click(screen.getByText(/Chart data as a table/))
  return screen.getByRole('region', { name: 'Latency data' })
}

const rowWith = (table: HTMLElement, text: string) =>
  within(table)
    .getAllByRole('row')
    .find((row) => row.textContent?.includes(text))!

describe('LatencyChart', () => {
  it('gives the exact latency of a spike above the scale', async () => {
    render(<LatencyChart series={incident()} />)

    expect(screen.getByText(/scale ends at 250 ms/)).toBeDefined()
    expect(
      screen.getByText(
        /1 successful check above the scale is drawn at the top/,
      ),
    ).toBeDefined()

    const row = rowWith(await openTable(), '3,000 ms')
    expect(row.textContent).toContain('Success · 200')
    expect(row.textContent).toContain('Above the chart scale of 250 ms')
    expect(row.textContent).toContain(
      'Slower than the rolling mean + 3 standard deviations',
    )
    expect(row.textContent).toContain('Above the estimated prediction band')
  })

  it('lists a timeout with its elapsed time and outcome', async () => {
    render(<LatencyChart series={incident()} />)

    expect(screen.getByText('1 failed check in this view.')).toBeDefined()
    const row = rowWith(await openTable(), 'Timeout')
    expect(row.textContent).toContain('5,000 ms')
    expect(row.textContent).toContain('Failed: Timeout after 5,000 ms')
    // A failure is never above the latency scale: it is not on it.
    expect(row.textContent).not.toContain('Above the chart scale')
  })

  it('gives the HTTP status of a failed response', async () => {
    const points = [
      point(2),
      point(1),
      point(0, {
        id: 'bad',
        durationMs: 180,
        outcome: 'http_error',
        statusCode: 503,
        alert: { reasons: ['failure'] },
      }),
    ]
    render(<LatencyChart series={series(points)} />)

    const row = rowWith(await openTable(), 'HTTP error')
    expect(row.textContent).toContain('HTTP error · 503')
    expect(row.textContent).toContain(
      'Failed: HTTP error (HTTP 503) after 180 ms',
    )
  })

  it('marks a fast success without calling it an alert', async () => {
    render(<LatencyChart series={incident()} />)

    const row = rowWith(await openTable(), '40 ms')
    expect(row.textContent).toContain(
      'Fast: below the estimated prediction band',
    )
    expect(row.textContent).not.toMatch(/Slower|Failed/)
  })

  it('shows the full range with fewer than 20 successes', async () => {
    const points = [...steady(10).slice(0, 9), spike(0)]
    render(<LatencyChart series={series(points)} />)

    expect(
      screen.getByText(/full range, up to 3,000 ms, until 20 successful/),
    ).toBeDefined()
    expect(screen.queryByText(/drawn at the top edge/)).toBeNull()
    const row = rowWith(await openTable(), '3,000 ms')
    expect(row.textContent).not.toContain('Above the chart scale')
  })

  it('names a missing interval instead of bridging it', async () => {
    const points = [point(5), point(4), point(1), point(0)]
    render(<LatencyChart series={series(points)} />)

    const table = await openTable()
    expect(within(table).getByText(/^No checks between/)).toBeDefined()
    expect(
      screen.getByText(
        /latency line breaks at failed checks; every line breaks at missing runs/,
      ),
    ).toBeDefined()
  })

  it('lists the next forecast with its band first', async () => {
    render(<LatencyChart series={series(steady(3))} />)

    const [, first] = within(await openTable()).getAllByRole('row')
    expect(first.textContent).toContain('Next check')
    expect(first.textContent).toContain('111 ms')
    expect(first.textContent).toContain('79 ms – 143 ms')
  })

  it('says when the band goes above the scale', () => {
    const points = steady(25).map((p) => ({
      ...p,
      forecast: { value: 112, lower: 0, upper: 400 },
    }))
    render(<LatencyChart series={series(points)} />)

    expect(
      screen.getByText(
        /estimated prediction band extends above the scale at 25 points/,
      ),
    ).toBeDefined()
  })

  it('draws each marker and breaks the line at the failure', () => {
    // The picture itself, without the lazy boundary around it.
    const { container } = render(
      <LatencyPlot model={buildChartModel(incident())} />,
    )
    const count = (selector: string) =>
      container.querySelectorAll(selector).length

    // The spike is above the scale, so it gets the overflow marker.
    expect(count('.marker-overflow.alert')).toBe(1)
    expect(count('.marker-slow')).toBe(0)
    expect(count('.marker-fast')).toBe(1)
    expect(count('.marker-next')).toBe(1)
    expect(count('.marker-failure')).toBe(1)
    const line = container.querySelector('.series-actual path')!
    // One segment before the timeout and one after it.
    expect(line.getAttribute('d')?.match(/M/g)).toHaveLength(2)
  })

  it('draws a slow alert within the scale as its own marker', () => {
    const points = steady(25)
    points[14] = spike(10, { durationMs: 220 })
    const { container } = render(
      <LatencyPlot model={buildChartModel(series(points))} />,
    )

    expect(container.querySelectorAll('.marker-slow')).toHaveLength(1)
    expect(container.querySelectorAll('.marker-overflow')).toHaveLength(0)
  })

  it('shows the exact spike details while hovering its overflow marker', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <LatencyPlot model={buildChartModel(incident())} />,
    )
    const marker = container.querySelector('.marker-overflow')!

    await user.hover(marker)
    expect(
      screen.getByText('Latency 3,000 ms (above the chart scale)'),
    ).toBeDefined()
    await user.unhover(marker)
    expect(
      screen.queryByText('Latency 3,000 ms (above the chart scale)'),
    ).toBeNull()

    await user.hover(marker)
    await user.keyboard('{Escape}')
    expect(
      screen.queryByText('Latency 3,000 ms (above the chart scale)'),
    ).toBeNull()
  })

  it('draws isolated measurements beside failures and missing runs', () => {
    const points = [
      point(9),
      point(8),
      timeout(7),
      point(6),
      point(3),
      timeout(2),
      fast(1),
      timeout(0),
    ]
    const { container } = render(
      <LatencyPlot model={buildChartModel(series(points))} />,
    )

    expect(container.querySelectorAll('.marker-actual')).toHaveLength(2)
    expect(container.querySelectorAll('.marker-fast')).toHaveLength(1)
    expect(container.querySelectorAll('.marker-failure')).toHaveLength(3)
  })

  it('keeps the text when the picture cannot load', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    function Broken(): never {
      throw new Error('Failed to fetch dynamically imported module')
    }
    render(
      <PlotBoundary>
        <Broken />
      </PlotBoundary>,
    )

    expect(
      screen.getByText(
        /The chart picture could not load\. The notes and the table/,
      ),
    ).toBeDefined()
  })

  it('labels the band as an estimated prediction band', () => {
    render(<LatencyChart series={incident()} />)
    const labels = screen.getAllByText('Estimated prediction band')
    // The legend and the table heading.
    expect(labels.map((label) => label.tagName)).toEqual(['LI', 'TH'])
  })
})
