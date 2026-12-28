/** Shared file upload limits for both server and browser. */

/** Direct uploads and browser/server media processing (50 MiB). */
export const MOST = 50 * 1024 * 1024

/** Maximum attachment size through the resumable protocol (500 MiB, inclusive). */
export const ATTACHMENT_MAX_BYTES = 524288000

/** Size of one uploaded part (2 MiB). Small files up to this size go in a single request. */
export const PART = 2 * 1024 * 1024

/** Maximum unfinished uploads kept open per person at the same time. */
export const MAX_OPEN = 16

/** Maximum total announced bytes across one person's unfinished uploads (500 MiB). */
export const MAX_OPEN_BYTES = ATTACHMENT_MAX_BYTES

/** Unfinished uploads are removed after one day without activity. */
export const OPEN_TTL_MS = 24 * 60 * 60 * 1000
