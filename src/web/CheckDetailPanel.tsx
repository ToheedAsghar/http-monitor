import { useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { fetchCheck, NotFoundError } from './checks-api'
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
        // A deleted check is an answer, not a failure to retry.
        if (error instanceof NotFoundError) return null
        if (!signal.aborted) setMessage((error as Error).message)
        throw error
      }
    },
    // A saved check changes only when retention removes its body or the whole
    // record, days after it was saved. A copy loaded before that is kept while
    // the panel is open, and briefly after, rather than fetched again.
    staleTime: Infinity,
  })
  return { ...query, message: query.data === undefined ? message : null }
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
      {/* One element for both, so that the change is announced. */}
      {(data === null || (data === undefined && message === null)) && (
        <p role="status">
          {data === null
            ? 'This check is no longer in the history. Records are deleted after 90 days.'
            : 'Loading details…'}
        </p>
      )}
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
              {data.responseTruncated &&
                (data.responseBodyExpired
                  ? ' (stored body was truncated)'
                  : ' (stored body is truncated)')}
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
            <p>
              {data.responseBodyExpired
                ? 'Response body expired'
                : 'No response body was recorded.'}
            </p>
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
