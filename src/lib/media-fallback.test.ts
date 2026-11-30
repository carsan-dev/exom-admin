import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  R2_DOWN_MS,
  createR2Monitor,
  deriveMediaFallbackUrl,
  probeR2,
  probeR2Shared,
  resolveApiV1Base,
} from './media-fallback'

const R2 =
  'https://exom-media.abc123.r2.cloudflarestorage.com/diets/meals/a b.webp?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef'

describe('resolveApiV1Base (MF-ADM-1)', () => {
  it('appends /api/v1 to a bare origin, as the axios client does', () => {
    expect(resolveApiV1Base('https://api.exommethod.com')).toBe('https://api.exommethod.com/api/v1')
    expect(resolveApiV1Base('https://api.exommethod.com/')).toBe('https://api.exommethod.com/api/v1')
  })

  it('does not duplicate the prefix when it is already present', () => {
    expect(resolveApiV1Base('https://api.exommethod.com/api/v1')).toBe('https://api.exommethod.com/api/v1')
    expect(resolveApiV1Base('https://api.exommethod.com/api/v1/')).toBe('https://api.exommethod.com/api/v1')
  })

  it('falls back to the same local default as the axios client', () => {
    expect(resolveApiV1Base(undefined)).toBe('http://localhost:3000/api/v1')
    expect(resolveApiV1Base('')).toBe('http://localhost:3000/api/v1')
  })
})

describe('deriveMediaFallbackUrl (MF-ADM-1)', () => {
  const base = 'https://api.exommethod.com/api/v1'

  it('derives the API fallback with the exact encodeURIComponent of the presigned URL', () => {
    expect(deriveMediaFallbackUrl(R2, base)).toBe(`${base}/media/r2?src=${encodeURIComponent(R2)}`)
  })

  it('accepts path-style and upper-case hosts under r2.cloudflarestorage.com', () => {
    const pathStyle = 'https://ABC123.R2.cloudflarestorage.com/exom-media/key.webp?X-Amz-Signature=x'
    expect(deriveMediaFallbackUrl(pathStyle, base)).toBe(`${base}/media/r2?src=${encodeURIComponent(pathStyle)}`)
  })

  it.each([
    ['http scheme', 'http://bucket.acc.r2.cloudflarestorage.com/k.webp'],
    ['userinfo', 'https://user:pw@bucket.acc.r2.cloudflarestorage.com/k.webp'],
    ['username only', 'https://user@bucket.acc.r2.cloudflarestorage.com/k.webp'],
    ['bare suffix host', 'https://r2.cloudflarestorage.com/k.webp'],
    ['look-alike host', 'https://bucket.r2.cloudflarestorage.com.evil.test/k.webp'],
    ['suffix without dot', 'https://evilr2.cloudflarestorage.com/k.webp'],
    ['public r2.dev', 'https://pub-123.r2.dev/k.webp'],
    ['external CDN', 'https://cdn.example.com/diets/meals/pollo.webp'],
    ['blob preview', 'blob:http://localhost:5173/0f0e'],
    ['relative', '/media/k.webp'],
    ['garbage', 'not a url'],
    ['empty', ''],
  ])('returns null for %s', (_label, url) => {
    expect(deriveMediaFallbackUrl(url, base)).toBeNull()
  })

  it('returns null for missing values', () => {
    expect(deriveMediaFallbackUrl(null, base)).toBeNull()
    expect(deriveMediaFallbackUrl(undefined, base)).toBeNull()
  })

  it('never wraps a fallback URL again', () => {
    const fallback = deriveMediaFallbackUrl(R2, base)
    expect(deriveMediaFallbackUrl(fallback, base)).toBeNull()
  })
})

