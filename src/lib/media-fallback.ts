/**
 * Read fallback for R2 media (plan media-fallback-api, MF-D1, MF-D8, MF-D9, MF-D10).
 *
 * Photos and videos are presigned R2 URLs. When the operator blocks Cloudflare IPs the R2
 * host is unreachable, so the browser may load the same object through
 * `GET {api}/api/v1/media/r2?src=<presigned>` instead. The fallback URL only ever lives in a
 * rendered `src`: it is never stored in form state, caches or payloads (MF-D14).
 */

const R2_HOST_SUFFIX = '.r2.cloudflarestorage.com'
const DEFAULT_API_ORIGIN = 'http://localhost:3000'
const API_PREFIX = '/api/v1'

/** How long R2 is considered down after a confirmed network failure. */
export const R2_DOWN_MS = 10 * 60 * 1000
/** After the down window, a single medium probes R2; if it never resolves, another may try. */
export const R2_PROBE_LEASE_MS = 15 * 1000
/** A medium that has not loaded after this long is checked as if it had failed. */
export const MEDIA_LOAD_TIMEOUT_MS = 8 * 1000
/** Reachability probe timeout (MF-D10). */
export const R2_PROBE_TIMEOUT_MS = 6 * 1000

/**
 * API base including `/api/v1`, derived like the axios client (`lib/api.ts`), which appends the
 * prefix to `VITE_API_URL`. A value that already ends in `/api/v1` is not prefixed twice.
 */
export function resolveApiV1Base(raw: string | undefined): string {
  const origin = (raw?.trim() || DEFAULT_API_ORIGIN).replace(/\/+$/, '')
  return origin.endsWith(API_PREFIX) ? origin : `${origin}${API_PREFIX}`
}

function isR2PresignedHost(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  return host.endsWith(R2_HOST_SUFFIX) && host.length > R2_HOST_SUFFIX.length
}

/** Whether `source` is an `https` URL on an R2 host, the only targets with a fallback (MF-D8). */
export function isR2Url(source: string): boolean {
  try {
    const url = new URL(source)
    return url.protocol === 'https:' && isR2PresignedHost(url)
  } catch {
    return false
  }
}

/**
 * Fallback URL for an R2 media URL, or `null` when the URL is not eligible (MF-ADM-1): only
 * `https`, hosts under `*.r2.cloudflarestorage.com` and no userinfo.
 */
export function deriveMediaFallbackUrl(
  source: string | null | undefined,
  apiBase: string = resolveApiV1Base(import.meta.env.VITE_API_URL)
): string | null {
  if (!source) return null
  let url: URL
  try {
    url = new URL(source)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || !isR2PresignedHost(url)) {
    return null
  }
  return `${apiBase}/media/r2?src=${encodeURIComponent(source)}`
}

/** How a new medium should load: from R2, from R2 as the half-open trial, or from the fallback. */
export type R2Route = 'r2' | 'trial' | 'fallback'

export interface R2Monitor {
  /**
   * Route for a new medium. Once the down window expires the first caller is granted the
   * half-open trial (`'trial'`: it probes R2) and the rest keep using the fallback until that
   * probe resolves or its lease expires.
   */
  route(): R2Route
  /** Whether R2 is currently considered down (no trial is granted by this call). */
  isDown(): boolean
  /** A network failure reaching R2 was confirmed. */
  markDown(): void
  /**
   * A reachability probe got a response from R2. Media loads do not call this: they may come
   * from the browser cache and would make the monitor flap.
   */
  markReachable(): void
  /** Forget everything, e.g. when the fallback itself failed (the device may be offline). */
  reset(): void
}

interface R2MonitorOptions {
  now?: () => number
  downMs?: number
  probeLeaseMs?: number
}

