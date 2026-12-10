import { useQuery } from '@tanstack/react-query'
import { fetchCheck } from './checks-api'

// Payloads come from another server, so they are only ever rendered as text.
function Payload({ title, text }: { title: string; text: string }) {
  return (
    <>
      <h3>{title}</h3>
      {/* Focusable, so a long payload can be scrolled by keyboard. */}
      <pre tabIndex={0} role="region" aria-label={title}>
        {text}
      </pre>
    </>
  )
}

export function CheckDetailPanel({ id }: { id: string }) {
  const { data, error, refetch } = useQuery({
    queryKey: ['checks', 'detail', id],
    queryFn: ({ signal }) => fetchCheck(id, signal),
    // A saved check never changes.
    staleTime: Infinity,
  })

  if (error && !data) {
    return (
      <div role="alert">
        <p>Could not load details. {error.message}</p>
        <button type="button" onClick={() => void refetch()}>
          Try again
        </button>
      </div>
    )
  }
  if (!data) return <p role="status">Loading details…</p>

  const size =
    data.responseSizeBytes === null
      ? 'Unknown'
      : `${data.responseSizeBytes.toLocaleString('en-US')} bytes`

  return (
    <>
      <dl>
        <dt>Target</dt>
        <dd>{data.targetUrl}</dd>
        <dt>Content type</dt>
        <dd>{data.responseContentType ?? 'None'}</dd>
        <dt>Response size</dt>
        <dd>
          {size}
          {data.responseTruncated && ' (stored body is truncated)'}
        </dd>
      </dl>
      {data.errorMessage !== null && (
        <>
          <h3>Error</h3>
          <p>{data.errorMessage}</p>
        </>
      )}
      <Payload title="Request JSON" text={data.requestJson} />
      {data.responseBody === null ? (
        <p>No response body was recorded.</p>
      ) : (
        <Payload title="Response body" text={data.responseBody} />
      )}
    </>
  )
}
