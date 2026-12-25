/** Resumable browser uploads with real byte progress, offline recovery, server-restart survival and cancel. */
import { MOST, PART } from "../limits.ts"
import type { Media } from "../types.ts"

export type Uploaded = Media & { text?: string }

export type UploadTarget = {
  project?: string
  room?: string
  name?: string
}

export type UploadState =
  | { state: "up"; sent: number; total: number }
  | { state: "wait"; sent: number; total: number; why?: string }
  | { state: "storing"; sent: number; total: number }
  | { state: "done"; media: Uploaded; sent: number; total: number }
  | { state: "failed"; why: string; retry: boolean; sent: number; total: number }

export type UploadOptions = {
  onState?: (s: UploadState) => void
  /** URL prefix for tests (default ""). */
  base?: string
  /** Override part size in tests (clamped to PART). */
  partSize?: number
  /** Abort a stalled part after this many ms without progress (default 30_000). */
  stallMs?: number
  /** Give up after this many ms without forward progress (default 5 * 60_000). */
  maxWaitMs?: number
  /** Initial retry delay in ms (default 500). */
  retryBaseMs?: number
  /** Maximum retry delay in ms (default 15_000). */
  retryMaxMs?: number
  /** Force multi-part protocol even for small files (for tests). */
  chunked?: boolean
}

export type UploadHandle = {
  stop(): void
  done: Promise<Uploaded>
}

export class UploadError extends Error {
  readonly retry: boolean
  readonly cancelled: boolean
  constructor(message: string, opts: { retry: boolean; cancelled?: boolean }) {
    super(message)
    this.name = "UploadError"
    this.retry = opts.retry
    this.cancelled = !!opts.cancelled
  }
}

class ReadError extends Error {}

