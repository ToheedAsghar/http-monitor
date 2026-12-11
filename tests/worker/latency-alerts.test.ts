import {
  createScheduledController,
  reset,
  runInDurableObject,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckCreated } from '../../src/shared/checks'
import { evaluateLatest } from '../../src/worker/analytics/latency'
import worker from '../../src/worker/index'
import type { CheckResult } from '../../src/worker/monitor/check'
import { getMonitor } from '../../src/worker/storage/monitor-object'
import { insertCheck } from '../../src/worker/storage/queries'

const TARGET = 'https://target.test/anything'
// A short timeout, so that a fetch that never answers times out quickly.
const testEnv = {
  ...env,
  TARGET_URL: TARGET,
  TIMEOUT_MS: '1',
} as unknown as Env

const NOW = Date.UTC(2026, 0, 3, 12)
const MIN = 60_000
const DAY = 24 * 60 * MIN

const success: CheckResult = {
  targetUrl: TARGET,
  checkedAtMs: NOW,
  durationMs: 35,
  statusCode: 200,
  outcome: 'success',
  requestJson: '{"id":"1"}',
  responseBody: 'private body',
  responseContentType: 'text/plain',
  responseSizeBytes: 12,
  responseTruncated: false,
  errorMessage: null,
}

// Saves the rows in the given order, so IDs run from 1.
const seed = (rows: Partial<CheckResult>[]) =>
  runInDurableObject(getMonitor(env), (_, { storage }) => {
    for (const row of rows) insertCheck(storage.sql, { ...success, ...row })
  })

// Two hours of successes every five minutes, alternating 30 and 40 ms, so the
// hour before NOW has a ready baseline (mean 35) and a prediction band.
const normalHistory = () =>
  Array.from({ length: 24 }, (_, i) => ({
    checkedAtMs: NOW - (120 - 5 * i) * MIN,
    durationMs: i % 2 === 0 ? 30 : 40,
  }))

const log = vi.fn()
const warn = vi.fn()
const error = vi.fn()
const fetch = vi.fn<typeof globalThis.fetch>()

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.stubGlobal('fetch', fetch)
  vi.spyOn(console, 'log').mockImplementation(log)
  vi.spyOn(console, 'warn').mockImplementation(warn)
  vi.spyOn(console, 'error').mockImplementation(error)
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  fetch.mockReset()
  log.mockReset()
  warn.mockReset()
  error.mockReset()
  await reset()
})

// The measured duration of the next check, read from the monotonic clock.
const lasting = (durationMs: number) =>
  vi
    .spyOn(performance, 'now')
    .mockReturnValueOnce(1000)
    .mockReturnValueOnce(1000 + durationMs)

const invoke = (bindings: Env = testEnv) =>
  worker.scheduled(
    createScheduledController({ scheduledTime: new Date(NOW) }),
    bindings,
  )

const alerts = () =>
  warn.mock.calls
    .map(([event]) => event as { event: string })
    .filter(({ event }) => event === 'latency.alert')

const logged = () =>
  JSON.stringify([log.mock.calls, warn.mock.calls, error.mock.calls])

// The scheduled check's step, as the analyzer gives it from what is saved.
const savedStep = async () => {
  const { rows } = await getMonitor(env).listLatencyRows({
    targetUrl: TARGET,
    fromMs: NOW - 2 * 60 * MIN,
    toMs: NOW,
    limit: 100,
  })
  return evaluateLatest(rows)!
}

