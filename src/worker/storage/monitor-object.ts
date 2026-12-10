import { DurableObject } from 'cloudflare:workers'

// Binding target for the SQLite-backed object. The schema is added with persistence.
export class MonitorObject extends DurableObject<Env> {}
