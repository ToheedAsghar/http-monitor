import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useReducer, useRef, useState } from 'react'
import { fetchChecks } from './checks-api'
import {
  createLiveChecks,
  openLiveSocket,
  retryDelay,
  type Connection,
} from './live-checks'
import { checksReducer, initialChecks } from './merge-checks'

const HISTORY_KEY = ['checks', 'history']

export function useChecks() {
  const client = useQueryClient()
  const [state, dispatch] = useReducer(checksReducer, initialChecks)
  const [connection, setConnection] = useState<Connection>('connecting')
  // History waits for the socket, so that events are already being buffered.
  const [socketSettled, setSocketSettled] = useState(false)
  const live = useRef<ReturnType<typeof createLiveChecks>>(null)

  // Kept across retries, when the query itself forgets the failure.
  const [historyError, setHistoryError] = useState<string | null>(null)

  const history = useQuery({
    queryKey: HISTORY_KEY,
    async queryFn({ signal }) {
      try {
        return await fetchChecks({}, signal)
      } catch (error) {
        if (!signal.aborted) {
          setHistoryError((error as Error).message)
          live.current?.historyFailed()
        }
        throw error
      }
    },
    enabled: socketSettled,
    // Retried below, without end.
    retry: false,
    // The socket and its catch-up keep the list current.
    staleTime: Infinity,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  const { isError, errorUpdateCount, refetch } = history
  useEffect(() => {
    if (!isError) return
    const timer = setTimeout(
      () => void refetch(),
      retryDelay(errorUpdateCount - 1),
    )
    return () => clearTimeout(timer)
  }, [isError, errorUpdateCount, refetch])

  const older = useMutation({
    mutationFn: (before: string) => fetchChecks({ before }),
    onSuccess: (page) => dispatch({ type: 'older', page }),
  })

  useEffect(() => {
    const controller = createLiveChecks({
      openSocket: openLiveSocket,
      fetchPage: fetchChecks,
      onChecks: (items) => dispatch({ type: 'received', items }),
      onConnection: setConnection,
      onSocketSettled() {
        setSocketSettled(true)
        // A server that is reachable again may now serve a failed history.
        void client.refetchQueries({
          queryKey: HISTORY_KEY,
          predicate: (query) => query.state.status === 'error',
        })
      },
      isPageActive: () => document.visibilityState === 'visible',
    })
    live.current = controller
    controller.start()

    const wake = () => {
      if (document.visibilityState === 'visible') controller.wake()
    }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('online', wake)
    return () => {
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('online', wake)
      controller.stop()
    }
  }, [client])

  // Declared after the effect above, which creates the controller it needs.
  const { data } = history
  useEffect(() => {
    if (!data) return
    dispatch({ type: 'history', page: data })
    live.current?.historyLoaded(data)
  }, [data])

  return { ...state, connection, history, historyError, older }
}
