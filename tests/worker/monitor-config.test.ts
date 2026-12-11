import { describe, expect, it } from 'vitest'
import { parseMonitorConfig } from '../../src/worker/monitor/config'

const valid = {
  TARGET_URL: 'https://httpbin.org/anything',
  TIMEOUT_MS: '5000',
  BODY_CAP_BYTES: '65536',
}

describe('parseMonitorConfig', () => {
  it('parses the documented defaults', () => {
    expect(parseMonitorConfig(valid)).toEqual({
      targetUrl: 'https://httpbin.org/anything',
      timeoutMs: 5000,
      bodyCapBytes: 65536,
    })
  })

  it('accepts a plain http target', () => {
    const config = parseMonitorConfig({
      ...valid,
      TARGET_URL: 'http://localhost:8080/health',
    })

    expect(config.targetUrl).toBe('http://localhost:8080/health')
  })

  // A query or fragment could carry a secret into the public history.
  it.each([
    'https://example.com/?token=hunter2',
    'https://example.com/path#hunter2',
    'https://example.com/path?',
    'https://example.com/path#',
    'https://example.com/?#',
  ])('rejects TARGET_URL %j without echoing it', (TARGET_URL) => {
    expect(() => parseMonitorConfig({ ...valid, TARGET_URL })).toThrow(
      expect.objectContaining({
        message:
          'TARGET_URL must be an http or https URL without credentials, a query string or a fragment',
      }),
    )
  })

  it.each([
    undefined,
    '',
    'not a url',
    '/anything',
    'ftp://example.com/file',
    'file:///etc/passwd',
    'https://user@example.com/',
    'https://:secret@example.com/',
  ])('rejects TARGET_URL %j', (TARGET_URL) => {
    expect(() => parseMonitorConfig({ ...valid, TARGET_URL })).toThrow(
      'TARGET_URL must be an http or https URL without credentials',
    )
  })

  describe.each(['TIMEOUT_MS', 'BODY_CAP_BYTES'] as const)('%s', (name) => {
    it.each([
      undefined,
      '',
      '0',
      '-1',
      '1.5',
      '1e3',
      '0x10',
      ' 5',
      '5000ms',
      '9007199254740993',
    ])('rejects %j', (value) => {
      expect(() => parseMonitorConfig({ ...valid, [name]: value })).toThrow(
        `${name} must be a positive integer`,
      )
    })
  })

  it('rejects a timeout longer than a timer can hold', () => {
    // setTimeout fires immediately for delays above 2^31 - 1.
    expect(() =>
      parseMonitorConfig({ ...valid, TIMEOUT_MS: '2147483648' }),
    ).toThrow('TIMEOUT_MS must be a positive integer')
    expect(
      parseMonitorConfig({ ...valid, TIMEOUT_MS: '2147483647' }).timeoutMs,
    ).toBe(2147483647)
  })

  it('rejects a body cap too large to store in one row', () => {
    expect(
      parseMonitorConfig({ ...valid, BODY_CAP_BYTES: '1048576' }).bodyCapBytes,
    ).toBe(1048576)
    expect(() =>
      parseMonitorConfig({ ...valid, BODY_CAP_BYTES: '1048577' }),
    ).toThrow(
      'BODY_CAP_BYTES must be a positive integer no greater than 1048576',
    )
  })

  it('does not echo the rejected value', () => {
    expect(() =>
      parseMonitorConfig({
        ...valid,
        TARGET_URL: 'https://admin:hunter2@example.com/',
      }),
    ).toThrow(expect.not.objectContaining({ message: /hunter2/ }))
  })
})
