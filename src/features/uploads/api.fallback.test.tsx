import { renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { r2Monitor } from '@/lib/media-fallback'
import {
  MAX_PROXY_UPLOAD_SIZE_BYTES,
  isManagedUploadCompletionError,
  R2_UPLOAD_STALL_TIMEOUT_MS,
  isManagedUploadNetworkError,
  isManagedUploadRetryableError,
  uploadManaged,
  useUploadFile,
  type ManagedUploadPayload,
} from './api'

const R2_UPLOAD_URL = 'https://bucket.account.r2.cloudflarestorage.com/videos/a.mp4?X-Amz-Signature=sig'

type PutBehaviour = 'ok' | 'network' | 'timeout' | 'stall' | 'slow-answer' | { status: number }

class FakeUploadRequest {
  static behaviour: PutBehaviour = 'ok'
  static instances: FakeUploadRequest[] = []
  status = 0
  upload = {
    onprogress: null as ((event: ProgressEvent<EventTarget>) => void) | null,
    onload: null as (() => void) | null,
  }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  ontimeout: (() => void) | null = null
  onabort: (() => void) | null = null
  open = vi.fn()
  setRequestHeader = vi.fn()
  abort = vi.fn(() => {
    this.onabort?.()
  })
  send = vi.fn(() => {
    const behaviour = FakeUploadRequest.behaviour
    if (behaviour === 'ok') {
      this.status = 200
      this.onload?.()
    } else if (behaviour === 'network') {
      this.onerror?.()
    } else if (behaviour === 'timeout') {
      this.ontimeout?.()
    } else if (behaviour === 'slow-answer') {
      // Every byte leaves; R2 takes long to answer.
      this.upload.onprogress?.({ lengthComputable: true, loaded: 100, total: 100 } as ProgressEvent<EventTarget>)
      this.upload.onload?.()
    } else if (behaviour === 'stall') {
      // A few bytes leave, then nothing: no further progress and no answer.
      this.upload.onprogress?.({ lengthComputable: true, loaded: 10, total: 100 } as ProgressEvent<EventTarget>)
    } else {
      this.status = behaviour.status
      this.onload?.()
    }
  })

  constructor() {
    FakeUploadRequest.instances.push(this)
  }

  respond(status: number) {
    this.status = status
    this.onload?.()
  }
}

function envelope<T>(data: T) {
  return { data: { data } } as never
}

function httpError(status: number, data: Record<string, unknown> = {}) {
  const config = { headers: new AxiosHeaders() }
  const response: AxiosResponse = { data, status, statusText: String(status), headers: {}, config }
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', config, {}, response)
}

interface ApiScript {
  complete?: Array<'ok' | 'missing' | Error>
  proxy?: 'ok' | Error
}

const session = {
  upload_id: 'upload-1',
  upload_url: R2_UPLOAD_URL,
  file_url: 'https://files.test/videos/a.mp4',
}
const verified = { upload_id: 'upload-1', file_url: 'https://files.test/videos/a.mp4' }

function scriptApi({ complete = ['ok'], proxy = 'ok' }: ApiScript = {}) {
  const completions = [...complete]
  return vi.spyOn(api, 'post').mockImplementation(async (url: string) => {
    if (url === '/uploads/sessions') return envelope(session)
    if (url === '/uploads/sessions/upload-1/complete') {
      const next = completions.length > 1 ? completions.shift() : completions[0]
      if (next === 'missing') throw httpError(404, { code: 'UPLOAD_OBJECT_MISSING' })
      if (next instanceof Error) throw next
      return envelope(verified)
    }
    if (url === '/uploads/sessions/upload-1/file') {
      if (proxy instanceof Error) throw proxy
      return envelope(verified)
    }
    if (url === '/uploads/file') return envelope({ upload_id: 'legacy', file_url: 'https://files.test/legacy' })
    throw new Error(`unexpected POST ${url}`)
  })
}

function calls(post: ReturnType<typeof scriptApi>, url: string) {
  return post.mock.calls.filter(([called]) => called === url).length
}

function payload(size = 1024): ManagedUploadPayload {
  const file = new File(['x'], 'a.mp4', { type: 'video/mp4' })
  Object.defineProperty(file, 'size', { value: size })
  return { file, file_key: 'exercises/videos/a.mp4', content_type: 'video/mp4', purpose: 'EXERCISE_VIDEO' }
}

beforeEach(() => {
  FakeUploadRequest.behaviour = 'ok'
  FakeUploadRequest.instances = []
  vi.stubGlobal('XMLHttpRequest', FakeUploadRequest)
  r2Monitor.reset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  r2Monitor.reset()
})

describe('uploadManaged with the API upload fallback (MF-UP-7)', () => {
  it('a network error of the R2 PUT reconciles and proxies over the same session', async () => {
    FakeUploadRequest.behaviour = 'network'
    const post = scriptApi({ complete: ['missing', 'ok'] })

    await expect(uploadManaged(payload())).resolves.toMatchObject({ upload_id: 'upload-1' })

    expect(calls(post, '/uploads/sessions')).toBe(1)
    expect(calls(post, '/uploads/sessions/upload-1/file')).toBe(1)
    expect(calls(post, '/uploads/file')).toBe(0)
    const order = post.mock.calls.map(([url]) => url)
    expect(order).toEqual([
      '/uploads/sessions',
      '/uploads/sessions/upload-1/complete',
      '/uploads/sessions/upload-1/file',
      '/uploads/sessions/upload-1/complete',
    ])
    expect(r2Monitor.isDown()).toBe(true)
  })

  it('an XHR timeout is a network error too', async () => {
    FakeUploadRequest.behaviour = 'timeout'
    const post = scriptApi({ complete: ['missing', 'ok'] })

    await expect(uploadManaged(payload())).resolves.toMatchObject({ upload_id: 'upload-1' })
    expect(calls(post, '/uploads/sessions/upload-1/file')).toBe(1)
  })

  it('does not proxy when reconciliation finds the object already in R2', async () => {
    FakeUploadRequest.behaviour = 'network'
    const post = scriptApi({ complete: ['ok'] })

    await expect(uploadManaged(payload())).resolves.toMatchObject({ upload_id: 'upload-1' })
    expect(calls(post, '/uploads/sessions')).toBe(1)
    expect(calls(post, '/uploads/sessions/upload-1/complete')).toBe(1)
    expect(calls(post, '/uploads/sessions/upload-1/file')).toBe(0)
  })

  it.each([403, 500])('an HTTP %i from the R2 PUT never uses the proxy', async (status) => {
    FakeUploadRequest.behaviour = { status }
    const post = scriptApi()

    await expect(uploadManaged(payload())).rejects.toThrow(`R2 upload failed with status ${status}`)
    expect(calls(post, '/uploads/sessions/upload-1/complete')).toBe(0)
    expect(calls(post, '/uploads/sessions/upload-1/file')).toBe(0)
    expect(r2Monitor.isDown()).toBe(false)
  })

  it('rejects with a clear error above the proxy limit when the object is missing', async () => {
    FakeUploadRequest.behaviour = 'network'
    const post = scriptApi({ complete: ['missing'] })

    const failure = await uploadManaged(payload(MAX_PROXY_UPLOAD_SIZE_BYTES + 1)).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toMatch(/95 MB/)
    expect(isManagedUploadNetworkError(failure)).toBe(true)
    expect(calls(post, '/uploads/sessions/upload-1/file')).toBe(0)
    expect(calls(post, '/uploads/sessions')).toBe(1)
  })

  it('15 s without upload progress counts as a network error and proxies', async () => {
    vi.useFakeTimers()
    FakeUploadRequest.behaviour = 'stall'
    const post = scriptApi({ complete: ['missing', 'ok'] })

    const upload = uploadManaged(payload())
    await vi.advanceTimersByTimeAsync(R2_UPLOAD_STALL_TIMEOUT_MS - 1)
    expect(calls(post, '/uploads/sessions/upload-1/file')).toBe(0)
    await vi.advanceTimersByTimeAsync(1)

    await expect(upload).resolves.toMatchObject({ upload_id: 'upload-1' })
    expect(R2_UPLOAD_STALL_TIMEOUT_MS).toBe(15_000)
    expect(FakeUploadRequest.instances[0].abort).toHaveBeenCalled()
    expect(calls(post, '/uploads/sessions')).toBe(1)
    expect(calls(post, '/uploads/sessions/upload-1/file')).toBe(1)
  })

  it('goes straight to the proxy while R2 is down', async () => {
    r2Monitor.markDown()
    const post = scriptApi({ complete: ['missing', 'ok'] })

    await expect(uploadManaged(payload())).resolves.toMatchObject({ upload_id: 'upload-1' })
    expect(FakeUploadRequest.instances).toHaveLength(0)
    expect(calls(post, '/uploads/sessions/upload-1/file')).toBe(1)
  })

  it('a 404 other than UPLOAD_OBJECT_MISSING from reconciliation is surfaced without proxy', async () => {
    FakeUploadRequest.behaviour = 'network'
    const notFound = httpError(404, { message: 'Sesión de subida no encontrada' })
    const post = scriptApi({ complete: [notFound] })

    await expect(uploadManaged(payload())).rejects.toBe(notFound)
    expect(calls(post, '/uploads/sessions/upload-1/file')).toBe(0)
  })

  it.each(['UPLOAD_TRANSFER_PENDING', 'UPLOAD_INSPECTION_UNAVAILABLE'])(
    'a 503 %s from the proxy keeps the session for a completion retry',
    async (code) => {
      FakeUploadRequest.behaviour = 'network'
      scriptApi({ complete: ['missing'], proxy: httpError(503, { code }) })

      const failure = await uploadManaged(payload()).catch((error: unknown) => error)

      expect(isManagedUploadCompletionError(failure)).toBe(true)
      expect(isManagedUploadRetryableError(failure)).toBe(false)
      if (!isManagedUploadCompletionError(failure)) throw new Error('Expected completion checkpoint')
      expect(failure.checkpoint.upload_id).toBe('upload-1')
    },
  )

  it('a slow R2 answer after the last byte is not a network failure', async () => {
    vi.useFakeTimers()
    FakeUploadRequest.behaviour = 'slow-answer'
    const post = scriptApi({ complete: ['ok'] })

    const upload = uploadManaged(payload())
    await vi.advanceTimersByTimeAsync(R2_UPLOAD_STALL_TIMEOUT_MS * 2)
    expect(FakeUploadRequest.instances[0].abort).not.toHaveBeenCalled()
    FakeUploadRequest.instances[0].respond(200)

    await expect(upload).resolves.toMatchObject({ upload_id: 'upload-1' })
    expect(r2Monitor.isDown()).toBe(false)
    expect(calls(post, '/uploads/sessions/upload-1/file')).toBe(0)
  })

  it.each([
    [503, { code: 'UPLOAD_PROXY_BUSY' }],
    [429, { message: 'busy' }],
  ])('a %i busy answer from the proxy is a retryable error', async (status, body) => {
    FakeUploadRequest.behaviour = 'network'
    scriptApi({ complete: ['missing'], proxy: httpError(status, body) })

    const failure = await uploadManaged(payload()).catch((error: unknown) => error)

    expect(isManagedUploadRetryableError(failure)).toBe(true)
    expect(isManagedUploadNetworkError(failure)).toBe(true)
    expect((failure as Error).message).toMatch(/inténtalo de nuevo/i)
  })
})

describe('useUploadFile', () => {
  function setup() {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    return renderHook(() => useUploadFile(), { wrapper })
  }

  it('creates no extra sessions after a network failure', async () => {
    FakeUploadRequest.behaviour = 'network'
    const post = scriptApi({ complete: ['missing'], proxy: httpError(503, { code: 'UPLOAD_PROXY_BUSY' }) })
    const { result } = setup()

    await expect(result.current.mutateAsync(payload())).rejects.toSatisfy(isManagedUploadRetryableError)
    expect(calls(post, '/uploads/sessions')).toBe(1)
    expect(calls(post, '/uploads/file')).toBe(0)
  })

  it('keeps the legacy upload fallback for non-network failures', async () => {
    FakeUploadRequest.behaviour = { status: 403 }
    const post = scriptApi()
    const { result } = setup()

    await expect(result.current.mutateAsync(payload())).resolves.toMatchObject({ upload_id: 'legacy' })
    expect(calls(post, '/uploads/file')).toBe(1)
  })
})
