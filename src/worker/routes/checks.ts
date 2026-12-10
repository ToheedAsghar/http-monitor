import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import type { ApiError } from '../../shared/checks'
import { decodeCursor } from '../storage/cursor'
import { getMonitor } from '../storage/monitor-object'

export function apiError(
  code: ApiError['error']['code'],
  message: string,
): ApiError {
  return { error: { code, message } }
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100

const limit = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.number().max(MAX_LIMIT))

const cursor = z.string().transform((value, context) => {
  const id = decodeCursor(value)
  if (id !== null) return id
  context.addIssue({ code: 'custom', message: 'Unknown cursor' })
  return z.NEVER
})

// A time zone is required, so a bound never depends on the server's.
const time = z.iso.datetime({ offset: true }).transform((value) => {
  // Stored times are whole milliseconds. Rounding a finer bound up keeps both
  // `>= from` and `< to` exact, while `Date.parse` alone would round down.
  const finer = /\.\d{3}\d*[1-9]/.test(value)
  return Date.parse(value) + (finer ? 1 : 0)
})

const listQuery = z
  .object({
    limit: limit.optional(),
    before: cursor.optional(),
    after: cursor.optional(),
    from: time.optional(),
    to: time.optional(),
  })
  .refine(
    ({ before, after }) => before === undefined || after === undefined,
    'before and after cannot be used together',
  )

const EXPECTED: Record<string, string> = {
  limit: `limit must be a whole number from 1 to ${MAX_LIMIT}`,
  before: 'before must be a cursor returned by this API',
  after: 'after must be a cursor returned by this API',
  from: 'from must be an ISO 8601 date and time with a time zone',
  to: 'to must be an ISO 8601 date and time with a time zone',
}

const detailParam = z.object({
  id: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int()),
})

export const checks = new Hono<{ Bindings: Env }>()
  .get(
    '/',
    zValidator('query', listQuery, (result, c) => {
      if (result.success) return
      const [issue] = result.error.issues
      // An issue without a path comes from the rule across both cursors.
      const message = EXPECTED[String(issue.path[0])] ?? issue.message
      return c.json(apiError('invalid_request', message), 400)
    }),
    async (c) => {
      const { limit, before, after, from, to } = c.req.valid('query')
      const page = await getMonitor(c.env).listChecks({
        limit: limit ?? DEFAULT_LIMIT,
        beforeId: before,
        afterId: after,
        fromMs: from,
        toMs: to,
      })
      return c.json(page)
    },
  )
  .get(
    '/:id',
    zValidator('param', detailParam, (result, c) => {
      if (result.success) return
      const message = 'id must be a positive whole number'
      return c.json(apiError('invalid_request', message), 400)
    }),
    async (c) => {
      const check = await getMonitor(c.env).getCheck(c.req.valid('param').id)
      return check
        ? c.json(check)
        : c.json(apiError('not_found', 'Check not found'), 404)
    },
  )
