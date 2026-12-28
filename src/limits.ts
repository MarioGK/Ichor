/** Shared file upload limits for both server and browser. */

/** Largest single file for browser/server media processing (50 MiB). Must match MOST in src/media.ts. */
export const MOST = 50 * 1024 * 1024

/** Largest single attachment Ichor accepts (500 MiB, inclusive). */
export const ATTACHMENT_MAX_BYTES = 500 * 1024 * 1024

/** Size of one uploaded part (2 MiB). Small files up to this size go in a single request. */
export const PART = 2 * 1024 * 1024

/** Maximum unfinished uploads kept open per person at the same time. */
export const MAX_OPEN = 16

/** Maximum total announced bytes across one person's unfinished uploads (200 MiB). */
export const MAX_OPEN_BYTES = 200 * 1024 * 1024

/** Unfinished uploads are removed after one day without activity. */
export const OPEN_TTL_MS = 24 * 60 * 60 * 1000
