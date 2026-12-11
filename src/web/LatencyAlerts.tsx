import type { LatencyPoint } from '../shared/latency'
import { alertReasons, dateTime } from './latency-text'

// Every alert in the view, newest first. The series has one point per saved
// check, so each check appears once however often the chart is refreshed.
export function LatencyAlerts({
  points,
  demo = false,
}: {
  points: LatencyPoint[]
  // Synthetic checks, labelled so their alerts are not taken as real.
  demo?: boolean
}) {
  const alerts = points.filter((point) => point.alert).reverse()
  return (
    <div className="latency-alerts">
      <h3 id="latency-alerts-heading">
        {`${demo ? 'Demo alerts, synthetic' : 'Alerts in the last 24 hours'} (${alerts.length})`}
      </h3>
      {alerts.length === 0 ? (
        <p className="muted">No failed or unusually slow checks.</p>
      ) : (
        // Focusable, so that the keyboard can scroll a long list.
        <div
          className="alert-list"
          role="region"
          aria-labelledby="latency-alerts-heading"
          tabIndex={0}
        >
          <ul>
            {alerts.map((point) => (
              <li key={point.id}>
                <time dateTime={point.checkedAt}>
                  {dateTime(point.checkedAt)}
                </time>
                <ul>
                  {alertReasons(point).map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
