// The public contract of `/api/v1`, shared by the Worker and the dashboard.

export type CheckOutcome =
  'success' | 'http_error' | 'timeout' | 'network_error' | 'response_read_error'

// One check without its payloads. REST lists and live events both send this.
export type CheckSummary = {
  // The saved ID. It identifies the check when merging REST and live data.
  id: string
  // Opaque position of this check in save order. Send it back unchanged as
  // `after` for checks saved later, or as `before` for checks saved earlier.
  //
  // It is also the sync point: the dashboard keeps the cursor of the newest
  // check it has synced (`items[0]` of the first unfiltered page, then the last
  // item of each `after` page) and catches up from there after a reconnect.
  // With no cursor yet, fetch without `after` and page back with `before`.
  cursor: string
  targetUrl: string
  // ISO 8601 in UTC.
  checkedAt: string
  statusCode: number | null
  durationMs: number
  outcome: CheckOutcome
}

// `GET /api/v1/checks`
//
// Without a cursor or with `before`, items are newest saved first. With `after`
// they are oldest saved first, starting just past that cursor.
export type CheckList = {
  items: CheckSummary[]
  // Null when no more matching checks exist in the current direction.
  // Otherwise it is the cursor of the last item: send it as `before` again for
  // older history, or as `after` again until it is null to finish catching up.
  // A null `nextCursor` does not move the sync point: when catching up, take it
  // from the last item, and keep the previous one if `items` is empty.
  nextCursor: string | null
}

// `GET /api/v1/checks/:id`
export type CheckDetail = CheckSummary & {
  // The JSON text that was sent, exactly as sent.
  requestJson: string
  // Null when no body was received, it could not be read, or it has expired.
  responseBody: string | null
  responseContentType: string | null
  // Size of the full body. Null when it was never measured.
  responseSizeBytes: number | null
  // True when the byte cap left part of the body out of `responseBody`.
  responseTruncated: boolean
  // True when a stored body was removed because of its age.
  responseBodyExpired: boolean
  errorMessage: string | null
}

// Sent over `/api/v1/live` after a check is saved.
export type CheckCreated = {
  type: 'check.created'
  data: CheckSummary
}

// The body of every failed `/api/v1` request.
export type ApiError = {
  error: {
    code:
      | 'invalid_request'
      | 'not_found'
      | 'upgrade_required'
      | 'too_many_connections'
      | 'internal_error'
    message: string
  }
}
