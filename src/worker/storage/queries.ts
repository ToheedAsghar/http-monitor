import type { CheckResult } from '../monitor/check'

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