let inFlight = 0
/** True while at least one upload is active (for live.ts `holds` so reloads wait). */
export const active = () => inFlight > 0

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|3gp)$/i
const AUDIO_EXT = /\.(mp3|m4a|wav|ogg|opus|flac|aac|weba)$/i
const IMAGE_OR_DOC_EXT = /\.(png|jpe?g|gif|webp|avif|heic|heif|pdf|txt|md)$/i

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  if (bytes > MOST && mb < 50.5) return `${(Math.ceil(mb * 10) / 10).toFixed(1)} MB`
  return mb >= 10 || Math.abs(mb - Math.round(mb)) < 0.05 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`
}

/** Plain pre-upload refusal for files larger than MOST. */
export function tooLargeMessage(bytes: number, type = "", name = ""): string {
  const limit = formatMb(MOST)
  const actual = formatMb(bytes)
  let tip = "Shorten the video or send a smaller one."
  if (type.startsWith("audio/") || (!type && AUDIO_EXT.test(name))) {
    tip = "Shorten the recording or send a smaller one."
  } else if (
    type.startsWith("image/") ||
    type === "application/pdf" ||
    type.startsWith("text/") ||
    (!type && IMAGE_OR_DOC_EXT.test(name) && !VIDEO_EXT.test(name))
  ) {
    tip = "Send a smaller file."
  }
  return `This file is ${actual}. Ichor takes at most ${limit}. ${tip}`
}

function randomToken(): string {
  const buf = new Uint8Array(18)
  crypto.getRandomValues(buf)
  let out = ""
  for (const b of buf) out += b.toString(16).padStart(2, "0")
  return out
}

const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false

function parseRetryAfter(raw: string | null): number | undefined {
  if (!raw) return undefined
  const n = Number(raw.trim())
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function parseJson(text: string): Record<string, unknown> | undefined {
  if (!text) return undefined
  try {
    const v = JSON.parse(text)
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function deniedMessage(status: number, serverWrong: string | undefined, target: UploadTarget): string {
  if (status === 401) return "You are signed out. Sign in again and send the file again."
  if (target.room) {
    if (serverWrong === "There is no such room.") {
      return "You are no longer in this room. Ask the owner for a new invitation, or remove this file."
    }
    return serverWrong || "You cannot send files to this room."
  }
  return serverWrong || "You cannot send files here."
}

type NetResult =
  | { kind: "http"; status: number; data?: Record<string, unknown>; retryAfter?: number }
  | { kind: "network" }
  | { kind: "stall" }
  | { kind: "cancelled" }

/** Sends one file with real byte progress, automatic resume after disconnects or server restarts, and cancel. */
export function send(file: Blob, target: UploadTarget, opts: UploadOptions = {}): UploadHandle {
  const name = target.name || (file instanceof File && file.name ? file.name : "file")
  const type = file.type || "application/octet-stream"
  const total = file.size
  const emit = (s: UploadState) => { try { opts.onState?.(s) } catch {} }

  // Refuse oversized and empty files before sending a single byte.
  if (total > MOST) {
    const why = tooLargeMessage(total, file.type, name)
    emit({ state: "failed", why, retry: false, sent: 0, total })
    return { stop() {}, done: Promise.reject(new UploadError(why, { retry: false })) }
  }
  if (total === 0) {
    const why = "That file is empty."
    emit({ state: "failed", why, retry: false, sent: 0, total: 0 })
    return { stop() {}, done: Promise.reject(new UploadError(why, { retry: false })) }
  }

  const base = (opts.base ?? "").replace(/\/+$/, "")
  const partSize = Math.max(1, Math.min(PART, Math.floor(opts.partSize ?? PART)))
  const stallMs = Math.max(50, opts.stallMs ?? 30_000)
  const maxWaitMs = Math.max(100, opts.maxWaitMs ?? 5 * 60_000)
  const retryBaseMs = Math.max(10, opts.retryBaseMs ?? 500)
  const retryMaxMs = Math.max(retryBaseMs, opts.retryMaxMs ?? 15_000)
  const initialModified = file instanceof File ? file.lastModified : undefined

  let stopped = false
  let finished = false
  let key: string | undefined
  let cancelActive: (() => void) | undefined
  let shown = 0

  const whereParams = (): URLSearchParams => {
    const p = new URLSearchParams()
    p.set("name", name)
    p.set("size", String(total))
    p.set("type", type)
    if (target.room !== undefined) p.set("room", target.room)
    if (target.project !== undefined) p.set("project", target.project)
    return p
  }

  const notifyServerDelete = (k: string) => {
    try {
      void fetch(`${base}/media/up/${encodeURIComponent(k)}`, { method: "DELETE", keepalive: true }).catch(() => {})
    } catch {}
  }

  const stop = () => {
    if (stopped) return
    stopped = true
    cancelActive?.()
    cancelActive = undefined
    if (key && !finished) {
      const k = key
      key = undefined
      notifyServerDelete(k)
    }
  }

  async function readSlice(start: number, end: number): Promise<Blob> {
    if (file.size !== total || (initialModified !== undefined && file instanceof File && file.lastModified !== initialModified)) {
      throw new ReadError("This file changed while it was going up. Pick it again.")
    }
    const expected = end - start
    const slice = file.slice(start, end)
    try {
      // Probe start and end byte so revoked or truncated phone files fail cleanly without copying megabytes into JS RAM.
      if (typeof slice.slice === "function" && expected > 16) {
        const head = await slice.slice(0, 1).arrayBuffer()
        const tail = await slice.slice(expected - 1, expected).arrayBuffer()
        if (head.byteLength !== 1 || tail.byteLength !== 1) {
          throw new ReadError("This file changed while it was going up. Pick it again.")
        }
      } else {
        const buf = await slice.arrayBuffer()
        if (buf.byteLength !== expected) {
          throw new ReadError("This file changed while it was going up. Pick it again.")
        }
      }
    } catch (e) {
      if (e instanceof ReadError) throw e
      throw new ReadError("The browser can no longer read this file. Pick it again.")
    }
    return slice
  }

  function requestJson(method: string, url: string, timeoutMs: number): Promise<NetResult> {
    if (stopped) return Promise.resolve({ kind: "cancelled" })
    const ac = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; ac.abort() }, timeoutMs)
    cancelActive = () => { clearTimeout(timer); ac.abort() }
    return fetch(url, { method, signal: ac.signal })
      .then(async res => {
        clearTimeout(timer)
        cancelActive = undefined
        if (stopped) return { kind: "cancelled" } as const
        const text = await res.text().catch(() => "")
        return {
          kind: "http" as const,
          status: res.status,
          data: parseJson(text),
          retryAfter: parseRetryAfter(res.headers.get("retry-after")),
        }
      })
      .catch(() => {
        clearTimeout(timer)
        cancelActive = undefined
        if (stopped) return { kind: "cancelled" } as const
        return { kind: timedOut ? "stall" : "network" } as const
      })
  }

  function uploadBody(
    method: "POST" | "PUT",
    url: string,
    body: Blob,
    contentType: string,
    responseTimeoutMs: number,
    onProgress: (loaded: number) => void,
    onUploaded?: () => void,
  ): Promise<NetResult> {
    if (stopped) return Promise.resolve({ kind: "cancelled" })
    return new Promise(resolve => {
      const xhr = new XMLHttpRequest()
      let settled = false
      let lastLoaded = 0
      let stalled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const clear = () => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        if (cancelActive === abortMe) cancelActive = undefined
      }
      const finish = (res: NetResult) => {
        if (settled) return
        settled = true
        clear()
        resolve(res)
      }
      const arm = (ms: number) => {
        if (timer !== undefined) clearTimeout(timer)
        timer = setTimeout(() => {
          stalled = true
          try { xhr.abort() } catch {}
          finish({ kind: "stall" })
        }, ms)
      }
      const abortMe = () => {
        try { xhr.abort() } catch {}
        finish({ kind: "cancelled" })
      }
      cancelActive = abortMe

      xhr.open(method, url)
      xhr.setRequestHeader("content-type", contentType)
      xhr.upload.onprogress = e => {
        if (settled || stopped) return
        const loaded = Math.min(body.size, e.loaded)
        if (loaded > lastLoaded) {
          lastLoaded = loaded
          arm(stallMs)
          onProgress(loaded)
        }
      }
      xhr.upload.onload = () => {
        if (settled || stopped) return
        arm(responseTimeoutMs)
        onUploaded?.()
      }
      xhr.onload = () => {
        if (stopped) return finish({ kind: "cancelled" })
        finish({
          kind: "http",
          status: xhr.status,
          data: parseJson(xhr.responseText),
          retryAfter: parseRetryAfter(xhr.getResponseHeader("retry-after")),
        })
      }
      xhr.onerror = () => finish(stopped ? { kind: "cancelled" } : { kind: "network" })
      xhr.onabort = () => finish(stopped ? { kind: "cancelled" } : stalled ? { kind: "stall" } : { kind: "network" })

      arm(stallMs)
      xhr.send(body)
    })
  }

  let failingSince: number | undefined
  let attempt = 0

  const resetRetries = () => {
    failingSince = undefined
    attempt = 0
  }

  function waitReason(res: NetResult): string {
    if (isOffline()) return "No connection. Waiting to come back online."
    if (res.kind === "http") {
      if (res.status === 503) return "Ichor is restarting. Continuing in a moment."
      if (res.status === 429) return "Sending too fast. Waiting a moment."
    }
    if (res.kind === "stall") return "Upload stalled. Trying again."
    return "Connection lost. Trying again."
  }

  async function waitBeforeRetry(res: NetResult): Promise<void> {
    if (stopped) throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })
    const now = Date.now()
    failingSince ??= now
    const elapsed = now - failingSince
    if (elapsed >= maxWaitMs) {
      throw new UploadError("Could not reach Ichor for several minutes. Check your connection and try again.", { retry: true })
    }
    emit({ state: "wait", sent: shown, total, why: waitReason(res) })

    const remaining = maxWaitMs - elapsed
    const retryAfter = res.kind === "http" ? res.retryAfter : undefined
    const rawDelay = retryAfter !== undefined
      ? Math.min(retryMaxMs, Math.max(retryBaseMs, retryAfter * 1000))
      : Math.min(retryMaxMs, Math.round(retryBaseMs * (2 ** attempt) * (0.85 + Math.random() * 0.3)))
    attempt++

    await new Promise<void>(resolve => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        if (done) return
        done = true
        if (timer !== undefined) clearTimeout(timer)
        if (typeof addEventListener === "function") removeEventListener("online", onOnline)
        if (cancelActive === finish) cancelActive = undefined
        resolve()
      }
      const onOnline = () => {
        attempt = 0
        finish()
      }
      cancelActive = finish
      if (typeof addEventListener === "function") addEventListener("online", onOnline)
      // While offline, wait for the browser's online event (bounded by the remaining wait budget).
      const waitMs = isOffline() ? remaining : Math.min(rawDelay, remaining)
      timer = setTimeout(finish, Math.max(1, waitMs))
    })

    if (stopped) throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })
  }

  const isTransient = (res: NetResult) =>
    res.kind === "network" ||
    res.kind === "stall" ||
    (res.kind === "http" && (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504))

  function permanentFailure(status: number, data?: Record<string, unknown>): never {
    const serverWrong = typeof data?.wrong === "string" ? data.wrong : undefined
    if (status === 401 || status === 403) {
      throw new UploadError(deniedMessage(status, serverWrong, target), { retry: false })
    }
    throw new UploadError(serverWrong || `Ichor did not take the file (${status}).`, { retry: status >= 500 })
  }

  async function runOneShot(): Promise<Uploaded> {
    const once = randomToken()
    let attempted = false

    for (;;) {
      if (stopped) throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })

      // After any error following an attempt, check whether the server already finished storing it.
      if (attempted) {
        const check = await requestJson("GET", `${base}/media/up?once=${encodeURIComponent(once)}`, Math.max(stallMs, 15_000))
        if (check.kind === "cancelled") throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })
        if (check.kind === "http" && check.status === 200 && check.data?.done && check.data?.media) {
          const media = check.data.media as Uploaded
          finished = true
          shown = total
          emit({ state: "done", media, sent: total, total })
          return media
        }
        if (check.kind === "http" && (check.status === 401 || check.status === 403)) {
          permanentFailure(check.status, check.data)
        }
        if (isTransient(check)) {
          await waitBeforeRetry(check)
          continue
        }
      }

      const bytes = await readSlice(0, total)
      emit({ state: "up", sent: shown, total })

      const q = whereParams()
      q.set("done", "1")
      q.set("once", once)
      attempted = true

      const res = await uploadBody(
        "POST",
        `${base}/media/up?${q.toString()}`,
        bytes,
        type,
        Math.max(stallMs, 90_000),
        loaded => {
          const real = Math.min(total - 1, loaded)
          if (real > shown) {
            shown = real
            emit({ state: "up", sent: shown, total })
          }
        },
        () => {
          shown = total
          emit({ state: "storing", sent: shown, total })
        },
      )

      if (res.kind === "cancelled") throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })
      if (res.kind === "http" && res.status === 200 && typeof res.data?.id === "string") {
        const media = res.data as unknown as Uploaded
        finished = true
        shown = total
        emit({ state: "done", media, sent: total, total })
        return media
      }
      if (isTransient(res)) {
        await waitBeforeRetry(res)
        continue
      }
      if (res.kind === "http") {
        if (res.status === 400 && res.data?.wrong === "The upload broke off before it finished.") {
          await waitBeforeRetry(res)
          continue
        }
        permanentFailure(res.status, res.data)
      }
      await waitBeforeRetry(res)
    }
  }

  async function runChunked(): Promise<Uploaded> {
    let confirmed = 0
    let needStatus = false
    let offsetMismatches = 0

    for (;;) {
      if (stopped) throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })

      // Step 1: Begin upload and obtain a server key.
      if (!key) {
        if (file.size !== total || (initialModified !== undefined && file instanceof File && file.lastModified !== initialModified)) {
          throw new ReadError("This file changed while it was going up. Pick it again.")
        }
        const begin = await requestJson("POST", `${base}/media/up?${whereParams().toString()}`, Math.max(stallMs, 15_000))
        if (begin.kind === "cancelled") throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })
        if (begin.kind === "http" && begin.status === 200 && typeof begin.data?.key === "string") {
          const newKey = begin.data.key
          if (stopped) {
            notifyServerDelete(newKey)
            throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })
          }
          key = newKey
          confirmed = typeof begin.data.at === "number" ? Math.max(0, Math.min(total, begin.data.at)) : 0
          shown = Math.max(shown, confirmed)
          resetRetries()
          emit({ state: "up", sent: shown, total })
          continue
        }
        if (isTransient(begin)) {
          await waitBeforeRetry(begin)
          continue
        }
        if (begin.kind === "http") permanentFailure(begin.status, begin.data)
        await waitBeforeRetry(begin)
        continue
      }

      // Step 2: After any interruption, ask the server how many bytes are safely there.
      if (needStatus) {
        const status = await requestJson("GET", `${base}/media/up/${encodeURIComponent(key)}`, Math.max(stallMs, 15_000))
        if (status.kind === "cancelled") throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })
        if (status.kind === "http" && status.status === 200 && status.data) {
          if (status.data.done && status.data.media) {
            const media = status.data.media as Uploaded
            finished = true
            shown = total
            emit({ state: "done", media, sent: total, total })
            return media
          }
          if (typeof status.data.at === "number") {
            confirmed = Math.max(0, Math.min(total, status.data.at))
            shown = Math.max(shown, confirmed)
            needStatus = false
            offsetMismatches = 0
            continue
          }
        }
        if (status.kind === "http" && status.status === 404) {
          key = undefined
          throw new UploadError("The unfinished upload is no longer on the server. Try sending it again.", { retry: true })
        }
        if (status.kind === "http" && (status.status === 401 || status.status === 403)) {
          permanentFailure(status.status, status.data)
        }
        if (isTransient(status)) {
          await waitBeforeRetry(status)
          continue
        }
        if (status.kind === "http") permanentFailure(status.status, status.data)
        await waitBeforeRetry(status)
        continue
      }

      // Step 3: Send the next part starting at `confirmed`.
      if (confirmed < total) {
        const end = Math.min(total, confirmed + partSize)
        const bytes = await readSlice(confirmed, end)
        emit({ state: "up", sent: shown, total })

        const res = await uploadBody(
          "PUT",
          `${base}/media/up/${encodeURIComponent(key)}?at=${confirmed}`,
          bytes,
          "application/octet-stream",
          Math.max(stallMs, 30_000),
          loaded => {
            const real = Math.min(total - 1, confirmed + Math.min(loaded, bytes.size))
            if (real > shown) {
              shown = real
              emit({ state: "up", sent: shown, total })
            }
          },
        )

        if (res.kind === "cancelled") throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })
        if (res.kind === "http" && res.status === 200) {
          const nextAt = typeof res.data?.at === "number" ? Math.max(0, Math.min(total, res.data.at)) : end
          if (nextAt > confirmed) {
            resetRetries()
            offsetMismatches = 0
          }
          confirmed = nextAt
          shown = Math.max(shown, confirmed)
          emit({ state: confirmed >= total ? "storing" : "up", sent: shown, total })
          continue
        }
        if (res.kind === "http" && res.status === 409) {
          if (res.data?.done && res.data?.media) {
            const media = res.data.media as Uploaded
            finished = true
            shown = total
            emit({ state: "done", media, sent: total, total })
            return media
          }
          if (typeof res.data?.at === "number" && offsetMismatches < 5) {
            offsetMismatches++
            confirmed = Math.max(0, Math.min(total, res.data.at))
            shown = Math.max(shown, confirmed)
            continue
          }
          throw new UploadError(
            typeof res.data?.wrong === "string" ? res.data.wrong : "The upload fell out of step. Try sending it again.",
            { retry: true },
          )
        }
        if (res.kind === "http" && res.status === 404) {
          key = undefined
          throw new UploadError("The unfinished upload is no longer on the server. Try sending it again.", { retry: true })
        }
        if (res.kind === "http" && res.status === 400 && res.data?.wrong === "The part broke off before it finished.") {
          needStatus = true
          await waitBeforeRetry(res)
          continue
        }
        if (isTransient(res)) {
          needStatus = true
          await waitBeforeRetry(res)
          continue
        }
        if (res.kind === "http") permanentFailure(res.status, res.data)
        needStatus = true
        await waitBeforeRetry(res)
        continue
      }

      // Step 4: All bytes are on the server; finish and store.
      emit({ state: "storing", sent: total, total })
      const fin = await requestJson("POST", `${base}/media/up/${encodeURIComponent(key)}`, Math.max(stallMs, 90_000))
      if (fin.kind === "cancelled") throw new UploadError("Upload cancelled.", { retry: false, cancelled: true })
      if (fin.kind === "http" && fin.status === 200 && typeof fin.data?.id === "string") {
        const media = fin.data as unknown as Uploaded
        finished = true
        shown = total
        emit({ state: "done", media, sent: total, total })
        return media
      }
      if (fin.kind === "http" && fin.status === 409 && typeof fin.data?.at === "number") {
        confirmed = Math.max(0, Math.min(total, fin.data.at))
        continue
      }
      if (fin.kind === "http" && fin.status === 404) {
        key = undefined
        throw new UploadError("The unfinished upload is no longer on the server. Try sending it again.", { retry: true })
      }
      if (isTransient(fin)) {
        needStatus = true
        await waitBeforeRetry(fin)
        continue
      }
      if (fin.kind === "http") permanentFailure(fin.status, fin.data)
      needStatus = true
      await waitBeforeRetry(fin)
    }
  }

  inFlight++
  const useOneShot = !opts.chunked && total <= partSize
  const done = (async () => {
    try {
      return useOneShot ? await runOneShot() : await runChunked()
    } catch (e) {
      if (e instanceof ReadError) {
        if (key && !finished) {
          const k = key
          key = undefined
          notifyServerDelete(k)
        }
        const err = new UploadError(e.message, { retry: false })
        emit({ state: "failed", why: err.message, retry: false, sent: shown, total })
        throw err
      }
      if (e instanceof UploadError) {
        if (!e.cancelled) emit({ state: "failed", why: e.message, retry: e.retry, sent: shown, total })
        throw e
      }
      const err = new UploadError("The upload failed. Try again.", { retry: true })
      emit({ state: "failed", why: err.message, retry: true, sent: shown, total })
      throw err
    } finally {
      inFlight = Math.max(0, inFlight - 1)
    }
  })()

  return { stop, done }
}
