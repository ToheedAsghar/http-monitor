// The SVG part of the latency chart. Recharts is most of the bundle, so this
// module is loaded lazily; LatencyChart.tsx carries the same data as text.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Area,
  CartesianGrid,
  ComposedChart,
  ErrorBar,
  Line,
  Scatter,
  Tooltip,
  XAxis,
  YAxis,
  type DotItemDotProps,
  type TooltipContentProps,
} from 'recharts'
import type { LatencyPoint } from '../shared/latency'
import type { ChartModel, ChartRow, FailureMark } from './latency-chart-data'
import {
  alertReasons,
  bandText,
  clockTime,
  dateTime,
  formatMs,
  outcomeText,
} from './latency-text'

// Both charts share these, so that their time axes line up.
const MARGIN = { top: 12, right: 16, bottom: 0, left: 0 }
// Room below the plot for the lowest tick label.
const LATENCY_MARGIN = { ...MARGIN, bottom: 8 }
const AXIS_WIDTH = 64
const HOUR_MS = 60 * 60_000

// Local hours divisible by four, inside the domain.
function timeTicks([start, end]: [number, number]): number[] {
  const tick = new Date(start)
  tick.setMinutes(0, 0, 0)
  if (tick.getTime() < start) tick.setTime(tick.getTime() + HOUR_MS)
  while (tick.getHours() % 4 !== 0) tick.setTime(tick.getTime() + HOUR_MS)
  const ticks: number[] = []
  for (let t = tick.getTime(); t <= end; t += 4 * HOUR_MS) ticks.push(t)
  return ticks
}

const hidden = (key: string) => <g key={key} />

function ActualMarker({ cx, cy, index, payload, points }: DotItemDotProps) {
  if (cx == null || cy == null) return null
  // A line segment with one point has no visible stroke.
  if (points[index - 1]?.y != null || points[index + 1]?.y != null) return null
  const row = payload as ChartRow
  if (row.overflow !== null || row.slow !== null || row.fast !== null)
    return null
  return (
    <circle
      className="marker-actual"
      cx={cx}
      cy={cy}
      r={3}
      fill="var(--viz-actual)"
    />
  )
}

function SlowMarker({ cx, cy, index, value }: DotItemDotProps) {
  if (value === null || cx == null || cy == null) return hidden(`s${index}`)
  return (
    <path
      key={`s${index}`}
      className="marker-slow"
      d={`M${cx} ${cy - 7}L${cx + 7} ${cy}L${cx} ${cy + 7}L${cx - 7} ${cy}Z`}
    />
  )
}

function FastMarker({ cx, cy, index, value }: DotItemDotProps) {
  if (value === null || cx == null || cy == null) return hidden(`f${index}`)
  return (
    <circle key={`f${index}`} className="marker-fast" cx={cx} cy={cy} r={5} />
  )
}

// Points up from just below the top edge, so it is not clipped.
function OverflowMarker({
  cx,
  cy,
  value,
  payload,
  onHover,
}: DotItemDotProps & { onHover: (id: string | null) => void }) {
  if (value === null || cx == null || cy == null) return null
  const point = (payload as ChartRow).point
  if (!point) return null
  return (
    <path
      className={point.alert ? 'marker-overflow alert' : 'marker-overflow'}
      d={`M${cx} ${cy + 1}L${cx + 7} ${cy + 13}L${cx - 7} ${cy + 13}Z`}
      onPointerEnter={() => onHover(point.id)}
      onPointerLeave={() => onHover(null)}
    />
  )
}

function NextMarker({ cx, cy, index, value }: DotItemDotProps) {
  if (value === null || cx == null || cy == null) return hidden(`n${index}`)
  return (
    <circle key={`n${index}`} className="marker-next" cx={cx} cy={cy} r={5} />
  )
}

function FailureMarker({ cx, cy }: { cx?: number; cy?: number }) {
  if (cx == null || cy == null) return <g />
  return (
    <path
      className="marker-failure"
      d={`M${cx - 6} ${cy - 6}L${cx + 6} ${cy + 6}M${cx + 6} ${cy - 6}L${cx - 6} ${cy + 6}`}
    />
  )
}

function TooltipBox({ title, lines }: { title: string; lines: ReactNode[] }) {
  return (
    <div className="chart-tooltip">
      <strong>{title}</strong>
      {lines.map((line, i) => (
        <div key={i}>{line}</div>
      ))}
    </div>
  )
}

function PointTooltip({
  active,
  payload,
  cap,
}: TooltipContentProps & { cap: number }) {
  const row = active ? (payload?.[0]?.payload as ChartRow | undefined) : null
  if (!row) return null
  if (!row.point) {
    if (row.next === null) return null
    return (
      <TooltipBox
        title={`Next check, ${clockTime(row.time)}`}
        lines={[
          `Forecast ${formatMs(row.next)}`,
          `Estimated prediction band ${bandText(
            row.nextError && row.next - row.nextError[0],
            row.nextError && row.next + row.nextError[1],
          )}`,
        ]}
      />
    )
  }
  return <PointDetails point={row.point} cap={cap} />
}

function PointDetails({ point, cap }: { point: LatencyPoint; cap: number }) {
  const above = point.outcome === 'success' && point.durationMs > cap
  return (
    <TooltipBox
      title={dateTime(point.checkedAt)}
      lines={[
        outcomeText(point),
        `Latency ${formatMs(point.durationMs)}${above ? ' (above the chart scale)' : ''}`,
        `Rolling mean ${point.baseline.mean === null ? '—' : formatMs(point.baseline.mean)}`,
        `Forecast ${point.forecast ? formatMs(point.forecast.value) : '—'}`,
        `Estimated prediction band ${bandText(
          point.forecast?.lower ?? null,
          point.forecast?.upper ?? null,
        )}`,
        ...alertReasons(point),
        ...(point.fast ? ['Fast: below the estimated prediction band'] : []),
      ]}
    />
  )
}

