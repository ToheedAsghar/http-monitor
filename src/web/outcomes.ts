import type { CheckOutcome } from '../shared/checks'

// How each saved outcome is named in the history and the latency chart.
export const OUTCOMES: Record<CheckOutcome, string> = {
  success: 'Success',
  http_error: 'HTTP error',
  timeout: 'Timeout',
  network_error: 'Network error',
  response_read_error: 'Response read error',
}
