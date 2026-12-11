// The public contract of `GET /api/v1/latency`, shared by the Worker and the
// dashboard.

// The rolling baseline of one check: the successful durations saved in the
// 60 minutes strictly before it. The window includes its lower bound and
// leaves out every check saved at the same time as this one.
export type LatencyBaseline = {
  // Successful checks in the window. Reported during warm-up too.
  sampleCount: number
  // Both null during warm-up, which lasts until the target has at least an
  // hour of observed history before this check and the window holds at least
  // six successful checks. Otherwise the sample mean and the sample standard
  // deviation (n - 1) of their durations in milliseconds. A flat window has a
  // standard deviation of 0.
  mean: number | null
  standardDeviation: number | null
}
