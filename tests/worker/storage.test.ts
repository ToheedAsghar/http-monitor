import {
  createScheduledController,
  reset,
  runInDurableObject,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../../src/worker/index'
import type { CheckOutcome, CheckResult } from '../../src/worker/monitor/check'
import {
  applyMigrations,
  MIGRATIONS,
} from '../../src/worker/storage/migrations'
import { getMonitor } from '../../src/worker/storage/monitor-object'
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
  it('creates the schema and records both versions on construction', async () => {
    await runInDurableObject(objectNamed('fresh'), (_, { storage }) => {
      expect(appliedVersions(storage.sql)).toEqual([1, 2])
      expect(schemaNames(storage.sql)).toEqual(
        expect.arrayContaining(['checks', 'checks_checked_at_idx']),
      )
      expect(
        storage.sql
          .exec("SELECT name FROM pragma_index_info('checks_checked_at_idx')")
          .toArray(),
      ).toEqual([{ name: 'checked_at_ms' }])
    })
  })

  it('does nothing when run again', async () => {
    await runInDurableObject(objectNamed('rerun'), (_, { storage }) => {
      applyMigrations(storage)
      applyMigrations(storage)

      expect(appliedVersions(storage.sql)).toEqual([1, 2])
    })
  })

  it('rolls back a failed migration together with its version record', async () => {
    await runInDurableObject(objectNamed('atomic'), (_, { storage }) => {
      const broken = {
        version: 3,
        sql: 'CREATE TABLE half_done (id INTEGER); CREATE TABLE checks (id INTEGER);',
      }

      expect(() => applyMigrations(storage, [...MIGRATIONS, broken])).toThrow()
      expect(appliedVersions(storage.sql)).toEqual([1, 2])
      expect(schemaNames(storage.sql)).not.toContain('half_done')
    })
  })

  it('upgrades a table holding 90 days of checks', async () => {
    await runInDurableObject(objectNamed('large-upgrade'), (_, { storage }) => {
      storage.sql.exec('DROP TABLE checks; DROP TABLE _sql_schema_migrations')
      applyMigrations(storage, MIGRATIONS.slice(0, 1))
      storage.sql.exec(
        `WITH RECURSIVE n(i) AS (
           SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25920
         )
         INSERT INTO checks (
           target_url, checked_at_ms, duration_ms, status_code, outcome,
           request_json, response_body
         )
         SELECT 'https://target.test/', i, 1, 200, 'success', '{}',
           printf('%.*c', 1000, 'a')
         FROM n`,
      )

      applyMigrations(storage)

      expect(appliedVersions(storage.sql)).toEqual([1, 2])
    })
  })

  it('keeps rows saved before the retention migration, unexpired', async () => {
    await runInDurableObject(objectNamed('upgrade'), (_, { storage }) => {
      storage.sql.exec('DROP TABLE checks; DROP TABLE _sql_schema_migrations')
      applyMigrations(storage, MIGRATIONS.slice(0, 1))
      // The statement the previous release inserts with.
      insertCheck(storage.sql, base)
      const before = rows(storage.sql)

      applyMigrations(storage)

      expect(rows(storage.sql)).toEqual([
        { ...before[0], response_body_expired: 0 },
      ])
      // A reverted release names its columns, so it can still insert.
      insertCheck(storage.sql, base)
      expect(rows(storage.sql)[1]?.response_body_expired).toBe(0)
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
            response_body_expired: 0,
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

  it('does not reuse the ID of a deleted row', async () => {
    const monitor = objectNamed('no-reuse')
    const first = await monitor.saveCheck(base)
    await runInDurableObject(monitor, (_, { storage }) => {
      storage.sql.exec('DELETE FROM checks WHERE id = ?', first.id)
    })

    const second = await monitor.saveCheck(base)

    expect(second.id).toBeGreaterThan(first.id)
  })

  it('stores a body at the largest allowed cap', async () => {
    const monitor = objectNamed('largest')
    const responseBody = 'a'.repeat(1_048_576)

    const { id } = await monitor.saveCheck({ ...base, responseBody })

    await runInDurableObject(monitor, (_, { storage }) => {
      expect(
        storage.sql
          .exec(
            'SELECT length(response_body) AS n FROM checks WHERE id = ?',
            id,
          )
          .one().n,
      ).toBe(responseBody.length)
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

  it('rejects an expiry flag other than 0 or 1', async () => {
    await runInDurableObject(objectNamed('expiry-flag'), (_, { storage }) => {
      insertCheck(storage.sql, base)

      expect(() =>
        storage.sql.exec('UPDATE checks SET response_body_expired = 2'),
      ).toThrow(/SQLITE_CONSTRAINT/)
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

describe('scheduled handler', () => {
  const targetUrl = 'https://target.test/anything'
  const testEnv = { ...env, TARGET_URL: targetUrl } as unknown as Env
  const fetch = vi.fn<typeof globalThis.fetch>()

  const log = vi.fn()
  const error = vi.fn()

  beforeEach(() => {
    // Every outbound request goes to the stub, never the network.
    vi.stubGlobal('fetch', fetch)
    vi.spyOn(console, 'log').mockImplementation(log)
    vi.spyOn(console, 'error').mockImplementation(error)
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    fetch.mockReset()
    log.mockReset()
    error.mockReset()
    await reset()
  })

  const invoke = (bindings: Env = testEnv) =>
    worker.scheduled(createScheduledController(), bindings)

  const savedRows = () =>
    runInDurableObject(getMonitor(env), (_, { storage }) => rows(storage.sql))

  const logged = () => JSON.stringify([log.mock.calls, error.mock.calls])

  it('saves the result and logs its ID without payloads', async () => {
    fetch.mockResolvedValue(new Response('private body', { status: 503 }))

    await invoke()

    expect(fetch).toHaveBeenCalledOnce()
    expect(await savedRows()).toEqual([
      expect.objectContaining({
        id: 1,
        target_url: targetUrl,
        outcome: 'http_error',
        status_code: 503,
        response_body: 'private body',
      }),
    ])
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'check.saved',
        checkId: 1,
        targetUrl,
        outcome: 'http_error',
        statusCode: 503,
      }),
    )
    expect(logged()).not.toMatch(/private body|hunter2|http-monitor/)
  })

  it('saves a check that never got a response and logs the error name', async () => {
    fetch.mockRejectedValue(new TypeError('connect failed for token=hunter2'))

    await invoke()

    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'network_error',
        fetchErrorName: 'TypeError',
      }),
    )
    expect(logged()).not.toContain('hunter2')

    expect(await savedRows()).toEqual([
      expect.objectContaining({ outcome: 'network_error', status_code: null }),
    ])
  })

  it.each([
    ['TIMEOUT_MS', { TIMEOUT_MS: 'soon' }, targetUrl],
    [
      'TARGET_URL with credentials',
      { TARGET_URL: 'https://admin:hunter2@target.test/anything' },
      targetUrl,
    ],
    [
      'TARGET_URL with a query string',
      { TARGET_URL: 'https://target.test/anything?token=hunter2' },
      targetUrl,
    ],
    [
      'TARGET_URL with a fragment',
      { TARGET_URL: 'https://target.test/anything#hunter2' },
      targetUrl,
    ],
    ['an unparseable TARGET_URL', { TARGET_URL: 'hunter2' }, null],
  ])('fails and logs on invalid %s', async (_, invalid, url) => {
    await expect(
      invoke({ ...testEnv, ...invalid } as unknown as Env),
    ).rejects.toThrow(/TIMEOUT_MS|TARGET_URL/)

    expect(fetch).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'check.failed',
        errorCategory: 'config',
        targetUrl: url,
      }),
    )
    expect(logged()).not.toContain('hunter2')
  })

  it('fails and logs when the result cannot be saved', async () => {
    fetch.mockRejectedValue(new TypeError('connect failed'))
    const failing = {
      ...testEnv,
      MONITOR: {
        getByName: () => ({
          saveCheck: async () => {
            throw new RangeError('disk full for token=hunter2')
          },
        }),
      },
    } as unknown as Env

    await expect(invoke(failing)).rejects.toThrow('disk full')

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'check.failed',
        errorCategory: 'storage',
        targetUrl,
        outcome: 'network_error',
        errorName: 'RangeError',
        fetchErrorName: 'TypeError',
      }),
    )
    expect(log).not.toHaveBeenCalled()
    expect(logged()).not.toMatch(/private body|hunter2/)
  })
})
