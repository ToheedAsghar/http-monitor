import { lazy, Suspense, useRef } from 'react'
import type { LatencySeries } from '../shared/latency'
import { LatencyAlerts } from './LatencyAlerts'
import { clockTime } from './latency-text'
import { RetryNotice } from './RetryNotice'
import type { Connection } from './live-checks'
import {
  useAlertAnnouncement,
  useLatency,
  useLatencyRefresh,
  type NewestCheck,
} from './use-latency'

// Recharts is most of the bundle, so the history does not wait for it.
const LatencyChart = lazy(() =>
  import('./LatencyChart').then((module) => ({ default: module.LatencyChart })),
)

// No point has a baseline or forecast yet, and neither has the next check.
const warmingUp = (series: LatencySeries) =>
  series.nextForecast === null &&
  series.points.every((p) => p.baseline.mean === null && p.forecast === null)

function statusText(series: LatencySeries | undefined, loading: boolean) {
  if (!series) return loading ? 'Loading the latency chart…' : ''
  if (series.points.length === 0) {
    return 'No checks in the last 24 hours yet. The chart starts with the next scheduled run.'
  }
  if (warmingUp(series)) {
    return 'Warming up: the rolling mean, forecast and band appear once the monitor has an hour of history with at least six successful checks.'
  }
  return ''
}

type Props = {
  // The newest check in the history, and the live connection's state, which
  // tell the chart when to refresh.
  newestCheck: NewestCheck | null
  connection: Connection
}

export function LatencyPanel({ newestCheck, connection }: Props) {
  const latency = useLatency()
  useLatencyRefresh(newestCheck, connection, latency)
  const heading = useRef<HTMLHeadingElement>(null)
  const { data, error, isError, isFetching, isPending, refetch } = latency
  const status = statusText(data, isPending)
  const announcement = useAlertAnnouncement(data)

  return (
    <section aria-labelledby="latency-heading">
      <h2 id="latency-heading" ref={heading} tabIndex={-1}>
        Latency, last 24 hours
      </h2>
      {data && (
        <p className="muted">
          {data.targetUrl}, as of {clockTime(data.snapshotAt)}.
        </p>
      )}

      {isError && (
        <RetryNotice
          message={
            data
              ? `Could not refresh the latency chart, so it shows checks up to ${clockTime(data.snapshotAt)}. ${error.message}`
              : `Could not load the latency chart. ${error.message}`
          }
          retrying={isFetching}
          onRetry={() => void refetch()}
          fallback={heading}
        />
      )}
      {/* Always mounted, so that changes to their text are announced. */}
      <p role="status" className={status ? 'notice' : undefined}>
        {status}
      </p>
      <p aria-live="polite" className="visually-hidden">
        {announcement}
      </p>
      {data?.partialHistory && data.points.length > 0 && (
        <p className="muted">
          Saved history does not reach far enough before this view, so checks
          near its start warm up later or rest on fewer forecast errors.
        </p>
      )}

      {data && data.points.length > 0 && (
        <>
          <Suspense fallback={<p className="muted">Loading the chart…</p>}>
            <LatencyChart series={data} />
          </Suspense>
          <LatencyAlerts points={data.points} />
        </>
      )}
    </section>
  )
}
