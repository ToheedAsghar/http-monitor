import type { CheckList, CheckSummary } from '../shared/checks'

export type ChecksState = {
  // One row per saved ID, newest saved first.
  checks: CheckSummary[]
  // True once the first history page has arrived.
  loaded: boolean
  // `before` cursor for the next older page. Null when there is none.
  olderCursor: string | null
}

export type ChecksAction =
  | { type: 'history'; page: CheckList }
  | { type: 'older'; page: CheckList }
  // Live events and catch-up pages.
  | { type: 'received'; items: CheckSummary[] }

export const initialChecks: ChecksState = {
  checks: [],
  loaded: false,
  olderCursor: null,
}

// IDs are assigned in save order, so they sort rows even when times tie.
export function mergeChecks(
  current: CheckSummary[],
  incoming: CheckSummary[],
): CheckSummary[] {
  const byId = new Map(current.map((check) => [check.id, check]))
  const added = incoming.filter((check) => !byId.has(check.id))
  // A saved check never changes, so a known ID brings nothing new.
  if (added.length === 0) return current
  for (const check of added) byId.set(check.id, check)
  return [...byId.values()].sort((a, b) => Number(b.id) - Number(a.id))
}

export function checksReducer(
  state: ChecksState,
  action: ChecksAction,
): ChecksState {
  if (action.type === 'received') {
    const checks = mergeChecks(state.checks, action.items)
    return checks === state.checks ? state : { ...state, checks }
  }
  return {
    checks: mergeChecks(state.checks, action.page.items),
    loaded: true,
    olderCursor: action.page.nextCursor,
  }
}
