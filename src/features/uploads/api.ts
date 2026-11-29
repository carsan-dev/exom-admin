import { useMutation } from '@tanstack/react-query'
import axios from 'axios'
import { api } from '@/lib/api'
import { type ApiEnvelope, getApiErrorMessage, getApiErrorStatus, unwrapResponse } from '@/lib/api-utils'
import { isR2Url, r2Monitor } from '@/lib/media-fallback'

interface PresignedUrlResponse {
  upload_id: string
  upload_url?: string
  file_url: string
  signed_read_url?: string
}

interface UploadFileResponse {
  upload_id: string
  file_url: string
  signed_read_url?: string
}

export interface ManagedUploadCheckpoint {
  upload_id: string
  file_url: string
  signed_read_url?: string
}

export class ManagedUploadCompletionError extends Error {
  constructor(
    readonly checkpoint: ManagedUploadCheckpoint,
    readonly originalError: unknown,
  ) {
    super('Managed upload completion could not be confirmed')
    this.name = 'ManagedUploadCompletionError'
  }
}

export function isManagedUploadCompletionError(error: unknown): error is ManagedUploadCompletionError {
  return error instanceof ManagedUploadCompletionError
}

export { getApiErrorMessage }

/** Largest file the API upload proxy accepts (`POST /uploads/sessions/:id/file`). */
export const MAX_PROXY_UPLOAD_SIZE_BYTES = 95 * 1024 * 1024

/** A direct R2 PUT without upload progress for this long is treated as a network failure. */
export const R2_UPLOAD_STALL_TIMEOUT_MS = 15 * 1000

/** The R2 PUT got no HTTP answer (connection error, XHR timeout or stalled transfer). */
class R2UploadNetworkError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'R2UploadNetworkError'
  }
}

/** The proxy is saturated (503/429): the same file can be uploaded again later. */
export class ManagedUploadRetryableError extends Error {
  constructor(readonly originalError: unknown) {
    super('El servidor está ocupado con otras subidas. Inténtalo de nuevo en unos minutos.')
    this.name = 'ManagedUploadRetryableError'
  }
}

export function isManagedUploadRetryableError(error: unknown): error is ManagedUploadRetryableError {
  return error instanceof ManagedUploadRetryableError
}

/**
 * Errors raised once a network failure reaching R2 sent the upload through the proxy path of
 * its own session. Retrying them with a new session would only spend quota.
 */
const networkPathErrors = new WeakSet<object>()

function markNetworkPathError(error: unknown) {
  if (typeof error === 'object' && error !== null) networkPathErrors.add(error)
  return error
}

export function isManagedUploadNetworkError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && networkPathErrors.has(error)) return true
  // The API itself did not answer (e.g. creating the session): a lost response may already
  // have created a session, and another upload endpoint would be just as unreachable.
  return axios.isAxiosError(error) && !error.response && !axios.isCancel(error)
}

function putFileToSignedUrl(
  uploadUrl: string,
  file: File,
  contentType: string,
  onProgress?: (percent: number) => void,
) {
  return new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest()
    let settled = false
    let stallTimer: ReturnType<typeof setTimeout> | undefined

    const settle = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(stallTimer)
      if (error) reject(error)
      else resolve()
    }
    const armStallTimer = () => {
      clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        settle(new R2UploadNetworkError('R2 upload stalled'))
        request.abort()
      }, R2_UPLOAD_STALL_TIMEOUT_MS)
    }

    request.upload.onprogress = (event) => {
      // Once every byte left, a slow R2 answer is not a stalled transfer.
      if (event.lengthComputable && event.loaded >= event.total) clearTimeout(stallTimer)
      else armStallTimer()
      if (event.lengthComputable) {
        onProgress?.(Math.round((event.loaded / event.total) * 100))
      }
    }
    request.upload.onload = () => clearTimeout(stallTimer)

    request.onload = () => {
      if (request.status >= 200 && request.status < 300) {
        onProgress?.(100)
        settle()
        return
      }

      if (request.status === 0) {
        settle(new R2UploadNetworkError('R2 upload failed'))
        return
      }

      settle(new Error(`R2 upload failed with status ${request.status}`))
    }

    request.onerror = () => settle(new R2UploadNetworkError('R2 upload failed'))
    request.ontimeout = () => settle(new R2UploadNetworkError('R2 upload timed out'))
    request.onabort = () => settle(new Error('R2 upload aborted'))
    request.open('PUT', uploadUrl)
    request.setRequestHeader('Content-Type', contentType)
    armStallTimer()
    request.send(file)
  })
}

function isLocalManagedSessionUploadUrl(uploadUrl: string, uploadId: string) {
  return uploadUrl === `/uploads/sessions/${uploadId}/file`
}

async function postFileToManagedSession(
  uploadUrl: string,
  file: File,
  onProgress?: (percent: number) => void,
) {
  const formData = new FormData()
  formData.append('file', file)
  await api.post(uploadUrl, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 10 * 60 * 1000,
    onUploadProgress: (event) => {
      if (event.total) {
        onProgress?.(Math.round((event.loaded / event.total) * 100))
      }
    },
  })
  onProgress?.(100)
}

export interface ManagedUploadPayload {
  file: File
  file_key: string
  content_type: string
  purpose: 'MEAL_IMAGE' | 'EXERCISE_VIDEO' | 'EXERCISE_THUMBNAIL' | 'PROGRESS_PHOTO'
  client_operation_id?: string
  onProgress?: (percent: number) => void
}

export async function retryManagedUploadCompletion(checkpoint: ManagedUploadCheckpoint) {
  return unwrapResponse(
    await api.post<ApiEnvelope<UploadFileResponse>>(
      `/uploads/sessions/${checkpoint.upload_id}/complete`,
    ),
  )
}

