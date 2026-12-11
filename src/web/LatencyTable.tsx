import type { LatencyPoint, LatencySeries } from '../shared/latency'
import { GAP_MS } from './latency-chart-data'
import {
  bandText,
  dateTime,
  formatMs,
  outcomeText,
  pointFlags,
} from './latency-text'

type Entry =
  | { kind: 'point'; point: LatencyPoint }
  | { kind: 'gap'; from: string; to: string }

// Newest first, like the history table, with each missing interval named.
function entries(points: LatencyPoint[]): Entry[] {
  const list: Entry[] = []
  points.forEach((point, i) => {
    const previous = points[i - 1]
    if (
      previous &&
      Date.parse(point.checkedAt) - Date.parse(previous.checkedAt) > GAP_MS
    ) {
      list.push({ kind: 'gap', from: previous.checkedAt, to: point.checkedAt })
    }
    list.push({ kind: 'point', point })
  })
  return list.reverse()
}

function PointRow({ point, cap }: { point: LatencyPoint; cap: number }) {
  const ok = point.outcome === 'success'
  const { mean } = point.baseline
  const forecast = point.forecast
  return (
    <tr>
      <td>
        <time dateTime={point.checkedAt}>{dateTime(point.checkedAt)}</time>
      </td>
      <td className={ok ? 'ok' : 'failed'}>{outcomeText(point)}</td>
      <td className="number">{formatMs(point.durationMs)}</td>
      <td className="number">{mean === null ? '—' : formatMs(mean)}</td>
      <td className="number">{forecast ? formatMs(forecast.value) : '—'}</td>
      <td className="number">
        {bandText(forecast?.lower ?? null, forecast?.upper ?? null)}
      </td>
      <td>{pointFlags(point, cap).join('. ') || '—'}</td>
    </tr>
  )
}

export function LatencyTable({
  series,
  cap,
}: {
  series: LatencySeries
  cap: number
}) {
  const next = series.nextForecast
  return (
    <details className="latency-table">
      <summary>
        Chart data as a table ({series.points.length}{' '}
        {series.points.length === 1 ? 'check' : 'checks'})
      </summary>
      {/* Focusable, so that the keyboard can scroll it sideways. */}
      <div
        className="table-scroll"
        role="region"
        aria-label="Latency data"
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Outcome</th>
              <th scope="col" className="number">
                Latency
              </th>
              <th scope="col" className="number">
                Rolling mean
              </th>
              <th scope="col" className="number">
                Forecast
              </th>
              <th scope="col" className="number">
                Estimated prediction band
              </th>
              <th scope="col">Notes</th>
            </tr>
          </thead>
          <tbody>
            {next && (
              <tr>
                <td>
                  <time dateTime={next.at}>{dateTime(next.at)}</time>
                </td>
                <td>Next check</td>
                <td className="number">—</td>
                <td className="number">—</td>
                <td className="number">{formatMs(next.value)}</td>
                <td className="number">{bandText(next.lower, next.upper)}</td>
                <td>Forecast for the next scheduled check</td>
              </tr>
            )}
            {entries(series.points).map((entry) =>
              entry.kind === 'point' ? (
                <PointRow key={entry.point.id} point={entry.point} cap={cap} />
              ) : (
                <tr key={`gap-${entry.from}`}>
                  <td colSpan={7}>
                    No checks between {dateTime(entry.from)} and{' '}
                    {dateTime(entry.to)}
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
    </details>
  )
}
