import type { CheckList, CheckSummary } from '../../src/shared/checks'

export function check(
  id: number,
  overrides: Partial<CheckSummary> = {},
): CheckSummary {
  return {
    id: String(id),
    cursor: `c${id}`,
    targetUrl: 'https://example.test/anything',
    checkedAt: new Date(Date.UTC(2026, 11, 1, 0, id)).toISOString(),
    statusCode: 200,
    durationMs: 100 + id,
    outcome: 'success',
    ...overrides,
  }
}

export function page(
  ids: number[],
  nextCursor: string | null = null,
): CheckList {
  return { items: ids.map((id) => check(id)), nextCursor }
}
