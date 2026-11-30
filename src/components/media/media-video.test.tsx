import { act, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deriveMediaFallbackUrl, r2Monitor } from '@/lib/media-fallback'
import { MediaVideo } from './media-video'

const VIDEO = 'https://exom-media.acc.r2.cloudflarestorage.com/exercises/v.mp4?X-Amz-Signature=abc'
const POSTER = 'https://exom-media.acc.r2.cloudflarestorage.com/exercises/t.webp?X-Amz-Signature=def'

const fetchMock = vi.fn<typeof fetch>()

function video(container: HTMLElement) {
  return container.querySelector('video') as HTMLVideoElement
}

async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

describe('MediaVideo (MF-ADM-4)', () => {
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

  it('switches video and poster to the fallback on a network failure, keeping the position', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const { container } = render(
      <MediaVideo src={VIDEO} poster={POSTER} controls preload="metadata" className="w-full" />
    )
    const element = video(container)
    expect(element.getAttribute('src')).toBe(VIDEO)
    element.currentTime = 42

    fireEvent.error(element)
    await flush()

    const switched = video(container)
    expect(switched.getAttribute('src')).toBe(deriveMediaFallbackUrl(VIDEO))
    expect(switched.getAttribute('poster')).toBe(deriveMediaFallbackUrl(POSTER))
    expect(switched).toHaveClass('w-full')
    expect(r2Monitor.isDown()).toBe(true)

    switched.currentTime = 0
    fireEvent.loadedMetadata(switched)
    expect(switched.currentTime).toBe(42)
  })

  it('keeps the current error when R2 answers', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }))
    const onError = vi.fn()
    const { container } = render(<MediaVideo src={VIDEO} poster={POSTER} onError={onError} />)
    fireEvent.error(video(container))
    await flush()
    expect(video(container).getAttribute('src')).toBe(VIDEO)
    expect(video(container).getAttribute('poster')).toBe(POSTER)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('opens the fallback directly while R2 is down', () => {
    r2Monitor.markDown()
    const { container } = render(<MediaVideo src={VIDEO} />)
    expect(video(container).getAttribute('src')).toBe(deriveMediaFallbackUrl(VIDEO))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not probe once the metadata loaded from R2', async () => {
    const { container } = render(<MediaVideo src={VIDEO} preload="metadata" />)
    fireEvent.loadedMetadata(video(container))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('falls back mid-playback after the metadata loaded, keeping the position', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const onError = vi.fn()
    const { container } = render(<MediaVideo src={VIDEO} controls onError={onError} />)
    fireEvent.loadedMetadata(video(container))
    video(container).currentTime = 75

    fireEvent.error(video(container))
    await flush()

    expect(video(container).getAttribute('src')).toBe(deriveMediaFallbackUrl(VIDEO))
    expect(onError).not.toHaveBeenCalled()
    video(container).currentTime = 0
    fireEvent.loadedMetadata(video(container))
    expect(video(container).currentTime).toBe(75)
  })
})
