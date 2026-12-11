import { describe, expect, it } from 'vitest'
import {
  checksReducer,
  initialChecks,
  mergeChecks,
} from '../../src/web/merge-checks'
import { check, page } from './fixtures'

const ids = (checks: { id: string }[]) => checks.map(({ id }) => id)

describe('mergeChecks', () => {
  it('keeps one row per ID when REST and live data overlap', () => {
    const merged = mergeChecks(page([3, 2, 1]).items, [check(3), check(2)])

    expect(ids(merged)).toEqual(['3', '2', '1'])
  })

  it('orders out-of-order arrivals newest saved first, numerically', () => {
    const merged = mergeChecks([], [check(2), check(10), check(9)])

    expect(ids(merged)).toEqual(['10', '9', '2'])
  })

  it('returns the same list when nothing is new', () => {
    const current = page([2, 1]).items

    expect(mergeChecks(current, [check(1)])).toBe(current)
  })
})

describe('checksReducer', () => {
  it('keeps live rows that arrived before the history page', () => {
    const live = checksReducer(initialChecks, {
      type: 'received',
      items: [check(4)],
    })
    const loaded = checksReducer(live, {
      type: 'history',
      page: page([4, 3], 'c3'),
    })

    expect(ids(loaded.checks)).toEqual(['4', '3'])
    expect(loaded).toMatchObject({ loaded: true, olderCursor: 'c3' })
  })

  it('appends older pages and moves the older cursor', () => {
    const loaded = checksReducer(initialChecks, {
      type: 'history',
      page: page([4, 3], 'c3'),
    })
    const older = checksReducer(loaded, { type: 'older', page: page([2, 1]) })

    expect(ids(older.checks)).toEqual(['4', '3', '2', '1'])
    expect(older.olderCursor).toBeNull()
  })

  it('does not move the older cursor for live or catch-up rows', () => {
    const loaded = checksReducer(initialChecks, {
      type: 'history',
      page: page([2], 'c2'),
    })
    const next = checksReducer(loaded, { type: 'received', items: [check(3)] })

    expect(next.olderCursor).toBe('c2')
  })
})
