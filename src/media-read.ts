/** Bounded reads for media metadata and objects. A slow or refused storage read is retryable, never a missing file. */
export const MEDIA_LOOKUP_TIMEOUT_MS = 1_500
export const MEDIA_FILES_TIMEOUT_MS = 2_000
export const MEDIA_FILES_PROGRESS_TIMEOUT_MS = 5_000
export const MEDIA_RETRY_AFTER_SECONDS = 1

export const mediaLookupRead = {
  timeoutMs: MEDIA_LOOKUP_TIMEOUT_MS,
  maxAttempts: 1,
  cache: "no-store",
  headers: {},
} as const

export const mediaFilesRead = {
  timeoutMs: MEDIA_FILES_TIMEOUT_MS,
  progressTimeoutMs: MEDIA_FILES_PROGRESS_TIMEOUT_MS,
  maxAttempts: 3,
} as const

export const mediaBucketRead = {
  timeoutMs: MEDIA_FILES_TIMEOUT_MS,
  maxAttempts: 1,
} as const

/** No provider details, object id or raw error text leaves the media route. */
export class MediaUnavailable extends Error {
  constructor() { super("This file is not available right now. Try again.") }
}

export const mediaUnavailable = () => Response.json(
  { wrong: "This file is not available right now. Try again.", retry: MEDIA_RETRY_AFTER_SECONDS },
  { status: 503, headers: { "retry-after": String(MEDIA_RETRY_AFTER_SECONDS) } },
)