describe('scheduled latency alerts', () => {
  it('alerts on a timeout during warm-up', async () => {
    fetch.mockReturnValue(new Promise<Response>(() => {}))

    await invoke()

    expect(alerts()).toEqual([
      {
        event: 'latency.alert',
        checkId: 1,
        checkedAt: '2026-01-03T12:00:00.000Z',
        targetUrl: TARGET,
        outcome: 'timeout',
        statusCode: null,
        durationMs: expect.any(Number),
        reasons: ['failure'],
        baseline: { sampleCount: 0, mean: null, standardDeviation: null },
        forecast: null,
      },
    ])
    // Printed so the event can be inspected in the test output.
    console.info(JSON.stringify(alerts()[0]))
  })

  it('alerts on an HTTP 503 during warm-up', async () => {
    fetch.mockResolvedValue(new Response('private body', { status: 503 }))
    lasting(80)

    await invoke()

    expect(alerts()).toEqual([
      expect.objectContaining({
        checkId: 1,
        outcome: 'http_error',
        statusCode: 503,
        durationMs: 80,
        reasons: ['failure'],
        forecast: null,
      }),
    ])
    expect(logged()).not.toContain('private body')
  })

  it('alerts on a slow success after a normal two hours, with its context', async () => {
    await seed(normalHistory())
    fetch.mockResolvedValue(new Response('private body'))
    lasting(300)

    await invoke()

    const step = await savedStep()
    expect(step.sample.id).toBe(25)
    expect(step.forecast?.upper).not.toBeNull()
    expect(alerts()).toEqual([
      {
        event: 'latency.alert',
        checkId: 25,
        checkedAt: '2026-01-03T12:00:00.000Z',
        targetUrl: TARGET,
        outcome: 'success',
        statusCode: 200,
        durationMs: 300,
        reasons: ['above_mean', 'above_forecast'],
        baseline: {
          sampleCount: 12,
          mean: 35,
          standardDeviation: step.baseline.standardDeviation,
        },
        forecast: step.forecast,
      },
    ])
    // Printed so the event can be inspected in the test output.
    console.info(JSON.stringify(alerts()[0]))
    expect(logged()).not.toContain('private body')
  })

  it('logs no alert for a normal success', async () => {
    await seed(normalHistory())
    fetch.mockResolvedValue(new Response('ok'))
    lasting(36)

    await invoke()

    expect((await savedStep()).alert).toBeNull()
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('logs no alert for a fast success', async () => {
    await seed(normalHistory())
    fetch.mockResolvedValue(new Response('ok'))
    lasting(1)

    await invoke()

    const step = await savedStep()
    expect(step.fast).toBe(true)
    expect(step.alert).toBeNull()
    expect(warn).not.toHaveBeenCalled()
  })

  it('logs no alert when the save fails, and still fails and cleans up', async () => {
    fetch.mockResolvedValue(new Response('down', { status: 503 }))
    const listLatencyRows = vi.fn()
    const applyRetention = vi.fn(async () => null)
    const bindings = {
      ...testEnv,
      MONITOR: {
        getByName: () => ({
          saveCheck: async () => {
            throw new RangeError('disk full')
          },
          listLatencyRows,
          applyRetention,
        }),
      },
    } as unknown as Env

    await expect(invoke(bindings)).rejects.toThrow('disk full')

    expect(listLatencyRows).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'check.failed' }),
    )
    expect(error).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'latency.alert_failed' }),
    )
    expect(applyRetention).toHaveBeenCalledWith(NOW)
  })

  it('judges the saved check by its ID when another shares its time', async () => {
    fetch.mockResolvedValue(new Response('down', { status: 503 }))
    const real = getMonitor(env)
    // A success saved at the same time just after the check, as if by an
    // overlapping invocation, sorts after it.
    const bindings = {
      ...testEnv,
      MONITOR: {
        getByName: () => ({
          saveCheck: async (result: CheckResult) => {
            const saved = await real.saveCheck(result)
            await seed([{ checkedAtMs: result.checkedAtMs }])
            return saved
          },
          listLatencyRows: (
            params: Parameters<typeof real.listLatencyRows>[0],
          ) => real.listLatencyRows(params),
          applyRetention: (nowMs: number) => real.applyRetention(nowMs),
        }),
      },
    } as unknown as Env

    await invoke(bindings)

    expect(alerts()).toEqual([
      expect.objectContaining({ checkId: 1, outcome: 'http_error' }),
    ])
  })

  it('logs one alert per check across invocations', async () => {
    fetch.mockResolvedValue(new Response('down', { status: 503 }))

    await invoke()
    vi.setSystemTime(NOW + 5 * MIN)
    await invoke()

    expect(alerts()).toEqual([
      expect.objectContaining({ checkId: 1 }),
      expect.objectContaining({ checkId: 2 }),
    ])
  })
})

describe('an alert evaluation that fails', () => {
  // The real object, except that the latency read behaves as given.
  const withLatencyRead = (listLatencyRows: () => Promise<unknown>) => {
    const real = getMonitor(env)
    return {
      ...testEnv,
      MONITOR: {
        getByName: () => ({
          saveCheck: (result: CheckResult) => real.saveCheck(result),
          applyRetention: (nowMs: number) => real.applyRetention(nowMs),
          listLatencyRows,
        }),
      },
    } as unknown as Env
  }

  it('keeps the save, broadcast and cleanup when the read fails', async () => {
    fetch.mockResolvedValue(new Response('down', { status: 503 }))
    await seed([{ checkedAtMs: NOW - 91 * DAY }])
    const response = await worker.fetch(
      new Request('https://monitor.test/api/v1/live', {
        headers: { Upgrade: 'websocket' },
      }),
      testEnv,
    )
    const socket = response.webSocket!
    const message = new Promise<string>((resolve) =>
      socket.addEventListener('message', (e) => resolve(e.data as string)),
    )
    socket.accept()

    await expect(
      invoke(
        withLatencyRead(async () => {
          throw new RangeError('private body')
        }),
      ),
    ).resolves.toBeUndefined()

    expect((JSON.parse(await message) as CheckCreated).data).toMatchObject({
      id: '2',
      outcome: 'http_error',
    })
    expect(await getMonitor(env).getCheck(2)).toMatchObject({
      outcome: 'http_error',
    })
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'check.saved', checkId: 2 }),
    )
    expect(error).toHaveBeenCalledWith({
      event: 'latency.alert_failed',
      checkId: 2,
      errorName: 'RangeError',
    })
    // The 91-day-old check was deleted after the failure.
    expect(log).toHaveBeenCalledWith({
      event: 'retention.applied',
      deleted: 1,
      cleared: 0,
    })
    expect(warn).not.toHaveBeenCalled()
    expect(logged()).not.toContain('private body')
    socket.close()
  })

  it('logs a failure when the read does not hold the saved check', async () => {
    fetch.mockResolvedValue(new Response('down', { status: 503 }))

    await expect(
      invoke(
        withLatencyRead(async () => ({
          rows: [],
          capped: false,
          previousMs: null,
        })),
      ),
    ).resolves.toBeUndefined()

    expect(warn).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith({
      event: 'latency.alert_failed',
      checkId: 1,
      errorName: 'CheckNotRead',
    })
  })
})
