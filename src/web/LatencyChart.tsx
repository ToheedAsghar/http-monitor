import { Component, lazy, Suspense, useMemo, type ReactNode } from 'react'
import type { LatencySeries } from '../shared/latency'
import { buildChartModel, CAP_MIN_SUCCESSES } from './latency-chart-data'
import { LatencyTable } from './LatencyTable'
import { DEMO_LABEL, formatMs } from './latency-text'

// Recharts is most of the bundle, so the picture loads on its own. The
// legend, notes and table below need none of it and render at once.
const LatencyPlot = lazy(() =>
  import('./LatencyPlot').then((module) => ({ default: module.LatencyPlot })),
)

// If the picture's code cannot load, say so and keep the text equivalent.
export class PlotBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    return this.state.failed ? (
      <p className="notice">
        The chart picture could not load. The notes and the table below have
        every value.
      </p>
    ) : (
      this.props.children
    )
  }
}

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? '' : 's'}`

const LEGEND = [
  ['actual', 'Measured latency'],
  ['mean', 'Rolling mean (1 hour)'],
  ['forecast', 'Forecast'],
  ['band', 'Estimated prediction band'],
  ['next', 'Next check forecast'],
  ['slow', 'Slow alert'],
  ['fast', 'Fast (below band)'],
  ['overflow', 'Above chart scale'],
  ['failure', 'Failed check'],
] as const

function Legend() {
  return (
    <ul className="chart-legend">
      {LEGEND.map(([key, label]) => (
        <li key={key}>
          <span aria-hidden="true" className={`swatch swatch-${key}`} />
          {label}
        </li>
      ))}
    </ul>
  )
}

export function LatencyChart({ series }: { series: LatencySeries }) {
  const demo = series.demo
  const model = useMemo(() => buildChartModel(series), [series])
  const successes = series.points.filter((p) => p.outcome === 'success').length
  const scale =
    successes >= CAP_MIN_SUCCESSES
      ? `The latency scale ends at ${formatMs(model.cap)}, 1.25 × the 95th percentile of successful checks (at least 250 ms).`
      : `The latency scale shows the full range, up to ${formatMs(model.cap)}, until ${CAP_MIN_SUCCESSES} successful checks are visible.`
  return (
    <figure className="latency-chart">
      {demo && <p className="demo-label">{DEMO_LABEL}</p>}
      <Legend />
      {/* A picture of the data table below, which carries every value. */}
      <PlotBoundary>
        <Suspense
          fallback={<p className="plot-placeholder">Loading the chart…</p>}
        >
          <LatencyPlot model={model} />
        </Suspense>
      </PlotBoundary>
      <figcaption>
        <p>
          Latency of each check in the last 24 hours, with the rolling mean of
          the hour before it, the forecast made before it, and an estimated
          prediction band of forecast ± 2 × the recent forecast error. The band
          estimates where the next single check may fall; it is not a guaranteed
          range. The latency line breaks at failed checks; every line breaks at
          missing runs. Failed checks are in the strip below the chart.
        </p>
        <ul className="chart-notes">
          <li>{scale}</li>
          {model.overflowCount > 0 && (
            <li>
              {plural(model.overflowCount, 'successful check')} above the scale{' '}
              {model.overflowCount === 1 ? 'is' : 'are'} drawn at the top edge
              with a triangle. The table and tooltip give exact values.
            </li>
          )}
          {model.bandBeyondCount > 0 && (
            <li>
              The estimated prediction band extends above the scale at{' '}
              {plural(model.bandBeyondCount, 'point')}.
            </li>
          )}
          {model.linesBeyondCount > 0 && (
            <li>
              The rolling mean or forecast is above the scale at{' '}
              {plural(model.linesBeyondCount, 'point')}.
            </li>
          )}
          {model.failures.length > 0 && (
            <li>
              {plural(model.failures.length, 'failed check')} in this view.
            </li>
          )}
        </ul>
      </figcaption>
      <LatencyTable series={series} cap={model.cap} />
    </figure>
  )
}
