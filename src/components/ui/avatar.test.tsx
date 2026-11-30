import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deriveMediaFallbackUrl, r2Monitor } from '@/lib/media-fallback'
import { Avatar, AvatarFallback, AvatarImage } from './avatar'

const R2 = 'https://exom-media.acc.r2.cloudflarestorage.com/avatars/u1.webp?X-Amz-Signature=abc'
const FALLBACK = deriveMediaFallbackUrl(R2) as string

// Radix preloads the avatar with `new window.Image()`; this fake lets the test decide the outcome.
class FakeImage extends EventTarget {
  static instances: FakeImage[] = []
  src = ''
  complete = false
  naturalWidth = 0
  referrerPolicy = ''
  crossOrigin: string | null = null
  constructor() {
    super()
    FakeImage.instances.push(this)
  }
  finish(outcome: 'load' | 'error') {
    if (outcome === 'load') {
      this.complete = true
      this.naturalWidth = 64
    }
    this.dispatchEvent(new Event(outcome))
  }
}

const fetchMock = vi.fn<typeof fetch>()
const lastImage = () => FakeImage.instances[FakeImage.instances.length - 1]

function renderAvatar(onLoadingStatusChange?: (status: string) => void) {
  return render(
    <Avatar className="h-8 w-8">
      <AvatarImage src={R2} alt="Ana" onLoadingStatusChange={onLoadingStatusChange} />
      <AvatarFallback>AN</AvatarFallback>
    </Avatar>
  )
}

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

describe('AvatarImage with the R2 fallback (MF-ADM-4)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeImage.instances = []
    vi.stubGlobal('Image', FakeImage)
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    r2Monitor.reset()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    r2Monitor.reset()
  })

  it('loads the fallback when R2 is unreachable and keeps the initials meanwhile', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const onStatus = vi.fn()
    renderAvatar(onStatus)
    const preload = lastImage() as FakeImage
    expect(preload.src).toBe(R2)

    act(() => preload.finish('error'))
    await settle()

    expect(screen.getByText('AN')).toBeInTheDocument()
    expect(onStatus).not.toHaveBeenCalledWith('error')
    const retry = lastImage() as FakeImage
    expect(retry.src).toBe(FALLBACK)
    expect(r2Monitor.isDown()).toBe(true)

    act(() => retry.finish('load'))
    const img = screen.getByRole('img', { name: 'Ana' })
    expect(img.getAttribute('src')).toBe(FALLBACK)
    expect(img).toHaveClass('aspect-square', 'h-full', 'w-full', 'object-cover')
    expect(screen.queryByText('AN')).toBeNull()
  })

  it('goes straight to the fallback while R2 is down', () => {
    r2Monitor.markDown()
    renderAvatar()
    expect((lastImage() as FakeImage).src).toBe(FALLBACK)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the initials when R2 answers (no fallback)', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }))
    const onStatus = vi.fn()
    renderAvatar(onStatus)
    act(() => (lastImage() as FakeImage).finish('error'))
    await settle()
    expect(onStatus).toHaveBeenCalledWith('error')
    expect((lastImage() as FakeImage).src).toBe(R2)
    expect(screen.getByText('AN')).toBeInTheDocument()
  })

  it('resets the monitor and keeps the initials when the fallback fails too', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const onStatus = vi.fn()
    renderAvatar(onStatus)
    act(() => (lastImage() as FakeImage).finish('error'))
    await settle()
    act(() => (lastImage() as FakeImage).finish('error'))
    await settle()
    expect(r2Monitor.isDown()).toBe(false)
    expect(onStatus).toHaveBeenCalledWith('error')
    expect(screen.getByText('AN')).toBeInTheDocument()
  })
})
