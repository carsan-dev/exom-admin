import * as React from 'react'
import * as AvatarPrimitive from '@radix-ui/react-avatar'
import { cn } from '@/lib/utils'
import { useMediaFallback } from '@/components/media/use-media-fallback'

const Avatar = React.forwardRef<
  React.ComponentRef<typeof AvatarPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Root>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Root
    ref={ref}
    className={cn('relative flex h-10 w-10 shrink-0 overflow-hidden rounded-full', className)}
    {...props}
  />
))
Avatar.displayName = AvatarPrimitive.Root.displayName

type AvatarImageProps = React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Image>
type AvatarImageElement = React.ComponentRef<typeof AvatarPrimitive.Image>

const AvatarImageInner = React.forwardRef<AvatarImageElement, AvatarImageProps>(
  ({ className, src, onLoadingStatusChange, ...props }, ref) => {
    // Avatars are presigned R2 URLs: fall back to the API when R2 is unreachable. The initials
    // stay visible while it is decided, and an error is only reported once it is definitive.
    const media = useMediaFallback<undefined>(src, {
      onFinalError: () => onLoadingStatusChange?.('error'),
    })
    return (
      <AvatarPrimitive.Image
        ref={ref}
        className={cn('aspect-square h-full w-full object-cover', className)}
        {...props}
        src={media.src}
        onLoadingStatusChange={(status) => {
          if (status === 'error') {
            media.handleError()
            return
          }
          if (status === 'loaded') media.handleLoad()
          onLoadingStatusChange?.(status)
        }}
      />
    )
  }
)
AvatarImageInner.displayName = 'AvatarImageInner'

const AvatarImage = React.forwardRef<AvatarImageElement, AvatarImageProps>((props, ref) => (
  <AvatarImageInner key={props.src ?? ''} ref={ref} {...props} />
))
AvatarImage.displayName = AvatarPrimitive.Image.displayName

const AvatarFallback = React.forwardRef<
  React.ComponentRef<typeof AvatarPrimitive.Fallback>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Fallback>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Fallback
    ref={ref}
    className={cn(
      'flex h-full w-full items-center justify-center rounded-full bg-secondary text-foreground-secondary text-sm font-semibold uppercase tracking-[0.02em] leading-none select-none',
      className
    )}
    {...props}
  />
))
AvatarFallback.displayName = AvatarPrimitive.Fallback.displayName

export { Avatar, AvatarImage, AvatarFallback }
