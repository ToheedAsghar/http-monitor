import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import {
  applyMigrations,
  MIGRATIONS,
} from '../../src/worker/storage/migrations'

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