describe('createR2Monitor (MF-D9)', () => {
  it('stays closed until a network failure is confirmed', () => {
    const monitor = createR2Monitor({ now: () => 0 })
    expect(monitor.route()).toBe('r2')
    expect(monitor.isDown()).toBe(false)
  })

  it('sends every medium to the fallback for 10 minutes after markDown', () => {
    let now = 1_000
    const monitor = createR2Monitor({ now: () => now })
    monitor.markDown()
    expect(monitor.route()).toBe('fallback')
    now += R2_DOWN_MS - 1
    expect(monitor.route()).toBe('fallback')
  })

  it('half-opens with a single probe once the window expires', () => {
    let now = 0
    const monitor = createR2Monitor({ now: () => now })
    monitor.markDown()
    now = R2_DOWN_MS
    // The first medium becomes the trial and probes R2…
    expect(monitor.route()).toBe('trial')
    // …while the rest keep using the fallback until it resolves.
    expect(monitor.route()).toBe('fallback')
    expect(monitor.route()).toBe('fallback')
  })

  it('closes when the probe reaches R2 and re-opens when it does not', () => {
    let now = 0
    const monitor = createR2Monitor({ now: () => now })
    monitor.markDown()
    now = R2_DOWN_MS
    expect(monitor.route()).toBe('trial')
    monitor.markReachable()
    expect(monitor.route()).toBe('r2')
    expect(monitor.route()).toBe('r2')

    monitor.markDown()
    now += R2_DOWN_MS
    expect(monitor.route()).toBe('trial')
    monitor.markDown()
    expect(monitor.route()).toBe('fallback')
  })

  it('grants a new probe if the previous one never resolved', () => {
    let now = 0
    const monitor = createR2Monitor({ now: () => now, probeLeaseMs: 15_000 })
    monitor.markDown()
    now = R2_DOWN_MS
    expect(monitor.route()).toBe('trial')
    now += 15_000
    expect(monitor.route()).toBe('trial')
  })

  it('reset() closes the circuit immediately', () => {
    const monitor = createR2Monitor({ now: () => 0 })
    monitor.markDown()
    monitor.reset()
    expect(monitor.isDown()).toBe(false)
    expect(monitor.route()).toBe('r2')
  })
})

describe('probeR2 (MF-D10)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends a no-cors, no-store HEAD to the original URL', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
    await expect(probeR2(R2, { fetchImpl })).resolves.toBe('reachable')
    expect(fetchImpl).toHaveBeenCalledWith(
      R2,
      expect.objectContaining({ method: 'HEAD', mode: 'no-cors', cache: 'no-store' })
    )
  })

  it('classifies a TypeError as a network failure', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(probeR2(R2, { fetchImpl })).resolves.toBe('network')
  })

  it('classifies a probe that does not answer in 6 s as a network failure', async () => {
    vi.useFakeTimers()
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined))
    const result = probeR2(R2, { fetchImpl })
    await vi.advanceTimersByTimeAsync(5_999)
    let settled = false
    void result.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toBe('network')
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.signal?.aborted).toBe(true)
  })

  it('resolves aborted, not network, when the caller aborts', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        })
    )
    const caller = new AbortController()
    const result = probeR2(R2, { fetchImpl, signal: caller.signal })
    await Promise.resolve()
    caller.abort()
    await expect(result).resolves.toBe('aborted')
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.signal?.aborted).toBe(true)
  })
})

describe('probeR2Shared', () => {
  it('sends one HEAD per host for simultaneous callers', async () => {
    let fail: (error: Error) => void = () => undefined
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((_resolve, reject) => {
          fail = reject
        })
    )
    const first = probeR2Shared(R2, { fetchImpl })
    const second = probeR2Shared(`${R2}&other=1`, { fetchImpl })
    await Promise.resolve()
    await Promise.resolve()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    fail(new TypeError('Failed to fetch'))
    await expect(first).resolves.toBe('network')
    await expect(second).resolves.toBe('network')
    // Once settled, a new failure probes again.
    void probeR2Shared(R2, { fetchImpl })
    await Promise.resolve()
    await Promise.resolve()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    fail(new TypeError('Failed to fetch'))
  })

  it('only aborts the request when every caller has left', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>(() => undefined))
    const a = new AbortController()
    const b = new AbortController()
    const first = probeR2Shared(R2, { fetchImpl, signal: a.signal })
    const second = probeR2Shared(R2, { fetchImpl, signal: b.signal })
    await Promise.resolve()
    await Promise.resolve()
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]
    a.abort()
    await expect(first).resolves.toBe('aborted')
    expect(init.signal?.aborted).toBe(false)
    b.abort()
    await expect(second).resolves.toBe('aborted')
    expect(init.signal?.aborted).toBe(true)
  })
})
