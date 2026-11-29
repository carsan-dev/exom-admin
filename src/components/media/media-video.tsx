import {
  forwardRef,
  useCallback,
  useRef,
  type SyntheticEvent,
  type VideoHTMLAttributes,
} from 'react'
import { deriveMediaFallbackUrl } from '@/lib/media-fallback'
import { useMediaFallback } from './use-media-fallback'

type MediaVideoProps = VideoHTMLAttributes<HTMLVideoElement>

type VideoEvent = SyntheticEvent<HTMLVideoElement, Event>

interface PlaybackPosition {
  time: number
  playing: boolean
}

const MediaVideoInner = forwardRef<HTMLVideoElement, MediaVideoProps>(
  ({ src, poster, onLoadedMetadata, onError, ...props }, forwardedRef) => {
    const element = useRef<HTMLVideoElement | null>(null)
    const resumeAt = useRef<PlaybackPosition | null>(null)
    const setRef = useCallback(
      (node: HTMLVideoElement | null) => {
        element.current = node
        if (typeof forwardedRef === 'function') forwardedRef(node)
        else if (forwardedRef) forwardedRef.current = node
      },
      [forwardedRef]
    )
    const media = useMediaFallback<VideoEvent>(src, {
      onFinalError: (event) => {
        if (event) onError?.(event)
      },
      onBeforeFallback: () => {
        const video = element.current
        if (video && video.currentTime > 0) {
          resumeAt.current = { time: video.currentTime, playing: !video.paused }
        }
      },
    })
    // The poster is usually an R2 URL too: follow the video onto the fallback.
    const renderedPoster = media.isFallback ? (deriveMediaFallbackUrl(poster) ?? poster) : poster

    return (
      <video
        ref={setRef}
        {...props}
        src={media.src}
        poster={renderedPoster}
        onLoadedMetadata={(event) => {
          media.handleLoad()
          const position = resumeAt.current
          if (position) {
            resumeAt.current = null
            event.currentTarget.currentTime = position.time
            if (position.playing) void event.currentTarget.play()?.catch(() => undefined)
          }
          onLoadedMetadata?.(event)
        }}
        onError={(event) => media.handleError(event)}
      />
    )
  }
)
MediaVideoInner.displayName = 'MediaVideoInner'

/**
 * `<video>` for media that may be served from R2. Same props and DOM as a plain `<video>`; if
 * R2 is unreachable the rendered `src` (and poster) switch to the API fallback, keeping the
 * playback position. `onError` only fires once the medium has definitively failed.
 */
export const MediaVideo = forwardRef<HTMLVideoElement, MediaVideoProps>((props, ref) => (
  <MediaVideoInner key={props.src ?? ''} ref={ref} {...props} />
))
MediaVideo.displayName = 'MediaVideo'
