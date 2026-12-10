import { DurableObject } from 'cloudflare:workers'
import { applyMigrations } from './migrations'

export class MonitorObject extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // No request reaches the object until the schema is current.
    ctx.blockConcurrencyWhile(async () => applyMigrations(ctx.storage))
  }
}
