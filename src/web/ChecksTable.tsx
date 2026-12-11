import { memo, useState } from 'react'
import type { CheckOutcome, CheckSummary } from '../shared/checks'
import { CheckDetailPanel } from './CheckDetailPanel'

export const OUTCOMES: Record<CheckOutcome, string> = {
  success: 'Success',
  http_error: 'HTTP error',
  timeout: 'Timeout',
  network_error: 'Network error',
  response_read_error: 'Response read error',
}

const formatTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'medium',
})

const CheckRow = memo(function CheckRow({ check }: { check: CheckSummary }) {
  const [expanded, setExpanded] = useState(false)
  const panelId = `check-${check.id}-detail`
  const time = formatTime.format(new Date(check.checkedAt))
  const ok = check.outcome === 'success'
  // Two checks can share a time, so names carry the ID too.
  const label = `check ${check.id} at ${time}`

  return (
    <>
      <tr>
        <td>
          <time dateTime={check.checkedAt}>{time}</time>
        </td>
        <td className={ok ? 'ok' : 'failed'}>
          <span aria-hidden="true">{ok ? '✓ ' : '✕ '}</span>
          {OUTCOMES[check.outcome]}
          {check.statusCode !== null && ` · ${check.statusCode}`}
        </td>
        <td className="number">{check.durationMs.toLocaleString()} ms</td>
        <td>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? panelId : undefined}
            onClick={() => setExpanded(!expanded)}
          >
            Details<span className="visually-hidden"> for {label}</span>
          </button>
        </td>
      </tr>
      {expanded && (
        <tr id={panelId}>
          <td colSpan={4} className="detail">
            <CheckDetailPanel id={check.id} label={label} />
          </td>
        </tr>
      )}
    </>
  )
})

export function ChecksTable({ checks }: { checks: CheckSummary[] }) {
  return (
    <table>
      <caption className="visually-hidden">Saved checks, newest first</caption>
      <thead>
        <tr>
          <th scope="col">Time</th>
          <th scope="col">Status</th>
          <th scope="col" className="number">
            Duration
          </th>
          <th scope="col">
            <span className="visually-hidden">Details</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {checks.map((check) => (
          <CheckRow key={check.id} check={check} />
        ))}
      </tbody>
    </table>
  )
}
