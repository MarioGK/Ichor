/**
 * On-demand dynamic loaders for the heavy media chunks (picture viewer, drawing surface,
 * photo preparation, video stills/sound, resumable upload), with a 20 s time limit so a
 * stalled part never hangs, plus quiet idle prefetch when not saving data.
 */

export type PictureModule = typeof import("./picture.tsx")
export type MarkModule = typeof import("./mark.tsx")
export type PhotoModule = typeof import("./photo.ts")
export type FilmModule = typeof import("./film.ts")
export type UploadModule = typeof import("./upload.ts")

const CHUNK_TIMEOUT_MS = 20_000

function dynamicImport<T>(url: string): Promise<T> {
  return import(url) as Promise<T>
}

function extractChunkUrl(load: () => Promise<unknown>): string | undefined {
  const m = load.toString().match(/import\s*\(\s*["']([^"']+)["']\s*\)/)
  const u = m?.[1]
  if (!u) return undefined
  if (u.startsWith("/")) return u
  if (u.startsWith("./")) return u.slice(1)
  return undefined
}

function makeLoader<T>(load: () => Promise<T>) {
  let cached: T | undefined
  let pending: Promise<T> | undefined
  let tries = 0
  return {
    get: () => cached,
    load(): Promise<T> {
      if (cached) return Promise.resolve(cached)
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return Promise.reject(new Error("Offline."))
      }
      if (!pending) {
        const retryUrl = tries > 0 ? extractChunkUrl(load) : undefined
        const run = retryUrl
          ? dynamicImport<T>(`${retryUrl}${retryUrl.includes("?") ? "&" : "?"}retry=${tries}`)
          : load()
        const attempt = new Promise<T>((resolve, reject) => {
          let settled = false
          const finish = (ok: boolean, val: unknown) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (pending === attempt) pending = undefined
            if (ok) {
              cached = val as T
              resolve(val as T)
            } else {
              // Never cache a failed or timed-out load; bump `tries` so "Try again" bypasses any stuck/poisoned ES module map entry.
              tries++
              reject(val)
            }
          }
          const timer = setTimeout(() => {
            finish(false, new Error("Timed out loading part."))
          }, CHUNK_TIMEOUT_MS)
          run.then(
            mod => finish(true, mod),
            err => finish(false, err),
          )
        })
        pending = attempt
      }
      return pending
    },
  }
}

const pictureLoader = makeLoader<PictureModule>(() => import("./picture.tsx"))
const markLoader = makeLoader<MarkModule>(() => import("./mark.tsx"))
const photoLoader = makeLoader<PhotoModule>(() => import("./photo.ts"))
const filmLoader = makeLoader<FilmModule>(() => import("./film.ts"))
const uploadLoader = makeLoader<UploadModule>(() => import("./upload.ts"))

export const getLoadedPicture = () => pictureLoader.get()
export const getLoadedMark = () => markLoader.get()
export const getLoadedUpload = () => uploadLoader.get()

export const loadPicture = () => pictureLoader.load()
export const loadMark = () => markLoader.load()
export const loadPhoto = () => photoLoader.load()
export const loadFilm = () => filmLoader.load()
export const loadUpload = () => uploadLoader.load()

type NetInfo = { saveData?: boolean; effectiveType?: string }

function shouldSaveData(): boolean {
  if (typeof navigator === "undefined") return true
  if (navigator.onLine === false) return true
  const conn = (navigator as Navigator & { connection?: NetInfo }).connection
  if (conn?.saveData) return true
  if (conn?.effectiveType === "slow-2g" || conn?.effectiveType === "2g") return true
  return false
}

function waitIdle(delayMs: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(() => {
      const ric = (globalThis as typeof globalThis & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      }).requestIdleCallback
      if (typeof ric === "function") ric(() => resolve(), { timeout: 4_000 })
      else resolve()
    }, delayMs)
  })
}

let prefetchStarted = false

/**
 * Quietly fetches the lazy media chunks once the page has finished loading and is idle,
 * unless the browser asks to save data or is offline. Failures are ignored silently.
 */
export function scheduleMediaPrefetch() {
  if (prefetchStarted || typeof window === "undefined") return
  prefetchStarted = true

  const run = async () => {
    await waitIdle(5_000)
    const loaders: Array<() => Promise<unknown>> = [loadUpload, loadPhoto, loadFilm, loadPicture, loadMark]
    for (const next of loaders) {
      if (shouldSaveData() || document.hidden) return
      try { await next() } catch {}
      await waitIdle(800)
    }
  }

  if (document.readyState === "complete") void run()
  else window.addEventListener("load", () => { void run() }, { once: true })
}
