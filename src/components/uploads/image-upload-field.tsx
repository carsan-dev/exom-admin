import { useEffect, useRef, useState } from 'react'
import imageCompression from 'browser-image-compression'
import { Image, Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  getApiErrorMessage,
  isManagedUploadCompletionError,
  type ManagedUploadCheckpoint,
  retryManagedUploadCompletion,
  useDirectUploadFile,
  useUploadFile,
} from '@/features/uploads/api'
import { MediaImage } from '@/components/media/media-image'

interface ImageUploadFieldProps {
  value: string
  onChange: (url: string, uploadId?: string) => void
  fileKeyPrefix: string
  purpose: 'MEAL_IMAGE' | 'EXERCISE_THUMBNAIL' | 'PROGRESS_PHOTO'
  label?: string
  disabled?: boolean
  onUploadingChange?: (isUploading: boolean) => void
  previewOverrideUrl?: string | null
  managedOnly?: boolean
  managedUploadOperationId?: string
}

const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const MAX_SIZE_BYTES = 10 * 1024 * 1024 // 10 MB (pre-compression limit)

const COMPRESSION_OPTIONS = {
  maxSizeMB: 1,
  maxWidthOrHeight: 1200,
  useWebWorker: false,
  fileType: 'image/webp' as const,
}

function getExtension(filename: string) {
  return filename.split('.').pop()?.toLowerCase() ?? 'jpg'
}

export function ImageUploadField({
  value,
  onChange,
  fileKeyPrefix,
  purpose,
  label = 'Imagen',
  disabled = false,
  onUploadingChange,
  previewOverrideUrl,
  managedOnly = false,
  managedUploadOperationId,
}: ImageUploadFieldProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const uploadingChangeRef = useRef(onUploadingChange)
  const [progress, setProgress] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [completionCheckpoint, setCompletionCheckpoint] = useState<ManagedUploadCheckpoint | null>(null)
  const managedUploadFile = useDirectUploadFile()
  const fallbackUploadFile = useUploadFile()
  const uploadFile = managedOnly ? managedUploadFile : fallbackUploadFile

  const isUploading = progress !== null || uploadFile.isPending

  useEffect(() => {
    uploadingChangeRef.current = onUploadingChange
  }, [onUploadingChange])

  useEffect(() => {
    uploadingChangeRef.current?.(isUploading)
  }, [isUploading])

  useEffect(() => {
    return () => {
      uploadingChangeRef.current?.(false)
      if (previewUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(previewUrl)
      }
    }
  }, [previewUrl])

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''

    if (!file) return

    if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
      setError('Formato no válido. Acepta: JPG, PNG, WebP')
      return
    }

    if (file.size > MAX_SIZE_BYTES) {
      setError('La imagen supera el límite de 10 MB')
      return
    }

    setError(null)
    setProgress(0)
    let compressed: File | null = null

    try {
      compressed = await imageCompression(file, COMPRESSION_OPTIONS)
      const ext = compressed.type === 'image/webp' ? 'webp' : getExtension(file.name)
      const uuid = crypto.randomUUID()
      const fileKey = `${fileKeyPrefix}/${uuid}.${ext}`

      const { upload_id, file_url, signed_read_url } = await uploadFile.mutateAsync({
        file: compressed,
        file_key: fileKey,
        content_type: compressed.type,
        purpose,
        ...(managedUploadOperationId ? { client_operation_id: managedUploadOperationId } : {}),
        onProgress: setProgress,
      })

      setPreviewUrl(signed_read_url ?? URL.createObjectURL(compressed))
      setCompletionCheckpoint(null)
      onChange(file_url, upload_id)
      setProgress(null)
    } catch (err) {
      if (managedOnly && isManagedUploadCompletionError(err)) {
        setCompletionCheckpoint(err.checkpoint)
        setPreviewUrl(
          err.checkpoint.signed_read_url ?? (compressed ? URL.createObjectURL(compressed) : null),
        )
        setError('La imagen se subió, pero no se confirmó. Reintenta la confirmación sin subirla otra vez.')
      } else {
        setError(getApiErrorMessage(err, 'No se ha podido subir la imagen'))
      }
      setProgress(null)
    }
  }

  const handleRetryCompletion = async () => {
    if (!completionCheckpoint) return

    setError(null)
    setProgress(100)
    try {
      const { upload_id, file_url, signed_read_url } = await retryManagedUploadCompletion(completionCheckpoint)
      setPreviewUrl(signed_read_url ?? completionCheckpoint.signed_read_url ?? previewUrl)
      setCompletionCheckpoint(null)
      onChange(file_url, upload_id)
    } catch (err) {
      setError(getApiErrorMessage(err, 'No se ha podido confirmar la imagen subida'))
    } finally {
      setProgress(null)
    }
  }

  const handleClear = () => {
    onChange('')
    setError(null)
    setProgress(null)
    setPreviewUrl(null)
    setCompletionCheckpoint(null)
  }

  return (
    <div className="space-y-2">
      <p className="text-sm font-medium leading-none">{label}</p>

      {value ? (
        <div className="min-w-0 space-y-2">
          <div className="relative min-w-0 overflow-hidden rounded-lg border border-border/60 bg-muted">
            <MediaImage
              src={previewUrl ?? previewOverrideUrl ?? value}
              alt={label}
              className="aspect-video max-h-56 w-full object-cover"
            />
          </div>
          <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
            <p className="min-w-0 flex-1 break-all text-xs text-muted-foreground sm:truncate sm:break-normal">{value}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleClear}
              disabled={disabled || isUploading}
              className="self-start sm:self-center"
            >
              <X aria-hidden="true" className="h-3 w-3" />
              Quitar
            </Button>
          </div>
        </div>
      ) : completionCheckpoint ? (
        <div className="space-y-2 rounded-lg border border-status-warning/40 bg-status-warning/5 p-4">
          {previewUrl && <img src={previewUrl} alt={`${label} pendiente de confirmación`} className="aspect-video max-h-56 w-full rounded object-cover" />}
          <p className="text-sm text-muted-foreground">La transferencia terminó, pero falta confirmar la misma subida.</p>
          <Button type="button" variant="outline" onClick={() => void handleRetryCompletion()} disabled={isUploading}>
            Reintentar confirmación
          </Button>
        </div>
      ) : isUploading ? (
        <div className="space-y-2 rounded-lg border border-border/60 bg-muted/50 p-4">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Image aria-hidden="true" className="h-4 w-4 animate-pulse text-accent-text" />
            <span>Subiendo imagen... {progress ?? 0}%</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-border">
            <div
              className="h-full bg-brand-primary transition-all duration-200"
              style={{ width: `${progress ?? 0}%` }}
            />
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={disabled}
          className="flex w-full cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed border-border/70 bg-muted/30 px-4 py-5 text-center transition-colors hover:border-brand-primary/50 hover:bg-brand-soft/5 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Upload aria-hidden="true" className="h-6 w-6 text-muted-foreground" />
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">Seleccionar imagen</p>
            <p className="text-xs text-muted-foreground">JPG, PNG o WebP · Máx. 10 MB (se comprime automáticamente)</p>
          </div>
        </button>
      )}

      {error && (
        <p className="text-xs text-status-error">{error}</p>
      )}

      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="hidden"
        onChange={handleFileChange}
        disabled={disabled || isUploading}
      />
    </div>
  )
}
