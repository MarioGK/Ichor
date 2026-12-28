/** Resumable uploads in parts: stored on disk with mode 0600, checked on every step, and kept across restarts. */
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import { chmod, open, readdir, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises"
import { join } from "node:path"
import * as access from "./access.ts"
import { tooMany, type Me } from "./auth.ts"
import { ATTACHMENT_MAX_BYTES, MAX_OPEN, MAX_OPEN_BYTES, MOST, OPEN_TTL_MS, PART } from "./limits.ts"
import { finishAttachment, TooBig } from "./media.ts"
import { recorded } from "./voice.ts"
import { speech } from "./speech.ts"
import { automationPaused, confirmWrite, get, home, newId } from "./store.ts"
import { deferVoiceSTT, type VoiceMedia } from "./voice-intent.ts"

export type Uploaded = VoiceMedia & { text?: string }

export type PartsOptions = {
  stopping?: boolean
  timeout?: (seconds: number) => void
  /** Override for tests: folder where unfinished parts live (defaults to `${home}/media/up`). */
  dir?: string
  /** Override for tests: clock in milliseconds (defaults to `Date.now`). */
  now?: () => number
}

type Meta = {
  key: string
  by: string
  name: string
  type: string
  size: number
  at: number
  project?: string
  voiceMode?: "audio"
  created: number
  updated: number
  mediaId?: string
  done?: Uploaded
}

const DEFAULT_DIR = join(home, "media", "up")
mkdirSync(DEFAULT_DIR, { recursive: true, mode: 0o700 })

const KEY = /^[A-Za-z0-9_-]{24,64}$/
const ONCE = /^[A-Za-z0-9_-]{16,64}$/
const DIGITS = /^\d+$/
const SWEEP_INTERVAL_MS = 5 * 60 * 1000
const TMP_TTL_MS = 5 * 60 * 1000

const newKey = () => randomBytes(32).toString("base64url")
const onceKey = (by: string, once: string) =>
  `once_${createHash("sha256").update(`${by}\0${once}`).digest("hex").slice(0, 40)}`

const wrong = (status: number, why: string, extra?: Record<string, unknown>, retryAfter?: number) =>
  Response.json(
    { wrong: why, ...extra },
    { status, headers: retryAfter !== undefined ? { "retry-after": String(retryAfter) } : undefined },
  )

// Per-key serialization so concurrent PUT, POST and DELETE for one upload never race on disk.
const locks = new Map<string, Promise<void>>()
const cancelled = new Set<string>()
const lastSwept = new Map<string, number>()

async function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(id) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>(ok => { release = ok })
  const tail = prev.then(() => next)
  locks.set(id, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(id) === tail) locks.delete(id)
  }
}

function ensureDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

const metaPath = (dir: string, key: string) => join(dir, `${key}.json`)
const partPath = (dir: string, key: string) => join(dir, `${key}.part`)

async function loadMeta(dir: string, key: string): Promise<Meta | undefined> {
  try {
    const raw = await readFile(metaPath(dir, key), "utf8")
    const m = JSON.parse(raw) as Meta
    if (!m || typeof m !== "object" || typeof m.key !== "string" || typeof m.by !== "string") return undefined
    return m
  } catch {
    return undefined
  }
}

