import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { series, spike, steady, timeout } from './latency-fixtures'

// The Recharts picture is a lazy chunk. These tests replace it with one that
// never arrives or fails, and load the chart afresh for each.
const PLOT = '../../src/web/LatencyPlot'

function incident() {
  const points = steady(25)
  points[14] = spike(10)
  points[16] = timeout(8)
  return series(points)
}

async function renderChart() {
  const { LatencyChart } = await import('../../src/web/LatencyChart')
  render(<LatencyChart series={incident()} />)
}

beforeEach(() => vi.resetModules())

afterEach(() => {
  cleanup()
  vi.doUnmock(PLOT)
  vi.restoreAllMocks()
})

describe('LatencyChart without its picture', () => {
  it('gives every value as text while the picture is loading', async () => {
    vi.doMock(PLOT, () => new Promise(() => {}))
    await renderChart()

    expect(screen.getByText('Loading the chart…')).toBeDefined()
    expect(
      screen.getByText(/Chart data as a table \(25 checks\)/),
    ).toBeDefined()
    expect(screen.getByText(/1 successful check above the scale/)).toBeDefined()
    expect(screen.getByText('1 failed check in this view.')).toBeDefined()
  })

  it('says the picture failed and keeps the text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.doMock(PLOT, () => {
      throw new Error('Failed to fetch dynamically imported module')
    })
    await renderChart()

    expect(
      await screen.findByText(/The chart picture could not load/),
    ).toBeDefined()
    expect(screen.queryByText('Loading the chart…')).toBeNull()
    expect(
      screen.getByText(/Chart data as a table \(25 checks\)/),
    ).toBeDefined()
  })
})
