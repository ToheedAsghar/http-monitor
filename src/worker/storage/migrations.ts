export type Migration = { version: number; sql: string }

// Applied in order. Add a new version instead of editing a released one.
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE checks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          target_url TEXT NOT NULL,
          checked_at_ms INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
          status_code INTEGER CHECK (status_code BETWEEN 100 AND 599),
          outcome TEXT NOT NULL,
          request_json TEXT NOT NULL CHECK (json_valid(request_json)),
          response_body TEXT,
          response_content_type TEXT,
          response_size_bytes INTEGER CHECK (response_size_bytes >= 0),
          response_truncated INTEGER NOT NULL DEFAULT 0
              CHECK (response_truncated IN (0, 1)),
          error_message TEXT,
          CHECK (
              (outcome = 'success' AND status_code IS NOT NULL
                  AND status_code BETWEEN 200 AND 299)
              OR (outcome = 'http_error' AND status_code IS NOT NULL
                  AND status_code NOT BETWEEN 200 AND 299)
              OR (outcome IN ('timeout', 'network_error') AND status_code IS NULL
                  AND error_message IS NOT NULL)
              OR (outcome = 'response_read_error' AND status_code IS NOT NULL
                  AND error_message IS NOT NULL)
          )
      ) STRICT;
      CREATE INDEX checks_checked_at_idx ON checks (checked_at_ms);
    `,
  },
  {
    // Only adds a column, so that a reverted release can still read and insert.
    // Do not build an index over existing rows here: once the table is a few
    // megabytes `workerd` fails it with `SQLITE_CANTOPEN`.
    version: 2,
    sql: `
      ALTER TABLE checks ADD COLUMN response_body_expired INTEGER NOT NULL
          DEFAULT 0 CHECK (response_body_expired IN (0, 1));
    `,
  },
]

// Each migration commits with its version record, so a rerun is safe.
export function applyMigrations(
  storage: DurableObjectStorage,
  migrations: readonly Migration[] = MIGRATIONS,
): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS _sql_schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at_ms INTEGER NOT NULL
    ) STRICT
  `)
  for (const { version, sql } of migrations) {
    storage.transactionSync(() => {
      const applied = storage.sql
        .exec('SELECT 1 FROM _sql_schema_migrations WHERE version = ?', version)
        .toArray()
      if (applied.length > 0) return

      storage.sql.exec(sql)
      storage.sql.exec(
        'INSERT INTO _sql_schema_migrations (version, applied_at_ms) VALUES (?, ?)',
        version,
        Date.now(),
      )
    })
  }
}
