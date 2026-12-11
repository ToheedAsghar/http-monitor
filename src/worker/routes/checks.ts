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

// Date filters are deferred. They are refused, because ignoring one would
// answer with rows the client asked to leave out.
const unsupported = z.never().optional()

const listQuery = z
  .object({
    limit: limit.optional(),
    before: cursor.optional(),
    after: cursor.optional(),
    from: unsupported,
    to: unsupported,
  })
  .refine(
    ({ before, after }) => before === undefined || after === undefined,
    'before and after cannot be used together',
  )

const EXPECTED: Record<string, string> = {
  limit: `limit must be a whole number from 1 to ${MAX_LIMIT}`,
  before: 'before must be a cursor returned by this API',
  after: 'after must be a cursor returned by this API',
  from: 'from is not supported. Page through history with before or after',
  to: 'to is not supported. Page through history with before or after',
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
      const { limit, before, after } = c.req.valid('query')
      const page = await getMonitor(c.env).listChecks({
        limit: limit ?? DEFAULT_LIMIT,
        beforeId: before,
        afterId: after,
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
