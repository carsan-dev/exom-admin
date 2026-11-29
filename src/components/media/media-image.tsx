import { forwardRef, type ImgHTMLAttributes, type SyntheticEvent } from 'react'
import { useMediaFallback } from './use-media-fallback'

type MediaImageProps = ImgHTMLAttributes<HTMLImageElement>

type ImageEvent = SyntheticEvent<HTMLImageElement, Event>

const MediaImageInner = forwardRef<HTMLImageElement, MediaImageProps>(
  ({ src, onLoad, onError, ...props }, ref) => {
    const media = useMediaFallback<ImageEvent>(src, {
      // Off-screen lazy images never load; for them the `error` event is enough.
      loadTimeout: props.loading !== 'lazy',
      onFinalError: (event) => {
        if (event) onError?.(event)
      },
    })
    return (
      <img
        ref={ref}
        {...props}
        src={media.src}
        onLoad={(event) => {
          media.handleLoad()
          onLoad?.(event)
        }}
        onError={(event) => media.handleError(event)}
      />
    )
  }
)
MediaImageInner.displayName = 'MediaImageInner'

/**
 * `<img>` for media that may be served from R2. Same props and DOM as a plain `<img>`; if R2
 * is unreachable the rendered `src` switches to the API fallback. `onError` only fires once
 * the medium has definitively failed.
 */
export const MediaImage = forwardRef<HTMLImageElement, MediaImageProps>((props, ref) => (
  <MediaImageInner key={props.src ?? ''} ref={ref} {...props} />
))
MediaImage.displayName = 'MediaImage'
