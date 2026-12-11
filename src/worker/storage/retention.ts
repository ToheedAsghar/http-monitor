// How long data is kept. A row exactly this old is still kept.
const DAY_MS = 86_400_000
const BODY_RETENTION_MS = 7 * DAY_MS
const RECORD_RETENTION_MS = 90 * DAY_MS

// The most rows one invocation deletes, and the most it visits to clear bodies.
// A day of checks at the five-minute cadence is 288 rows, so one pass usually
// does.
export const RETENTION_BATCH_SIZE = 500

// The UTC day whose cleanup left nothing behind.
const COMPLETED_DAY_KEY = 'retention.completedDay'
// The last row whose body has been dealt with, in the order of the time index.
// New checks are saved far ahead of it, so nothing appears behind it.
const BODY_POSITION_KEY = 'retention.bodyPosition'

type Position = { checkedAtMs: number; id: number }

export type RetentionResult = { deleted: number; cleared: number }

// Rows are written one at a time. A statement that changes many large rows
// makes SQLite open a temporary file, which `workerd` refuses with
// `SQLITE_CANTOPEN`.
function deleteExpiredRecords(sql: SqlStorage, cutoffMs: number): number {
  const rows = sql
    .exec<{ id: number }>(
      `SELECT id FROM checks WHERE checked_at_ms < ?
       ORDER BY checked_at_ms LIMIT ?`,
      cutoffMs,
      RETENTION_BATCH_SIZE,
    )
    .toArray()
  for (const { id } of rows) sql.exec('DELETE FROM checks WHERE id = ?', id)
  return rows.length
}

// Starting from the stored position keeps already expired rows from being read
// again. An index of the remaining bodies would do that too, but building one
// over existing rows needs a temporary file as well.
function clearExpiredBodies(
  { sql, kv }: DurableObjectStorage,
  cutoffMs: number,
): { visited: number; cleared: number } {
  const from = kv.get<Position>(BODY_POSITION_KEY) ?? {
    checkedAtMs: Number.MIN_SAFE_INTEGER,
    id: 0,
  }
  const rows = sql
    .exec<{ id: number; checked_at_ms: number }>(
      `SELECT id, checked_at_ms FROM checks
       WHERE (checked_at_ms, id) > (?, ?) AND checked_at_ms < ?
       ORDER BY checked_at_ms, id LIMIT ?`,
      from.checkedAtMs,
      from.id,
      cutoffMs,
      RETENTION_BATCH_SIZE,
    )
    .toArray()

  let cleared = 0
  for (const { id } of rows) {
    cleared += sql
      .exec(
        `UPDATE checks SET response_body = NULL, response_body_expired = 1
         WHERE id = ? AND response_body IS NOT NULL
         RETURNING id`,
        id,
      )
      .toArray().length
  }

  const last = rows.at(-1)
  if (last) {
    kv.put(BODY_POSITION_KEY, { checkedAtMs: last.checked_at_ms, id: last.id })
  }
  return { visited: rows.length, cleared }
}

// Cleans up once per UTC day. A full batch may have left a backlog, so the day
// stays open and the next invocation continues. Returns null once it is done.
export function applyRetention(
  storage: DurableObjectStorage,
  nowMs: number,
): RetentionResult | null {
  const day = Math.floor(nowMs / DAY_MS)
  if (storage.kv.get<number>(COMPLETED_DAY_KEY) === day) return null

  const deleted = deleteExpiredRecords(storage.sql, nowMs - RECORD_RETENTION_MS)
  const { visited, cleared } = clearExpiredBodies(
    storage,
    nowMs - BODY_RETENTION_MS,
  )

  if (deleted < RETENTION_BATCH_SIZE && visited < RETENTION_BATCH_SIZE) {
    storage.kv.put(COMPLETED_DAY_KEY, day)
  }
  return { deleted, cleared }
}
