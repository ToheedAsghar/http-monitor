import { ChecksTable } from './ChecksTable'
import type { Connection } from './live-checks'
import { useChecks } from './use-checks'

const CONNECTION_MESSAGES: Record<Connection, string> = {
  connecting: 'Connecting to live updates…',
  live: 'Live updates connected.',
  reconnecting:
    'Reconnecting to live updates… Checks saved in the meantime will be added once the connection returns.',
}

export function App() {
  const { checks, loaded, olderCursor, connection, history, older } =
    useChecks()

  return (
    <main>
      <header>
        <h1>HTTP Monitor</h1>
        <p>A scheduled check of one endpoint, every five minutes.</p>
      </header>
      <section aria-labelledby="history-heading">
        <h2 id="history-heading">Check history</h2>
        <p role="status" className={`connection ${connection}`}>
          {CONNECTION_MESSAGES[connection]}
        </p>

        {!loaded && history.isError && (
          <div role="alert" className="notice">
            <p>Could not load check history. {history.error.message}</p>
            <button type="button" onClick={() => void history.refetch()}>
              Try again
            </button>
          </div>
        )}
        {!loaded && !history.isError && (
          <p role="status" className="notice">
            Loading check history…
          </p>
        )}
        {loaded && checks.length === 0 && (
          <p className="notice">
            No checks saved yet. The first one appears here after the next
            scheduled run.
          </p>
        )}
        {checks.length > 0 && <ChecksTable checks={checks} />}

        {older.isError && (
          <p role="alert">Could not load older checks. {older.error.message}</p>
        )}
        {olderCursor !== null && (
          <button
            type="button"
            className="older"
            // Not `disabled`, which would drop keyboard focus.
            aria-disabled={older.isPending}
            onClick={() => {
              if (!older.isPending) older.mutate(olderCursor)
            }}
          >
            {older.isPending ? 'Loading older…' : 'Load older'}
          </button>
        )}
      </section>
    </main>
  )
}
