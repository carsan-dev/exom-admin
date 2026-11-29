import { useCallback, useEffect, useRef, useState } from 'react'
import {
  MEDIA_LOAD_TIMEOUT_MS,
  deriveMediaFallbackUrl,
  probeR2Shared,
  r2Monitor,
  type R2ProbeResult,
  type R2Route,
} from '@/lib/media-fallback'

type Phase = 'primary' | 'fallback' | 'failed-primary' | 'failed-fallback'

interface UseMediaFallbackOptions<E> {
  /** Called once the medium has definitively failed (R2 reachable, or the fallback failed). */
  onFinalError?: (event: E | undefined) => void
  /** Called right before `src` switches to the fallback (e.g. to keep the video position). */
  onBeforeFallback?: () => void
  /**
   * Probe R2 if the medium has not loaded after `MEDIA_LOAD_TIMEOUT_MS`. Disable it for lazy
   * images: off-screen they never load, and the `error` event is enough for them.
   */
  loadTimeout?: boolean
}

export interface MediaFallbackState<E> {
  /** The `src` to render: the original URL, or its fallback while R2 is unreachable. */
  src: string | undefined
  isFallback: boolean
  handleLoad: () => void
  handleError: (event?: E) => void
}

/**
 * Chooses between R2 and the API fallback for one medium (MF-D8, MF-D9, MF-D10). The caller
 * must remount it (`key`) when the source changes. Only the rendered `src` changes; the source
 * value owned by forms and caches is never replaced.
 */
export function useMediaFallback<E = unknown>(
  source: string | undefined,
  { onFinalError, onBeforeFallback, loadTimeout = true }: UseMediaFallbackOptions<E> = {}
): MediaFallbackState<E> {
  const [fallbackUrl] = useState(() => deriveMediaFallbackUrl(source))
  const [initialRoute] = useState<R2Route>(() => (fallbackUrl === null ? 'r2' : r2Monitor.route()))
  const [phase, setPhase] = useState<Phase>(initialRoute === 'fallback' ? 'fallback' : 'primary')
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const mounted = useRef(false)
  const abort = useRef<AbortController | null>(null)
  const probing = useRef(false)
  const trial = useRef(initialRoute === 'trial')
  // Loaded from R2 at least once since the last error: a pending timer probe is moot.
  const settled = useRef(false)
  const pendingError = useRef<{ event: E | undefined } | null>(null)
  const callbacks = useRef({ onFinalError, onBeforeFallback })
  callbacks.current = { onFinalError, onBeforeFallback }

  const switchToFallback = useCallback(() => {
    callbacks.current.onBeforeFallback?.()
    phaseRef.current = 'fallback'
    setPhase('fallback')
  }, [])

  const fail = useCallback((event: E | undefined) => {
    const failed: Phase = phaseRef.current === 'fallback' ? 'failed-fallback' : 'failed-primary'
    phaseRef.current = failed
    setPhase(failed)
    callbacks.current.onFinalError?.(event)
  }, [])

  const onProbeResult = useCallback(
    (result: R2ProbeResult) => {
      // An aborted probe belongs to an unmounted (or remounted) instance: nothing to update.
      if (result === 'aborted' || !mounted.current) return
      probing.current = false
      const wasTrial = trial.current
      trial.current = false
      if (phaseRef.current !== 'primary') return
      if (result === 'network') {
        // A timer probe that lost the race against a load says nothing; the half-open trial
        // and probes after an error do.
        if (settled.current && !wasTrial) return
        r2Monitor.markDown()
        if (!settled.current) switchToFallback()
        return
      }
      r2Monitor.markReachable()
      const error = pendingError.current
      if (error) fail(error.event)
    },
    [fail, switchToFallback]
  )

  const checkR2 = useCallback(() => {
    if (source === undefined || probing.current) return
    probing.current = true
    void probeR2Shared(source, { signal: abort.current?.signal }).then(onProbeResult)
  }, [onProbeResult, source])

  useEffect(() => {
    const controller = new AbortController()
    abort.current = controller
    mounted.current = true
    // Half-open: this medium was chosen to check whether R2 is back.
    if (trial.current && phaseRef.current === 'primary') checkR2()
    return () => {
      mounted.current = false
      probing.current = false
      controller.abort()
    }
  }, [checkR2])

  useEffect(() => {
    if (fallbackUrl === null || phase !== 'primary' || !loadTimeout) return
    const timer = setTimeout(() => {
      if (settled.current) return
      if (r2Monitor.isDown()) switchToFallback()
      else checkR2()
    }, MEDIA_LOAD_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [checkR2, fallbackUrl, loadTimeout, phase, switchToFallback])

  const handleLoad = useCallback(() => {
    // Deliberately not `markReachable()`: the load may come from the browser cache.
    if (phaseRef.current === 'primary') settled.current = true
  }, [])

  const handleError = useCallback(
    (event?: E) => {
      if (fallbackUrl === null) {
        callbacks.current.onFinalError?.(event)
        return
      }
      if (phaseRef.current === 'primary') {
        // An error after a load (e.g. the network drops mid-playback) must still be checked.
        settled.current = false
        pendingError.current = { event }
        if (r2Monitor.isDown()) switchToFallback()
        else checkR2()
        return
      }
      if (phaseRef.current === 'fallback') {
        // The fallback failed too: maybe the device itself is offline. Do not keep every
        // medium on the API for the rest of the window (lesson (a) of F2).
        r2Monitor.reset()
        fail(event)
      }
    },
    [checkR2, fail, fallbackUrl, switchToFallback]
  )

  const isFallback = fallbackUrl !== null && (phase === 'fallback' || phase === 'failed-fallback')
  return {
    src: isFallback ? fallbackUrl : source,
    isFallback,
    handleLoad,
    handleError,
  }
}
