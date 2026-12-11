import { useRef } from 'react'
import { ChecksTable } from './ChecksTable'
import { LatencyPanel } from './LatencyPanel'
import type { Connection } from './live-checks'
import { RetryNotice } from './RetryNotice'
import { useChecks } from './use-checks'

const CONNECTION_MESSAGES: Record<Connection, string> = {
  connecting: 'Connecting to live updates…',
  live: 'Live updates connected.',
  reconnecting:
    'Reconnecting to live updates… Checks saved in the meantime will be added once the connection returns.',
}

// `?demo=spike` shows the synthetic latency demo. Any other value is ignored,
// so the API is never asked for a demo it would refuse.
const isDemo = () =>
  new URLSearchParams(location.search).get('demo') === 'spike'

export function App() {
  const {
    checks,
    loaded,
    olderCursor,
    connection,
    history,
    historyError,
    older,
  } = useChecks()
  const heading = useRef<HTMLHeadingElement>(null)

  const failed = !loaded && historyError !== null
  let historyStatus = ''
  if (!loaded && !failed) historyStatus = 'Loading check history…'
  else if (loaded && checks.length === 0) {
    historyStatus =
      'No checks saved yet. The first one appears here after the next scheduled run.'
  }
  // The button stays after the last page, so that focus is not lost.
  const noOlder = olderCursor === null
  let olderLabel = noOlder ? 'No older checks' : 'Load older'
  if (older.isPending) olderLabel = 'Loading older…'

  return (
    <main>
      <header>
        <h1>HTTP Monitor</h1>
        <p>A scheduled check of one endpoint, every five minutes.</p>
      </header>
      <LatencyPanel
        newestCheck={checks[0] ?? null}
        connection={connection}
        demo={isDemo()}
      />
      <section aria-labelledby="history-heading">
        <h2 id="history-heading" ref={heading} tabIndex={-1}>
          Check history
        </h2>
        <p role="status" className={`connection ${connection}`}>
          {CONNECTION_MESSAGES[connection]}
        </p>

        {failed && (
          <RetryNotice
            message={`Could not load check history. ${historyError}`}
            retrying={history.isFetching}
            onRetry={() => void history.refetch()}
            fallback={heading}
          />
        )}
        {/* Always mounted, so that changes to its text are announced. */}
        <p role="status" className={historyStatus ? 'notice' : undefined}>
          {historyStatus}
        </p>
        {checks.length > 0 && <ChecksTable checks={checks} />}

        {older.isError && (
          <p role="alert">Could not load older checks. {older.error.message}</p>
        )}
        {(!noOlder || older.isSuccess) && (
          <button
            type="button"
            className="older"
            // Not `disabled`, which would drop keyboard focus.
            aria-disabled={noOlder || older.isPending}
            onClick={() => {
              if (!noOlder && !older.isPending) older.mutate(olderCursor)
            }}
          >
            {olderLabel}
          </button>
        )}
      </section>
    </main>
  )
}
