import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import type { LatencySeries } from '../shared/latency'
import { fetchLatency } from './checks-api'
import type { Connection } from './live-checks'
import { alertReasons, clockTime } from './latency-text'

export const LATENCY_KEY = ['latency']

const time = (series: LatencySeries) => Date.parse(series.snapshotAt)

export function useLatency() {
  const client = useQueryClient()
  return useQuery({
    queryKey: LATENCY_KEY,
    async queryFn({ signal }) {
      const fresh = await fetchLatency(signal)
      // Overlapping requests are cancelled, but never go back in time.
      const shown = client.getQueryData<LatencySeries>(LATENCY_KEY)
      return shown && time(shown) > time(fresh) ? shown : fresh
    },
    // Saved checks, not the clock, make the chart change.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
}

export async function refreshLatency(client: QueryClient) {
  // A request still in flight may have started before the latest save.
  await client.cancelQueries({ queryKey: LATENCY_KEY })
  await client.invalidateQueries({ queryKey: LATENCY_KEY })
}

// Refreshes the chart when the live connection delivers a check it has not
// seen, and when it is live again after a reconnect and its catch-up.
// `newestCheckId` is the newest check in the merged history, so a repeated
// event or an older page leaves it unchanged.
export function useLatencyRefresh(
  newestCheckId: string | null,
  connection: Connection,
) {
  const client = useQueryClient()
  const seen = useRef<{
    connection: Connection
    // Undefined until the connection is first live.
    newest: string | null | undefined
  }>({ connection, newest: undefined })

  useEffect(() => {
    const previous = seen.current.connection
    seen.current.connection = connection
    // While catching up, rows arrive in pages. Refresh once it is done.
    if (connection !== 'live') return

    const first = seen.current.newest === undefined
    const reconnected = previous === 'reconnecting'
    const changed = !first && newestCheckId !== seen.current.newest
    seen.current.newest = newestCheckId
    // The chart's first request already covers the first connection.
    if (reconnected || changed) void refreshLatency(client)
  }, [client, connection, newestCheckId])
}

function announcement(points: LatencySeries['points']): string {
  const lead = points.length === 1 ? 'New alert' : `${points.length} new alerts`
  const details = points.map(
    (point) =>
      `${clockTime(point.checkedAt)}, ${alertReasons(point).join('; ')}`,
  )
  return `${lead}: ${details.join('. ')}.`
}

// The text for a polite live region: the alerts of checks not seen in an
// earlier snapshot. Alerts in the first snapshot are history, not news. A
// refresh that brings no new alert leaves the text, so nothing is repeated.
export function useAlertAnnouncement(series: LatencySeries | undefined) {
  const [state, setState] = useState<{
    series?: LatencySeries
    seen: ReadonlySet<string> | null
    message: string
  }>({ seen: null, message: '' })

  // Adjusted while rendering: https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes
  if (series && series !== state.series) {
    const alerts = series.points.filter((point) => point.alert)
    const fresh = state.seen
      ? alerts.filter((point) => !state.seen!.has(point.id))
      : []
    setState({
      series,
      seen: new Set([...(state.seen ?? []), ...alerts.map((p) => p.id)]),
      message: fresh.length > 0 ? announcement(fresh) : state.message,
    })
  }
  return state.message
}
