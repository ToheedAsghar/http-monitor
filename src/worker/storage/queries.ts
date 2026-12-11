import type { CheckDetail, CheckList, CheckSummary } from '../../shared/checks'
import type { CheckResult } from '../monitor/check'
import { publicUrl } from '../public-url'
import { encodeCursor } from './cursor'

export type SavedCheck = CheckResult & { id: number }

export function insertCheck(sql: SqlStorage, result: CheckResult): SavedCheck {
  const { id } = sql
    .exec<{ id: number }>(
      `INSERT INTO checks (
          target_url, checked_at_ms, duration_ms, status_code, outcome,
          request_json, response_body, response_content_type,
          response_size_bytes, response_truncated, error_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING id`,
      result.targetUrl,
      result.checkedAtMs,
      result.durationMs,
      result.statusCode,
      result.outcome,
      result.requestJson,
      result.responseBody,
      result.responseContentType,
      result.responseSizeBytes,
      result.responseTruncated ? 1 : 0,
      result.errorMessage,
    )
    .one()
  return { id, ...result }
}

// The same summary that the list returns for this row.
export function summarize(check: SavedCheck): CheckSummary {
  return toSummary({
    id: check.id,
    target_url: check.targetUrl,
    checked_at_ms: check.checkedAtMs,
    status_code: check.statusCode,
    duration_ms: check.durationMs,
    outcome: check.outcome,
  })
}

export type ListChecksParams = {
  limit: number
  // At most one of these is set. They hold saved IDs, exclusive.
  beforeId?: number
  afterId?: number
}

type SummaryRow = {
  id: number
  target_url: string
  checked_at_ms: number
  status_code: number | null
  duration_ms: number
  outcome: CheckSummary['outcome']
}

const SUMMARY_COLUMNS =
  'id, target_url, checked_at_ms, status_code, duration_ms, outcome'

function toSummary(row: SummaryRow): CheckSummary {
  return {
    id: String(row.id),
    cursor: encodeCursor(row.id),
    // Redacted on the way out, which also covers rows saved before the
    // configuration refused such URLs.
    targetUrl: publicUrl(row.target_url) ?? '',
    checkedAt: new Date(row.checked_at_ms).toISOString(),
    statusCode: row.status_code,
    durationMs: row.duration_ms,
    outcome: row.outcome,
  }
}

export function listChecks(
  sql: SqlStorage,
  { limit, beforeId, afterId }: ListChecksParams,
): CheckList {
  // Only these fixed fragments enter the SQL text. Values are bound. Both walk
  // the primary key, so a page reads no more
  // rows than its limit and the one that shows whether more exist.
  const [where, values] =
    afterId !== undefined
      ? ['WHERE id > ?', [afterId]]
      : beforeId !== undefined
        ? ['WHERE id < ?', [beforeId]]
        : ['', []]
  const direction = afterId === undefined ? 'DESC' : 'ASC'

  // One extra row shows whether another page exists.
  const rows = sql
    .exec<SummaryRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM checks ${where}
       ORDER BY id ${direction} LIMIT ?`,
      ...values,
      limit + 1,
    )
    .toArray()
  const items = rows.slice(0, limit).map(toSummary)

  return {
    items,
    nextCursor: rows.length > limit ? items[items.length - 1].cursor : null,
  }
}

type DetailRow = SummaryRow & {
  request_json: string
  response_body: string | null
  response_content_type: string | null
  response_size_bytes: number | null
  response_truncated: number
  response_body_expired: number
  error_message: string | null
}

export function getCheck(sql: SqlStorage, id: number): CheckDetail | null {
  const [row] = sql
    .exec<DetailRow>(
      `SELECT ${SUMMARY_COLUMNS}, request_json, response_body,
          response_content_type, response_size_bytes, response_truncated,
          response_body_expired, error_message
       FROM checks WHERE id = ?`,
      id,
    )
    .toArray()
  if (!row) return null

  return {
    ...toSummary(row),
    requestJson: row.request_json,
    responseBody: row.response_body,
    responseContentType: row.response_content_type,
    responseSizeBytes: row.response_size_bytes,
    responseTruncated: row.response_truncated === 1,
    responseBodyExpired: row.response_body_expired === 1,
    errorMessage: row.error_message,
  }
}

// What the latency analysis needs from a saved check. No payloads.
export type LatencyRow = {
  id: number
  checkedAtMs: number
  durationMs: number
  statusCode: number | null
  outcome: CheckSummary['outcome']
}

export type ListLatencyRowsParams = {
  // Compared with the saved target exactly.
  targetUrl: string
  // Both inclusive.
  fromMs: number
  toMs: number
  limit: number
}

// The time index bounds the scan to the range, and it also yields rows in
// time, then ID order, so no sort is needed. Newest first, so that the limit
// drops the oldest rows.
export const LATENCY_ROWS_SQL = `
  SELECT id, checked_at_ms, duration_ms, status_code, outcome FROM checks
  WHERE checked_at_ms BETWEEN ? AND ? AND target_url = ?
  ORDER BY checked_at_ms DESC, id DESC LIMIT ?`

// The newest check of the target before the range, looking back over at most
// `limit` saved checks of any target so that the read stays bounded after the
// target changes. The time index serves the inner scan. MAX picks the newest,
// because the order of the subquery is not kept by the outer query. Null when
// none of those checks is of the target.
export const PREVIOUS_LATENCY_ROW_SQL = `
  SELECT MAX(checked_at_ms) AS checked_at_ms FROM (
    SELECT checked_at_ms, target_url FROM checks WHERE checked_at_ms < ?
    ORDER BY checked_at_ms DESC LIMIT ?
  ) WHERE target_url = ?`

export type LatencyRows = {
  // Oldest first.
  rows: LatencyRow[]
  // True when more rows matched than the limit. Only the newest `limit` of
  // them are returned.
  capped: boolean
  // The time of the target's newest check before `fromMs`, or null when none
  // is found within `limit` checks before it. Shows whether the target's
  // history reaches back past the range.
  previousMs: number | null
}

export function listLatencyRows(
  sql: SqlStorage,
  { targetUrl, fromMs, toMs, limit }: ListLatencyRowsParams,
): LatencyRows {
  // One extra row shows whether the limit dropped any.
  const rows = sql
    .exec<Omit<SummaryRow, 'target_url'>>(
      LATENCY_ROWS_SQL,
      fromMs,
      toMs,
      targetUrl,
      limit + 1,
    )
    .toArray()
  const [previous] = sql
    .exec<{
      checked_at_ms: number | null
    }>(PREVIOUS_LATENCY_ROW_SQL, fromMs, limit, targetUrl)
    .toArray()
  return {
    rows: rows
      .slice(0, limit)
      .reverse()
      .map((row) => ({
        id: row.id,
        checkedAtMs: row.checked_at_ms,
        durationMs: row.duration_ms,
        statusCode: row.status_code,
        outcome: row.outcome,
      })),
    capped: rows.length > limit,
    previousMs: previous?.checked_at_ms ?? null,
  }
}
