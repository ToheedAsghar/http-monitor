import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import type { CheckOutcome, CheckResult } from '../../src/worker/monitor/check'
import {
  applyMigrations,
  MIGRATIONS,
} from '../../src/worker/storage/migrations'
import { insertCheck } from '../../src/worker/storage/queries'

// Each name is its own object with its own database.
const objectNamed = (name: string) => env.MONITOR.getByName(name)

function appliedVersions(sql: SqlStorage) {
  return sql
    .exec('SELECT version FROM _sql_schema_migrations ORDER BY version')
    .toArray()
    .map((row) => row.version)
}

function schemaNames(sql: SqlStorage) {
  return sql
    .exec('SELECT name FROM sqlite_master')
    .toArray()
    .map((row) => row.name)
}

describe('migrations', () => {
  it('creates the schema and records version 1 on construction', async () => {
    await runInDurableObject(objectNamed('fresh'), (_, { storage }) => {
      expect(appliedVersions(storage.sql)).toEqual([1])
      expect(schemaNames(storage.sql)).toEqual(
        expect.arrayContaining(['checks', 'checks_checked_at_idx']),
      )
    })
  })

  it('does nothing when run again', async () => {
    await runInDurableObject(objectNamed('rerun'), (_, { storage }) => {
      applyMigrations(storage)
      applyMigrations(storage)

      expect(appliedVersions(storage.sql)).toEqual([1])
    })
  })

  it('rolls back a failed migration together with its version record', async () => {
    await runInDurableObject(objectNamed('atomic'), (_, { storage }) => {
      const broken = {
        version: 2,
        sql: 'CREATE TABLE half_done (id INTEGER); CREATE TABLE checks (id INTEGER);',
      }

      expect(() => applyMigrations(storage, [...MIGRATIONS, broken])).toThrow()
      expect(appliedVersions(storage.sql)).toEqual([1])
      expect(schemaNames(storage.sql)).not.toContain('half_done')
    })
  })
})

const base: CheckResult = {
  targetUrl: 'https://target.test/anything',
  checkedAtMs: Date.UTC(2026, 0, 2),
  durationMs: 43,
  statusCode: 200,
  outcome: 'success',
  requestJson: '{"id":"1"}',
  responseBody: 'hello',
  responseContentType: 'text/plain',
  responseSizeBytes: 5,
  responseTruncated: false,
  errorMessage: null,
}

const noResponse = {
  statusCode: null,
  responseBody: null,
  responseContentType: null,
  responseSizeBytes: null,
  errorMessage: 'No response',
}

const validByOutcome: Record<CheckOutcome, Partial<CheckResult>> = {
  success: {},
  http_error: { outcome: 'http_error', statusCode: 503 },
  timeout: { outcome: 'timeout', ...noResponse },
  network_error: { outcome: 'network_error', ...noResponse },
  response_read_error: {
    outcome: 'response_read_error',
    responseBody: null,
    responseSizeBytes: null,
    errorMessage: 'Failed to read the response body',
  },
}

function rows(sql: SqlStorage) {
  return sql.exec('SELECT * FROM checks ORDER BY id').toArray()
}

describe('saveCheck', () => {
  it.each(Object.entries(validByOutcome))(
    'saves a valid %s row',
    async (outcome, fields) => {
      const monitor = objectNamed(`valid-${outcome}`)
      const result = { ...base, ...fields }

      const saved = await monitor.saveCheck(result)

      expect(saved).toEqual({ id: 1, ...result })
      await runInDurableObject(monitor, (_, { storage }) => {
        expect(rows(storage.sql)).toEqual([
          {
            id: 1,
            target_url: result.targetUrl,
            checked_at_ms: result.checkedAtMs,
            duration_ms: result.durationMs,
            status_code: result.statusCode,
            outcome: result.outcome,
            request_json: result.requestJson,
            response_body: result.responseBody,
            response_content_type: result.responseContentType,
            response_size_bytes: result.responseSizeBytes,
            response_truncated: 0,
            error_message: result.errorMessage,
          },
        ])
      })
    },
  )

  it('assigns increasing IDs in save order', async () => {
    const monitor = objectNamed('ordering')

    const first = await monitor.saveCheck(base)
    const second = await monitor.saveCheck({ ...base, responseTruncated: true })

    expect([first.id, second.id]).toEqual([1, 2])
    await runInDurableObject(monitor, (_, { storage }) => {
      expect(rows(storage.sql).map((row) => row.response_truncated)).toEqual([
        0, 1,
      ])
    })
  })

  it('stores text that looks like SQL as data', async () => {
    const monitor = objectNamed('bound')
    const responseBody = "'); DROP TABLE checks; --"

    await monitor.saveCheck({ ...base, responseBody })

    await runInDurableObject(monitor, (_, { storage }) => {
      expect(rows(storage.sql)[0]?.response_body).toBe(responseBody)
    })
  })
})

describe('checks constraints', () => {
  it.each<[string, CheckOutcome, Record<string, unknown>]>([
    ['success without a status', 'success', { statusCode: null }],
    ['success outside 2xx', 'success', { statusCode: 302 }],
    ['http_error without a status', 'http_error', { statusCode: null }],
    ['http_error with a 2xx status', 'http_error', { statusCode: 204 }],
    ['timeout with a status', 'timeout', { statusCode: 200 }],
    ['timeout without a message', 'timeout', { errorMessage: null }],
    ['network_error with a status', 'network_error', { statusCode: 502 }],
    [
      'network_error without a message',
      'network_error',
      { errorMessage: null },
    ],
    [
      'response_read_error without a status',
      'response_read_error',
      { statusCode: null },
    ],
    [
      'response_read_error without a message',
      'response_read_error',
      { errorMessage: null },
    ],
    ['an unknown outcome', 'success', { outcome: 'skipped' }],
    ['a negative duration', 'success', { durationMs: -1 }],
    ['a status below 100', 'http_error', { statusCode: 99 }],
    ['a status above 599', 'http_error', { statusCode: 600 }],
    ['request text that is not JSON', 'success', { requestJson: 'nope' }],
    ['a negative size', 'success', { responseSizeBytes: -1 }],
    ['a missing target', 'success', { targetUrl: null }],
    ['a non-integer time', 'success', { checkedAtMs: 'yesterday' }],
  ])('rejects %s', async (name, outcome, invalid) => {
    await runInDurableObject(objectNamed(name), (_, { storage }) => {
      const result = { ...base, ...validByOutcome[outcome], ...invalid }

      expect(() => insertCheck(storage.sql, result as CheckResult)).toThrow(
        /SQLITE_(CONSTRAINT|MISMATCH)/,
      )
      expect(rows(storage.sql)).toEqual([])
    })
  })

  it('rejects a truncation flag other than 0 or 1', async () => {
    await runInDurableObject(objectNamed('flag'), (_, { storage }) => {
      insertCheck(storage.sql, base)

      expect(() =>
        storage.sql.exec('UPDATE checks SET response_truncated = 2'),
      ).toThrow(/SQLITE_CONSTRAINT/)
    })
  })
})