export async function uploadManaged(payload: ManagedUploadPayload) {
  const sessionResponse = await api.post<ApiEnvelope<PresignedUrlResponse>>(
    '/uploads/sessions',
    {
      purpose: payload.purpose,
      content_type: payload.content_type,
      bytes: payload.file.size,
      ...(payload.client_operation_id ? { client_operation_id: payload.client_operation_id } : {}),
    },
  )
  const session = unwrapResponse(sessionResponse)
  const checkpoint: ManagedUploadCheckpoint = {
    upload_id: session.upload_id,
    file_url: session.file_url,
    signed_read_url: session.signed_read_url,
  }

  if (session.upload_url) {
    if (isLocalManagedSessionUploadUrl(session.upload_url, session.upload_id)) {
      try {
        await postFileToManagedSession(session.upload_url, payload.file, payload.onProgress)
      } catch (error) {
        // The local endpoint persists and completes the session in one request.
        // A lost response can therefore be recovered by retrying only /complete.
        throw new ManagedUploadCompletionError(checkpoint, error)
      }
    } else if (isR2Url(session.upload_url)) {
      let reachedR2 = false
      if (!r2Monitor.isDown()) {
        try {
          await putFileToSignedUrl(
            session.upload_url,
            payload.file,
            payload.content_type,
            payload.onProgress,
          )
          reachedR2 = true
        } catch (error) {
          // An HTTP answer from R2 (403, 5xx...) keeps the current error (MF-D8).
          if (!(error instanceof R2UploadNetworkError)) throw error
          r2Monitor.markDown()
        }
      }
      if (!reachedR2) {
        try {
          return await uploadThroughProxy(checkpoint, payload)
        } catch (error) {
          throw markNetworkPathError(error)
        }
      }
    } else {
      await putFileToSignedUrl(
        session.upload_url,
        payload.file,
        payload.content_type,
        payload.onProgress,
      )
    }
  }

  try {
    return await retryManagedUploadCompletion(checkpoint)
  } catch (error) {
    throw new ManagedUploadCompletionError(checkpoint, error)
  }
}

/** Machine-readable `code` of an API error body (`AllExceptionsFilter` keeps it top level). */
function getApiErrorCode(error: unknown): unknown {
  if (!axios.isAxiosError<{ code?: unknown }>(error)) return undefined
  return error.response?.data?.code
}

/**
 * R2 is unreachable: send the bytes through the API on the same session (MF-D13). The
 * session is reconciled first, because a PUT that looked lost may have reached R2.
 */
async function uploadThroughProxy(checkpoint: ManagedUploadCheckpoint, payload: ManagedUploadPayload) {
  try {
    return await retryManagedUploadCompletion(checkpoint)
  } catch (error) {
    // Only a missing object is sent through the proxy; anything else is surfaced.
    if (getApiErrorStatus(error) !== 404 || getApiErrorCode(error) !== 'UPLOAD_OBJECT_MISSING') {
      throw error
    }
  }

  if (payload.file.size > MAX_PROXY_UPLOAD_SIZE_BYTES) {
    throw new Error(
      'No se puede conectar con el almacenamiento y la subida alternativa admite como máximo 95 MB. Inténtalo de nuevo más tarde.',
    )
  }

  payload.onProgress?.(0)
  try {
    await postFileToManagedSession(
      `/uploads/sessions/${checkpoint.upload_id}/file`,
      payload.file,
      payload.onProgress,
    )
  } catch (error) {
    const status = getApiErrorStatus(error)
    if (status === 429 || (status === 503 && getApiErrorCode(error) === 'UPLOAD_PROXY_BUSY')) {
      throw new ManagedUploadRetryableError(error)
    }
    // Any other 503 (e.g. UPLOAD_TRANSFER_PENDING, UPLOAD_INSPECTION_UNAVAILABLE) or no answer:
    // the bytes may already be stored, so only /complete is left on this same session.
    if (
      status === 503 ||
      (status === undefined && axios.isAxiosError(error) && !axios.isCancel(error))
    ) {
      throw new ManagedUploadCompletionError(checkpoint, error)
    }
    throw error
  }

  try {
    return await retryManagedUploadCompletion(checkpoint)
  } catch (error) {
    throw new ManagedUploadCompletionError(checkpoint, error)
  }
}

export function usePresignedUrl() {
  return useMutation({
    mutationFn: async (payload: { file_key: string; content_type: string }) => {
      const response = await api.post<ApiEnvelope<PresignedUrlResponse>>('/uploads/presigned', payload)
      return unwrapResponse(response)
    },
  })
}

export function useDirectUploadFile() {
  return useMutation({
    mutationFn: uploadManaged,
  })
}

export function useUploadFile() {
  return useMutation({
    mutationFn: async (payload: ManagedUploadPayload) => {
      try {
        return await uploadManaged(payload)
      } catch (managedError) {
        // After a network failure the same session already went through the API proxy; a new
        // session (the legacy endpoint creates one too) would only spend the session quota.
        if (isManagedUploadNetworkError(managedError)) throw managedError
        const formData = new FormData()
        formData.append('file', payload.file)
        formData.append('file_key', payload.file_key)
        formData.append('content_type', payload.content_type)
        try {
          return unwrapResponse(
            await api.post<ApiEnvelope<UploadFileResponse>>('/uploads/file', formData, {
              headers: { 'Content-Type': 'multipart/form-data' },
              timeout: 10 * 60 * 1000,
              onUploadProgress: (event) => {
                if (event.total) {
                  payload.onProgress?.(Math.round((event.loaded / event.total) * 100))
                }
              },
            }),
          )
        } catch {
          throw managedError
        }
      }
    },
  })
}
