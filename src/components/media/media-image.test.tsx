import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { R2_DOWN_MS, deriveMediaFallbackUrl, r2Monitor } from '@/lib/media-fallback'
import { MediaImage } from './media-image'

const R2 = 'https://exom-media.acc.r2.cloudflarestorage.com/photo.webp?X-Amz-Signature=abc'
const OTHER_R2 = 'https://exom-media.acc.r2.cloudflarestorage.com/other.webp?X-Amz-Signature=def'
const FALLBACK = deriveMediaFallbackUrl(R2) as string

const fetchMock = vi.fn<typeof fetch>()

async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

function image() {
  return screen.getByRole('img') as HTMLImageElement
}

describe('MediaImage (MF-ADM-2, MF-ADM-3)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    r2Monitor.reset()
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    r2Monitor.reset()
  })

  it('renders the original URL with the same attributes as a plain <img>', () => {
    render(<MediaImage src={R2} alt="Foto" className="h-40 w-full object-cover" loading="lazy" />)
    expect(image().outerHTML).toBe(
      `<img alt="Foto" class="h-40 w-full object-cover" loading="lazy" src="${R2.replace(/&/g, '&amp;')}">`
    )
  })

  it('error + rejected probe: switches src to the fallback and marks R2 down', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const onError = vi.fn()
    render(<MediaImage src={R2} alt="Foto" onError={onError} />)

    fireEvent.error(image())
    await flush()

    expect(fetchMock).toHaveBeenCalledWith(R2, expect.objectContaining({ method: 'HEAD', mode: 'no-cors', cache: 'no-store' }))
    expect(image().getAttribute('src')).toBe(FALLBACK)
    expect(r2Monitor.isDown()).toBe(true)
    expect(onError).not.toHaveBeenCalled()
  })

  it('error + opaque probe answer: keeps the current error without fallback', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }))
    const onError = vi.fn()
    render(<MediaImage src={R2} alt="Foto" onError={onError} />)

    fireEvent.error(image())
    await flush()

    expect(image().getAttribute('src')).toBe(R2)
    expect(r2Monitor.isDown()).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('no load in 8 s + probe timeout: switches to the fallback', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined))
    render(<MediaImage src={R2} alt="Foto" />)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_999)
    })
    expect(fetchMock).not.toHaveBeenCalled()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(image().getAttribute('src')).toBe(R2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000)
    })

    expect(image().getAttribute('src')).toBe(FALLBACK)
    expect(r2Monitor.isDown()).toBe(true)
  })

  it('does not probe a medium that loaded in time', async () => {
    render(<MediaImage src={R2} alt="Foto" />)
    fireEvent.load(image())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(image().getAttribute('src')).toBe(R2)
  })

  it('with R2 down: goes straight to the fallback without touching R2', async () => {
    r2Monitor.markDown()
    render(<MediaImage src={R2} alt="Foto" />)
    expect(image().getAttribute('src')).toBe(FALLBACK)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('after the down window, a single medium probes R2 again', () => {
    r2Monitor.markDown()
    vi.advanceTimersByTime(R2_DOWN_MS)
    render(
      <>
        <MediaImage src={R2} alt="Primera" />
        <MediaImage src={OTHER_R2} alt="Segunda" />
      </>
    )
    expect(screen.getByAltText('Primera').getAttribute('src')).toBe(R2)
    expect(screen.getByAltText('Segunda').getAttribute('src')).toBe(deriveMediaFallbackUrl(OTHER_R2))
  })

  it('fallback also fails: resets the monitor and shows the current error', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const onError = vi.fn()
    render(<MediaImage src={R2} alt="Foto" onError={onError} />)
    fireEvent.error(image())
    await flush()
    expect(image().getAttribute('src')).toBe(FALLBACK)
    expect(r2Monitor.isDown()).toBe(true)

    fireEvent.error(image())
    await flush()

    expect(r2Monitor.isDown()).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('leaves non-R2 URLs untouched and reports errors right away', async () => {
    const onError = vi.fn()
    render(<MediaImage src="https://cdn.example.com/a.webp" alt="Foto" onError={onError} />)
    fireEvent.error(image())
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(image().getAttribute('src')).toBe('https://cdn.example.com/a.webp')
  })

  it('starts over on R2 when the source changes', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const { rerender } = render(<MediaImage src={R2} alt="Foto" />)
    fireEvent.error(image())
    await flush()
    r2Monitor.reset()
    rerender(<MediaImage src={OTHER_R2} alt="Foto" />)
    expect(image().getAttribute('src')).toBe(OTHER_R2)
  })

  it('lazy images do not probe on the 8 s timer, only on error', async () => {
    render(<MediaImage src={R2} alt="Foto" loading="lazy" />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shares one in-flight probe between simultaneous failures', async () => {
    let fail: (error: Error) => void = () => undefined
    fetchMock.mockImplementation(
      () => new Promise<Response>((_resolve, reject) => {
        fail = reject
      })
    )
    render(
      <>
        <MediaImage src={R2} alt="Una" />
        <MediaImage src={OTHER_R2} alt="Dos" />
        <MediaImage src={`${OTHER_R2}&x=3`} alt="Tres" />
      </>
    )
    for (const alt of ['Una', 'Dos', 'Tres']) fireEvent.error(screen.getByAltText(alt))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fail(new TypeError('Failed to fetch'))
    await flush()
    expect(screen.getByAltText('Una').getAttribute('src')).toBe(FALLBACK)
    expect(screen.getByAltText('Dos').getAttribute('src')).toBe(deriveMediaFallbackUrl(OTHER_R2))
    expect(screen.getByAltText('Tres').getAttribute('src')).toBe(deriveMediaFallbackUrl(`${OTHER_R2}&x=3`))
  })

  it('a load (e.g. from the browser cache) does not close DOWN', () => {
    render(<MediaImage src={R2} alt="Foto" />)
    r2Monitor.markDown()
    fireEvent.load(image())
    expect(r2Monitor.isDown()).toBe(true)
  })

  it('aborts the probe on unmount and does not count it as a network failure', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined))
    const { unmount } = render(<MediaImage src={R2} alt="Foto" />)
    fireEvent.error(image())
    await flush()
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.signal?.aborted).toBe(false)

    unmount()
    expect(init.signal?.aborted).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(r2Monitor.isDown()).toBe(false)
  })

  it('the half-open trial probes R2 at once and re-opens DOWN on a network failure', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    r2Monitor.markDown()
    vi.advanceTimersByTime(R2_DOWN_MS)
    render(<MediaImage src={R2} alt="Foto" />)
    expect(image().getAttribute('src')).toBe(R2)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(r2Monitor.isDown()).toBe(true)
    expect(image().getAttribute('src')).toBe(FALLBACK)
  })
})