function FailureTooltip({ active, payload }: TooltipContentProps) {
  const mark = active
    ? (payload?.[0]?.payload as FailureMark | undefined)
    : null
  if (!mark) return null
  return (
    <TooltipBox
      title={dateTime(mark.point.checkedAt)}
      lines={alertReasons(mark.point)}
    />
  )
}

export function LatencyPlot({ model }: { model: ChartModel }) {
  const [hoveredOverflowId, setHoveredOverflowId] = useState<string | null>(
    null,
  )
  // A dense chart can fit multiple samples in one pixel. While a triangle is
  // hovered, its check ID takes precedence over the axis's nearest sample.
  const hoveredPoint = model.rows.find(
    (row) => row.overflow !== null && row.point?.id === hoveredOverflowId,
  )?.point
  useEffect(() => {
    if (hoveredOverflowId === null) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setHoveredOverflowId(null)
    }
    document.addEventListener('keydown', dismiss)
    return () => document.removeEventListener('keydown', dismiss)
  }, [hoveredOverflowId])

  // Recharts rebuilds its markers when the axis changes. Keep them mounted
  // while the tooltip changes so leaving a marker can dismiss it.
  const timeAxis = useMemo(
    () => ({
      dataKey: 'time',
      type: 'number' as const,
      scale: 'time' as const,
      domain: model.domain,
      allowDataOverflow: true,
      ticks: timeTicks(model.domain),
      tickFormatter: clockTime,
      // Room for the next forecast's marker at the right edge.
      padding: { left: 0, right: 10 },
    }),
    [model.domain],
  )

  return (
    <div aria-hidden="true" className="latency-plot">
      <ComposedChart
        responsive
        accessibilityLayer={false}
        data={model.rows}
        margin={LATENCY_MARGIN}
        style={{ width: '100%', height: 260 }}
      >
        <CartesianGrid vertical={false} stroke="var(--viz-grid)" />
        <XAxis {...timeAxis} hide />
        <YAxis
          type="number"
          domain={[0, model.cap]}
          allowDataOverflow
          ticks={model.ticks}
          interval={0}
          width={AXIS_WIDTH}
          tickFormatter={formatMs}
          stroke="var(--viz-axis)"
        />
        <Area
          dataKey="band"
          className="series-band"
          type="linear"
          stroke="none"
          fill="var(--viz-forecast)"
          fillOpacity={0.16}
          connectNulls={false}
          activeDot={false}
          isAnimationActive={false}
        />
        <Line
          dataKey="mean"
          className="series-mean"
          type="linear"
          stroke="var(--viz-mean)"
          strokeWidth={1.5}
          strokeDasharray="6 4"
          dot={false}
          activeDot={false}
          connectNulls={false}
          isAnimationActive={false}
        />
        <Line
          dataKey="forecast"
          className="series-forecast"
          type="linear"
          stroke="var(--viz-forecast)"
          strokeWidth={2}
          strokeDasharray="2 3"
          dot={false}
          activeDot={false}
          connectNulls={false}
          isAnimationActive={false}
        />
        <Line
          dataKey="actual"
          className="series-actual"
          type="linear"
          stroke="var(--viz-actual)"
          strokeWidth={2}
          dot={ActualMarker}
          connectNulls={false}
          isAnimationActive={false}
        />
        <Line
          dataKey="next"
          stroke="none"
          dot={NextMarker}
          activeDot={false}
          isAnimationActive={false}
        >
          <ErrorBar
            dataKey="nextError"
            direction="y"
            width={8}
            stroke="var(--viz-forecast)"
            strokeWidth={2}
          />
        </Line>
        <Line
          dataKey="fast"
          stroke="none"
          dot={FastMarker}
          activeDot={false}
          isAnimationActive={false}
        />
        <Line
          dataKey="slow"
          stroke="none"
          dot={SlowMarker}
          activeDot={false}
          isAnimationActive={false}
        />
        <Line
          dataKey="overflow"
          stroke="none"
          dot={(props) => (
            <OverflowMarker {...props} onHover={setHoveredOverflowId} />
          )}
          activeDot={false}
          isAnimationActive={false}
        />
        <Tooltip
          active={hoveredPoint ? false : undefined}
          content={(props) => <PointTooltip {...props} cap={model.cap} />}
          isAnimationActive={false}
        />
      </ComposedChart>
      {hoveredPoint && (
        <div className="overflow-tooltip">
          <PointDetails point={hoveredPoint} cap={model.cap} />
        </div>
      )}
      <ComposedChart
        responsive
        accessibilityLayer={false}
        data={model.failures.map((mark) => ({ ...mark, y: 0.5 }))}
        margin={{ ...MARGIN, top: 0 }}
        style={{ width: '100%', height: 64 }}
      >
        <XAxis {...timeAxis} stroke="var(--viz-axis)" />
        <YAxis
          type="number"
          domain={[0, 1]}
          ticks={[0.5]}
          tickFormatter={() => 'Failures'}
          width={AXIS_WIDTH}
          axisLine={false}
          tickLine={false}
        />
        <Scatter dataKey="y" shape={FailureMarker} isAnimationActive={false} />
        <Tooltip
          content={FailureTooltip}
          cursor={false}
          isAnimationActive={false}
        />
      </ComposedChart>
    </div>
  )
}
