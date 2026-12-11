import { useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { fetchCheck } from './checks-api'
import { RetryNotice } from './RetryNotice'

type PayloadProps = {
  title: string
  // Tells the payloads of different rows apart.
  label: string
  text: string
}

// Payloads come from another server, so they are only ever rendered as text.
function Payload({ title, label, text }: PayloadProps) {
  return (
    <>
      <h3>{title}</h3>
      {/* Focusable, so a long payload can be scrolled by keyboard. */}
      <pre tabIndex={0} role="region" aria-label={`${title}, ${label}`}>
        {text}
      </pre>
    </>
  )
}

function useCheckDetail(id: string) {
  // Kept across refetches, when the query itself forgets the failure.
  const [message, setMessage] = useState<string | null>(null)
  const query = useQuery({
    queryKey: ['checks', 'detail', id],
    async queryFn({ signal }) {
      try {
        return await fetchCheck(id, signal)
      } catch (error) {
        if (!signal.aborted) setMessage((error as Error).message)
        throw error
      }
    },
    // A saved check never changes.
    staleTime: Infinity,
  })
  return { ...query, message: query.data ? null : message }
}

export function CheckDetailPanel({ id, label }: { id: string; label: string }) {
  const { data, message, isFetching, refetch } = useCheckDetail(id)
  const panel = useRef<HTMLDivElement>(null)

  const size =
    data?.responseSizeBytes == null
      ? 'Unknown'
      : `${data.responseSizeBytes.toLocaleString('en-US')} bytes`

  return (
    <div ref={panel} tabIndex={-1}>
      {!data && message === null && <p role="status">Loading details…</p>}
      {message !== null && (
        <RetryNotice
          message={`Could not load details. ${message}`}
          retrying={isFetching}
          onRetry={() => void refetch()}
          fallback={panel}
        />
      )}
      {data && (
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
          <Payload title="Request JSON" label={label} text={data.requestJson} />
          {data.responseBody === null ? (
            <p>No response body was recorded.</p>
          ) : (
            <Payload
              title="Response body"
              label={label}
              text={data.responseBody}
            />
          )}
        </>
      )}
    </div>
  )
}
