import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { LatencySeries } from '../shared/latency'
import { fetchLatency } from './checks-api'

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