/** In-memory, per-tab monitor (MF-D9). It is never persisted. */
export function createR2Monitor({
  now = () => Date.now(),
  downMs = R2_DOWN_MS,
  probeLeaseMs = R2_PROBE_LEASE_MS,
}: R2MonitorOptions = {}): R2Monitor {
  let downUntil: number | null = null
  let probeUntil: number | null = null

  return {
    route() {
      if (downUntil === null) return 'r2'
      const current = now()
      if (current < downUntil) return 'fallback'
      if (probeUntil !== null && current < probeUntil) return 'fallback'
      probeUntil = current + probeLeaseMs
      return 'trial'
    },
    isDown() {
      return downUntil !== null && now() < downUntil
    },
    markDown() {
      downUntil = now() + downMs
      probeUntil = null
    },
    markReachable() {
      downUntil = null
      probeUntil = null
    },
    reset() {
      downUntil = null
      probeUntil = null
    },
  }
}

/** Shared monitor for this tab. */
export const r2Monitor = createR2Monitor()

/** `'aborted'`: the caller gave up (e.g. unmounted); it says nothing about R2. */
export type R2ProbeResult = 'network' | 'reachable' | 'aborted'

interface ProbeOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * `<img>`/`<video>` do not expose the HTTP status, so reachability is probed with a `no-cors`
 * HEAD (MF-D10). Any response, even an opaque 403 for a GET signature, proves R2 is reachable;
 * a `TypeError` or no answer within the timeout means a network failure. Aborting `signal`
 * cancels the request and resolves `'aborted'`.
 */
export async function probeR2(
  url: string,
  { fetchImpl = fetch, timeoutMs = R2_PROBE_TIMEOUT_MS, signal }: ProbeOptions = {}
): Promise<R2ProbeResult> {
  if (signal?.aborted) return 'aborted'
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const deadline = new Promise<R2ProbeResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve('network')
    }, timeoutMs)
    onAbort = () => {
      controller.abort()
      resolve('aborted')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  const request = Promise.resolve()
    .then(() =>
      fetchImpl(url, {
        method: 'HEAD',
        mode: 'no-cors',
        cache: 'no-store',
        signal: controller.signal,
      })
    )
    .then(
      (): R2ProbeResult => 'reachable',
      (): R2ProbeResult => (signal?.aborted ? 'aborted' : 'network')
    )
  try {
    return await Promise.race([request, deadline])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

interface SharedProbe {
  promise: Promise<R2ProbeResult>
  controller: AbortController
  subscribers: number
}

const sharedProbes = new Map<string, SharedProbe>()

/**
 * One in-flight probe per R2 host shared by every medium, so N simultaneous failures send a
 * single HEAD. Each caller may leave with its own `signal`; the request is only aborted when
 * no caller is left.
 */
export function probeR2Shared(
  url: string,
  { signal, ...options }: ProbeOptions = {}
): Promise<R2ProbeResult> {
  if (signal?.aborted) return Promise.resolve('aborted')
  let host: string
  try {
    host = new URL(url).host
  } catch {
    return probeR2(url, { ...options, signal })
  }
  let entry = sharedProbes.get(host)
  if (!entry) {
    const controller = new AbortController()
    const created: SharedProbe = {
      controller,
      subscribers: 0,
      promise: probeR2(url, { ...options, signal: controller.signal }).finally(() => {
        if (sharedProbes.get(host) === created) sharedProbes.delete(host)
      }),
    }
    entry = created
    sharedProbes.set(host, entry)
  }
  const shared = entry
  shared.subscribers += 1
  return new Promise<R2ProbeResult>((resolve) => {
    const leave = () => {
      shared.subscribers -= 1
      if (shared.subscribers === 0) {
        if (sharedProbes.get(host) === shared) sharedProbes.delete(host)
        shared.controller.abort()
      }
      resolve('aborted')
    }
    signal?.addEventListener('abort', leave, { once: true })
    void shared.promise.then((result) => {
      signal?.removeEventListener('abort', leave)
      if (signal?.aborted) return
      shared.subscribers -= 1
      resolve(result)
    })
  })
}
