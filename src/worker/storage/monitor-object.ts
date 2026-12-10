import { DurableObject } from 'cloudflare:workers'
import type { CheckResult } from '../monitor/check'
import { applyMigrations } from './migrations'
import {
  getCheck,
  insertCheck,
  listChecks,
  type ListChecksParams,
  type SavedCheck,
} from './queries'

export class MonitorObject extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // No request reaches the object until the schema is current.
    ctx.blockConcurrencyWhile(async () => applyMigrations(ctx.storage))
  }

  // The insert commits on its own, so anything after it may announce the row.
  saveCheck(result: CheckResult): SavedCheck {
    return insertCheck(this.ctx.storage.sql, result)
  }

  listChecks(params: ListChecksParams) {
    return listChecks(this.ctx.storage.sql, params)
  }

  getCheck(id: number) {
    return getCheck(this.ctx.storage.sql, id)
  }
}

// One object holds the whole history.
export function getMonitor(env: Env) {
  return env.MONITOR.getByName('monitor')
}
