import {
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseQueryResult,
} from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import type { CheckSummary } from '../shared/checks'
import type { LatencySeries } from '../shared/latency'
import { fetchLatency } from './checks-api'
import type { Connection } from './live-checks'
import { alertReasons, clockTime } from './latency-text'

export const LATENCY_KEY = ['latency']
// Its own cache entry. Refreshes use `exact`, so they never reach it.
export const DEMO_LATENCY_KEY = ['latency', 'demo', 'spike']

const time = (series: LatencySeries) => Date.parse(series.snapshotAt)

export function useLatency(demo = false) {
  const client = useQueryClient()
  const queryKey = demo ? DEMO_LATENCY_KEY : LATENCY_KEY
  return useQuery({
    queryKey,
    async queryFn({ signal }) {
      const fresh = await fetchLatency(signal, demo ? 'spike' : undefined)
      // Overlapping requests are cancelled, but never go back in time.
      const shown = client.getQueryData<LatencySeries>(queryKey)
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
  await client.cancelQueries({ queryKey: LATENCY_KEY, exact: true })
  await client.invalidateQueries({ queryKey: LATENCY_KEY, exact: true })
}

export type NewestCheck = Pick<CheckSummary, 'id' | 'checkedAt'>

// True when the newest saved check is missing from a snapshot that should
// hold it: it was saved inside the view but after the snapshot was read.
function behind(series: LatencySeries, newest: NewestCheck | null) {
  if (!newest || series.points.some((point) => point.id === newest.id)) {
    return false
  }
  return Date.parse(newest.checkedAt) >= Date.parse(series.viewStart)
}

// Refreshes the chart when the live connection delivers a check it has not
// seen, and when it is live again after a reconnect and its catch-up.
// `newestCheck` is the newest check in the merged history, so a repeated
// event or an older page leaves it unchanged.
export function useLatencyRefresh(
  newestCheck: NewestCheck | null,
  connection: Connection,
  latency: Pick<UseQueryResult<LatencySeries>, 'data' | 'isError'>,
  // False for the demo, which never changes.
  enabled = true,
) {
  const client = useQueryClient()
  const seen = useRef<{
    connection: Connection
    // Undefined until the connection is first live and the chart compared.
    newest: string | null | undefined
  }>({ connection, newest: undefined })
  const newestId = newestCheck?.id ?? null
  const { data, isError } = latency

  useEffect(() => {
    if (!enabled) return
    const previous = seen.current.connection
    seen.current.connection = connection
    // While catching up, rows arrive in pages. Refresh once it is done.
    if (connection !== 'live') return
    const reconnected = previous === 'reconnecting'

    if (seen.current.newest === undefined && !reconnected) {
      // The chart's first request may have been read before a check that
      // the history's first sync found. Compare once it has settled.
      if (!data && !isError) return
      seen.current.newest = newestId
      if (data && behind(data, newestCheck)) void refreshLatency(client)
      return
    }

    const changed = newestId !== seen.current.newest
    seen.current.newest = newestId
    if (reconnected || changed) void refreshLatency(client)
  }, [client, connection, newestId, newestCheck, data, isError, enabled])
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