async function saveMeta(dir: string, meta: Meta): Promise<void> {
  const dest = metaPath(dir, meta.key)
  const tmp = `${dest}.${randomBytes(6).toString("hex")}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(meta), { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, dest)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

async function removeUpload(dir: string, key: string): Promise<void> {
  await Promise.all([
    rm(partPath(dir, key), { force: true }).catch(() => {}),
    rm(metaPath(dir, key), { force: true }).catch(() => {}),
  ])
}

/** Removes unfinished and finished upload records older than `ttl` (default one day). */
export async function sweep(dir = DEFAULT_DIR, now = Date.now(), ttl = OPEN_TTL_MS): Promise<number> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return 0
  }
  const seenMeta = new Set<string>()
  let removed = 0
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const key = name.slice(0, -5)
    seenMeta.add(key)
    const full = join(dir, name)
    let updated = 0
    try {
      const m = JSON.parse(await readFile(full, "utf8")) as Partial<Meta>
      if (typeof m.updated === "number" && Number.isFinite(m.updated)) updated = m.updated
    } catch {}
    if (!updated) {
      try { updated = (await stat(full)).mtimeMs } catch { continue }
    }
    if (now - updated > ttl) {
      await withLock(`${dir}\0${key}`, async () => {
        const current = await loadMeta(dir, key)
        if (current && now - current.updated <= ttl) return
        await removeUpload(dir, key)
        removed++
      })
    }
  }
  for (const name of names) {
    if (name.endsWith(".part")) {
      const key = name.slice(0, -5)
      if (seenMeta.has(key)) continue
      const full = join(dir, name)
      try {
        if (now - (await stat(full)).mtimeMs > ttl) {
          await rm(full, { force: true })
          removed++
        }
      } catch {}
    } else if (name.endsWith(".tmp")) {
      const full = join(dir, name)
      try {
        if (now - (await stat(full)).mtimeMs > TMP_TTL_MS) {
          await rm(full, { force: true })
          removed++
        }
      } catch {}
    }
  }
  lastSwept.set(dir, now)
  return removed
}

function maybeSweep(dir: string, now: number) {
  const prev = lastSwept.get(dir) ?? 0
  if (now - prev >= SWEEP_INTERVAL_MS) void sweep(dir, now).catch(() => {})
}

if (!automationPaused) {
  const hourly = setInterval(() => void sweep(DEFAULT_DIR).catch(() => {}), 60 * 60 * 1000)
  hourly.unref?.()
}

/** Checks the same workspace rights as POST /media in src/main.ts. */
function checkTarget(me: Me, project: string | undefined): Response | undefined {
  // Private plan attachments have no workspace. Check the owner again on every resume.
  if (project === undefined ? !me.owner : !access.belongs(me, project)) {
    return wrong(403, access.NOT_HERE)
  }
}

async function openUsage(dir: string, by: string, now: number): Promise<{ count: number; bytes: number }> {
  const names = await readdir(dir)
  let count = 0
  let bytes = 0
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    let m: Meta
    try {
      m = JSON.parse(await readFile(join(dir, name), "utf8")) as Meta
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue
      throw e
    }
    if (m.by !== by || m.done) continue
    if (now - m.updated > OPEN_TTL_MS) {
      const key = name.slice(0, -5)
      const active = await withLock(`${dir}\0${key}`, async () => {
        const current = await loadMeta(dir, key)
        if (current && now - current.updated <= OPEN_TTL_MS) return !current.done
        await removeUpload(dir, key)
        return false
      })
      if (!active) continue
    }
    count++
    bytes += m.size
  }
  return { count, bytes }
}

/** A retry may read an old completion after the workspace changed routes. Keep any
 * existing words on the document for delivery, out of the recording upload response. */
function replay(file: Uploaded): Uploaded {
  if (!file.type.startsWith("audio/")) return file
  const current: VoiceMedia | undefined = get("media", file.id)
  if (!file.skipVoiceSTT && !current?.skipVoiceSTT && !deferVoiceSTT(file.project ? get("project", file.project) : undefined)) return file
  return { ...file, skipVoiceSTT: true, text: undefined, words: undefined, hearing: undefined, hearingParts: undefined }
}

/** The same id survives a restart between publishing the document and saving the receipt. */
async function storeFromFile(
  filePath: string,
  meta: Pick<Meta, "name" | "type" | "size" | "by" | "project" | "voiceMode" | "mediaId">,
  me: Me,
): Promise<Uploaded> {
  const { name, by, project, voiceMode } = meta
  const file = await finishAttachment(meta.mediaId ?? newId(), filePath, meta.size, meta.type, { name, by, project, voiceMode })
  const stored = file.size <= MOST && file.type.startsWith("audio/") && speech()
    ? await recorded(file, me, project, voiceMode ?? null) : file
  await confirmWrite("media", file.id)
  if (!get("media", file.id)) throw new Error("The file could not be stored. Try again.")
  return stored
}

function storeErrorResponse(e: unknown): Response {
  if (e instanceof TooBig) return wrong(413, e.message)
  console.error(e)
  return wrong(503, "The file could not be stored. Try again.", undefined, 2)
}

function parseContentLength(r: Request): number | undefined | null {
  const raw = r.headers.get("content-length")
  if (raw === null || raw === "") return undefined
  if (!DIGITS.test(raw)) return null
  const n = Number(raw)
  return Number.isSafeInteger(n) ? n : null
}

async function writeBodyAt(
  r: Request,
  filePath: string,
  offset: number,
  maxBytes: number,
  expectedLen: number | undefined,
  isCancelled: () => boolean,
): Promise<{ ok: true; written: number } | { ok: false; kind: "too_large" | "broken" | "cancelled" }> {
  const flags = offset === 0 ? "w" : "r+"
  const fh = await open(filePath, flags, 0o600)
  let written = 0
  let pos = offset
  let failed: "too_large" | "broken" | "cancelled" | undefined
  try {
    await chmod(filePath, 0o600)
    if (r.body) {
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        if (isCancelled()) { failed = "cancelled"; break }
        if (written + chunk.byteLength > maxBytes) { failed = "too_large"; break }
        let at = 0
        while (at < chunk.byteLength) {
          const res = await fh.write(chunk, at, chunk.byteLength - at, pos)
          at += res.bytesWritten
          pos += res.bytesWritten
        }
        written += chunk.byteLength
      }
    }
    if (!failed && isCancelled()) failed = "cancelled"
    if (!failed && expectedLen !== undefined && written !== expectedLen) failed = "broken"
  } catch {
    failed = isCancelled() ? "cancelled" : "broken"
  } finally {
    await fh.close().catch(() => {})
  }
  if (failed) {
    await truncate(filePath, offset).catch(() => {})
    return { ok: false, kind: failed }
  }
  return { ok: true, written }
}

/** Handles /media/up and /media/up/<key> after main.ts has checked origin and session. */
export async function parts(r: Request, me: Me, opts: PartsOptions = {}): Promise<Response> {
  if (opts.stopping) return wrong(503, "Ichor is restarting.", undefined, 2)
  const dir = opts.dir ?? DEFAULT_DIR
  ensureDir(dir)
  const now = opts.now ?? Date.now
  maybeSweep(dir, now())

  const url = new URL(r.url)
  const path = url.pathname
  const q = url.searchParams

  // --- /media/up ---
  if (path === "/media/up") {
    if (r.method === "GET") {
      if (tooMany(`media.part ${me.id}`, me.owner ? 1200 : 180)) {
        return wrong(429, "That was too much at once. Wait a moment.", undefined, 2)
      }
      const once = q.get("once") ?? ""
      if (!ONCE.test(once)) return wrong(404, "Nothing here.")
      const meta = await loadMeta(dir, onceKey(me.id, once))
      if (!meta || meta.by !== me.id || !meta.done) return wrong(404, "Nothing here.")
      const denied = checkTarget(me, meta.project)
      if (denied) return denied
      return Response.json({ done: true, media: replay(meta.done) })
    }

    if (r.method !== "POST") return wrong(405, "Method not allowed.")

    const project = q.get("project") ?? undefined
    const denied = checkTarget(me, project)
    if (denied) return denied

    const rawSize = q.get("size") ?? ""
    if (!DIGITS.test(rawSize)) return wrong(400, "Give the size of the file.")
    const size = Number(rawSize)
    if (!Number.isSafeInteger(size)) return wrong(400, "Give the size of the file.")
    if (size === 0) return wrong(400, "That file is empty.")
    if (size > ATTACHMENT_MAX_BYTES) return wrong(413, new TooBig(ATTACHMENT_MAX_BYTES).message)

    const name = q.get("name") ?? "file"
    const type = (q.get("type") ?? r.headers.get("content-type") ?? "application/octet-stream").slice(0, 200)
    const voiceMode = q.get("voice") === "audio" ? "audio" : undefined
    const oneShot = q.get("done") === "1"

    // Small-file single-request path with optional client idempotency token `once`.
    if (oneShot) {
      if (size > PART) return wrong(400, "Send large files in parts.")
      const once = q.get("once") ?? undefined
      if (once !== undefined && !ONCE.test(once)) return wrong(400, "That upload tag is not valid.")
      const cl = parseContentLength(r)
      if (cl === null) return wrong(400, "Invalid content length.")
      if (cl !== undefined && cl > size) return wrong(413, "More bytes were sent than announced.")

      const runOneShot = async (): Promise<Response> => {
        const oKey = once ? onceKey(me.id, once) : undefined
        if (oKey) {
          const existing = await loadMeta(dir, oKey)
          if (existing?.by === me.id && existing.done) return checkTarget(me, existing.project) ?? Response.json(replay(existing.done))
        }
        if (tooMany(`media ${me.id}`, me.owner ? 120 : 10)) {
          return wrong(429, "That was too much at once. Wait a moment.", undefined, 5)
        }
        opts.timeout?.(255)
        const tmpKey = newKey()
        const pPath = partPath(dir, tmpKey)
        try {
          const res = await writeBodyAt(r, pPath, 0, size, cl, () => false)
          if (!res.ok) {
            if (res.kind === "too_large") return wrong(413, "More bytes were sent than announced.")
            return wrong(400, "The upload broke off before it finished.")
          }
          if (res.written !== size) {
            return wrong(400, "The upload broke off before it finished.")
          }
          const stored = await storeFromFile(pPath, { name, type, size, by: me.id, project, voiceMode }, me)
          if (oKey) {
            const ts = now()
            await saveMeta(dir, {
              key: oKey,
              by: me.id,
              name,
              type,
              size,
              at: size,
              project,
              created: ts,
              updated: ts,
              done: stored,
            })
          }
          return Response.json(stored)
        } catch (e) {
          return storeErrorResponse(e)
        } finally {
          await rm(pPath, { force: true }).catch(() => {})
        }
      }

      if (once) return withLock(`${dir}\0${onceKey(me.id, once)}`, runOneShot)
      return runOneShot()
    }

    // Begin a resumable upload (serialized per user so concurrent begins cannot bypass open limits).
    if (tooMany(`media ${me.id}`, me.owner ? 120 : 10)) {
      return wrong(429, "That was too much at once. Wait a moment.", undefined, 5)
    }

    return withLock(`begin\0${dir}\0${me.id}`, async () => {
      const ts = now()
      const usage = await openUsage(dir, me.id, ts)
      if (usage.count >= MAX_OPEN || usage.bytes + size > MAX_OPEN_BYTES) {
        return wrong(429, "Too many uploads are still open. Wait for them to finish or cancel one.", { code: "open_limit" }, 5)
      }

      const key = newKey()
      const meta: Meta = {
        key,
        by: me.id,
        name,
        type,
        size,
        at: 0,
        project,
        voiceMode,
        created: ts,
        updated: ts,
      }
      const pPath = partPath(dir, key)
      const fh = await open(pPath, "w", 0o600)
      await fh.close()
      await chmod(pPath, 0o600)
      await saveMeta(dir, meta)
      return Response.json({ key, at: 0, size, part: PART })
    })
  }

  // --- /media/up/<key> ---
  if (!path.startsWith("/media/up/")) return wrong(404, "Nothing here.")
  const key = path.slice("/media/up/".length)
  if (!KEY.test(key)) return wrong(404, "Nothing here.")

  if (tooMany(`media.part ${me.id}`, me.owner ? 1200 : 180)) {
    return wrong(429, "That was too much at once. Wait a moment.", undefined, 2)
  }

  const lockId = `${dir}\0${key}`

  if (r.method === "DELETE") {
    // Verify ownership before signaling cancel so another user cannot abort someone else's active part.
    const peek = await loadMeta(dir, key)
    if (!peek || peek.by !== me.id) return wrong(404, "Nothing here.")
    cancelled.add(lockId)
    try {
      return await withLock(lockId, async () => {
        const meta = await loadMeta(dir, key)
        if (!meta || meta.by !== me.id) return wrong(404, "Nothing here.")
        await removeUpload(dir, key)
        return Response.json({ ok: true })
      })
    } finally {
      cancelled.delete(lockId)
    }
  }

  if (r.method === "GET") {
    return withLock(lockId, async () => {
      const meta = await loadMeta(dir, key)
      if (!meta || meta.by !== me.id) return wrong(404, "Nothing here.")
      const denied = checkTarget(me, meta.project)
      if (denied) return denied
      if (now() - meta.updated > OPEN_TTL_MS) {
        await removeUpload(dir, key)
        return wrong(404, "Nothing here.")
      }
      if (meta.done) {
        return Response.json({ key, at: meta.size, size: meta.size, part: PART, done: true, media: replay(meta.done) })
      }
      // Reconcile disk file size so a crash never reports bytes that are not safely on disk.
      let diskSize = 0
      try { diskSize = (await stat(partPath(dir, key))).size } catch {}
      if (diskSize < meta.at) {
        meta.at = diskSize
        meta.updated = now()
        await saveMeta(dir, meta)
      }
      return Response.json({ key, at: meta.at, size: meta.size, part: PART })
    })
  }

  if (r.method === "PUT") {
    opts.timeout?.(255)
    return withLock(lockId, async () => {
      const meta = await loadMeta(dir, key)
      if (!meta || meta.by !== me.id) return wrong(404, "Nothing here.")
      const denied = checkTarget(me, meta.project)
      if (denied) return denied
      if (now() - meta.updated > OPEN_TTL_MS) {
        await removeUpload(dir, key)
        return wrong(404, "Nothing here.")
      }
      if (meta.done) {
        return Response.json(
          { wrong: "This upload is already finished.", at: meta.size, size: meta.size, done: true, media: replay(meta.done) },
          { status: 409 },
        )
      }

      // Ensure part file matches confirmed meta.at before appending.
      const pPath = partPath(dir, key)
      let diskSize = 0
      try { diskSize = (await stat(pPath)).size } catch {
        const fh = await open(pPath, "w", 0o600)
        await fh.close()
        await chmod(pPath, 0o600)
      }
      if (diskSize < meta.at) {
        meta.at = diskSize
        meta.updated = now()
        await saveMeta(dir, meta)
      } else if (diskSize > meta.at) {
        await truncate(pPath, meta.at)
      }

      const rawAt = q.get("at") ?? ""
      if (!DIGITS.test(rawAt)) return wrong(400, "Give the offset of this part.")
      const offset = Number(rawAt)
      if (!Number.isSafeInteger(offset) || offset !== meta.at) {
        return wrong(409, "The upload is at a different place.", { at: meta.at, size: meta.size })
      }

      const cl = parseContentLength(r)
      if (cl === null) return wrong(400, "Invalid content length.")
      if (cl !== undefined) {
        if (cl > PART) return wrong(413, "That part is too large.", { at: meta.at, size: meta.size })
        if (offset + cl > meta.size) return wrong(413, "More bytes were sent than announced.", { at: meta.at, size: meta.size })
      }

      const maxBytes = Math.min(PART, meta.size - offset)
      const res = await writeBodyAt(r, pPath, offset, maxBytes, cl, () => cancelled.has(lockId))
      if (!res.ok) {
        if (res.kind === "cancelled") return wrong(409, "Upload cancelled.")
        if (res.kind === "too_large") {
          const msg = offset + PART > meta.size ? "More bytes were sent than announced." : "That part is too large."
          return wrong(413, msg, { at: meta.at, size: meta.size })
        }
        return wrong(400, "The part broke off before it finished.", { at: meta.at, size: meta.size })
      }

      meta.at = offset + res.written
      meta.updated = now()
      await saveMeta(dir, meta)
      return Response.json({ key, at: meta.at, size: meta.size, part: PART })
    })
  }

  if (r.method === "POST") {
    opts.timeout?.(255)
    return withLock(lockId, async () => {
      const meta = await loadMeta(dir, key)
      if (!meta || meta.by !== me.id) return wrong(404, "Nothing here.")
      const denied = checkTarget(me, meta.project)
      if (denied) return denied
      if (meta.done) return Response.json(replay(meta.done))
      if (now() - meta.updated > OPEN_TTL_MS) {
        await removeUpload(dir, key)
        return wrong(404, "Nothing here.")
      }
      if (meta.at !== meta.size) {
        return wrong(409, "The upload is not complete yet.", { at: meta.at, size: meta.size })
      }

      const pPath = partPath(dir, key)
      let diskSize = 0
      try { diskSize = (await stat(pPath)).size } catch {}
      if (diskSize < meta.size) {
        meta.at = diskSize
        meta.updated = now()
        await saveMeta(dir, meta)
        return wrong(409, "The upload is not complete yet.", { at: meta.at, size: meta.size })
      }
      if (diskSize > meta.size) await truncate(pPath, meta.size)

      try {
        if (!meta.mediaId) {
          meta.mediaId = newId()
          await saveMeta(dir, meta)
        }
        const stored = await storeFromFile(pPath, meta, me)
        meta.done = stored
        meta.updated = now()
        await saveMeta(dir, meta)
        await rm(pPath, { force: true }).catch(() => {})
        return Response.json(stored)
      } catch (e) {
        // Storage or receipt failures leave the full part and its reserved id available for retry.
        return storeErrorResponse(e)
      }
    })
  }

  return wrong(405, "Method not allowed.")
}
