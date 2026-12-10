import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchCheck, fetchChecks } from '../../src/web/checks-api'
import { page } from './fixtures'

const respond = (body: unknown, status = 200) => {
  const fetch = vi.fn(
    async () => new Response(JSON.stringify(body), { status }),
  )
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => vi.unstubAllGlobals())

describe('fetchChecks', () => {
  it('requests the newest page without a query string', async () => {
    const fetch = respond(page([1]))

    await expect(fetchChecks({})).resolves.toEqual(page([1]))
    expect(fetch).toHaveBeenCalledWith('/api/v1/checks', expect.anything())
  })

  it('encodes the cursor it was given', async () => {
    const fetch = respond(page([]))

    await fetchChecks({ after: 'a+b' })

    expect(fetch).toHaveBeenCalledWith(
      '/api/v1/checks?after=a%2Bb',
      expect.anything(),
    )
  })

  it('reports the API error message', async () => {
    respond({ error: { code: 'internal_error', message: 'Broke' } }, 500)

    await expect(fetchChecks({})).rejects.toThrow('Broke')
  })

  it('says that a request timed out', async () => {
    const timeout = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
    vi.stubGlobal('fetch', async () => {
      timeout.abort()
      throw new DOMException('signal timed out', 'TimeoutError')
    })

    await expect(fetchChecks({})).rejects.toThrow('The request timed out')
    vi.restoreAllMocks()
  })

  it('reports the status when the failure is not an API error', async () => {
    vi.stubGlobal('fetch', async () => new Response('<html>', { status: 502 }))

    await expect(fetchCheck('1')).rejects.toThrow('status 502')
  })
})
