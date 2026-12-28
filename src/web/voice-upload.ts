import type { AttachFile } from "./attach.ts"
import { parseUploadResponse } from "./chip.tsx"
import { makeId, type Target } from "./outbox.ts"
import { taken } from "./voice/take.ts"

type UploadDone = (res: { ok: boolean; text?: string; aborted?: boolean }) => void
type UploadOpts = {
  voice?: "done" | "later" | "audio"
  takeId?: string
  seconds?: number
  peaks?: number[]
  done?: UploadDone
}
const voiceUploads = new Map<string, UploadOpts>()
const STALL_TIMEOUT_MS = 30_000
const RESPONSE_TIMEOUT_MS = 90_000
const MAX_AUTO_RETRIES = 4
const OFFLINE_PROBE_MS = 30_000
const RESUMABLE_THRESHOLD_BYTES = 512 * 1024

function retryDelayMs(attempt: number): number {
  const base = Math.min(15_000, 1_200 * 2 ** attempt)
  return Math.round(base * (0.8 + Math.random() * 0.4))
}

type Tray = { files: AttachFile[]; queued: boolean }

export function recordingUploads(
  box: (chat: string) => Tray,
  change: (chat: string, fields: Partial<Tray>) => void,
  patch: (chat: string, key: string, fields: Partial<AttachFile>) => void,
) {
  function sendViaParts(chat: string, key: string, target: Target, file: Blob, name: string, opts?: UploadOpts) {
    let cancelled = false
    let stopHandle: (() => void) | undefined
    patch(chat, key, {
      error: undefined,
      part: 0,
      label: undefined,
      voicePending: false,
      stop: () => {
        cancelled = true
        stopHandle?.()
        voiceUploads.delete(key)
        opts?.done?.({ ok: false, aborted: true })
      },
    })
    void import("./upload.ts").then(async mod => {
      if (cancelled) return
      const handle = mod.send(file, { project: target.project, name }, {
        onState(s) {
          if (cancelled) return
          if (s.state === "up" || s.state === "storing") {
            patch(chat, key, { part: s.total > 0 ? Math.min(0.99, s.sent / s.total) : 0, label: undefined })
          } else if (s.state === "wait") {
            patch(chat, key, { label: "Waits for the connection, then goes on" })
          }
        },
      })
      stopHandle = () => handle.stop()
      const media = await handle.done
      if (cancelled) return
      const cur = box(chat).files.find(f => f.key === key)
      if (!cur) { voiceUploads.delete(key); opts?.done?.({ ok: false, aborted: true }); return }
      voiceUploads.delete(key)
      if (opts?.takeId) taken(opts.takeId)
      if (cur.preview) URL.revokeObjectURL(cur.preview)
      patch(chat, key, {
        id: media.id,
        name: media.name,
        type: media.type,
        size: media.size,
        kind: "sound",
        seconds: media.seconds ?? cur.seconds,
        peaks: media.peaks ?? cur.peaks,
        part: 1,
        ready: true,
        label: undefined,
        error: undefined,
        stop: undefined,
      })
      opts?.done?.({ ok: true, text: opts?.voice === "audio" ? undefined : media.text })
    }).catch(err => {
      if (cancelled) return
      change(chat, { queued: false })
      const why = err instanceof Error && err.message ? err.message : "The upload did not get through."
      patch(chat, key, { error: why, part: 0, label: undefined, stop: undefined })
      opts?.done?.({ ok: false })
    })
  }

  function sendFile(chat: string, key: string, target: Target, file: Blob, name: string, opts?: UploadOpts, attempt = 0) {
    // Route large non-take blobs through resumable chunked uploads so 3G drops never restart from byte 0.
    if (attempt === 0 && !opts?.takeId && !opts?.voice && file.size > RESUMABLE_THRESHOLD_BYTES) {
      sendViaParts(chat, key, target, file, name, opts)
      return
    }
    const x = new XMLHttpRequest()
    const where = `project=${encodeURIComponent(target.project!)}${target.questChat ? `&questChat=${encodeURIComponent(target.questChat)}` : ""}`
    const mode = opts?.voice ? `&voice=${encodeURIComponent(opts.voice)}` : ""
    const take = opts?.takeId ? `&take=${encodeURIComponent(opts.takeId)}` : ""
    const sec = typeof opts?.seconds === "number" && Number.isFinite(opts.seconds) && opts.seconds > 0
      ? `&seconds=${encodeURIComponent((Math.round(opts.seconds * 100) / 100).toString())}`
      : ""
    const pks = opts?.peaks?.length
      ? `&peaks=${encodeURIComponent(opts.peaks.slice(0, 64).map(n => Math.max(0, Math.min(100, Math.round(n)))).join(","))}`
      : ""
    let stalled = false
    let finished = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const clear = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined } }
    const arm = (ms: number) => {
      clear()
      timer = setTimeout(() => {
        if (finished) return
        stalled = true
        try { x.abort() } catch {}
      }, ms)
    }
    const scheduleRetry = (whyOffline: boolean) => {
      if (finished) return
      finished = true
      clear()
      if (whyOffline && opts?.voice === "audio") {
        let woke = false
        let probe: ReturnType<typeof setTimeout> | undefined
        const resume = () => {
          if (woke) return
          woke = true
          if (probe !== undefined) clearTimeout(probe)
          window.removeEventListener("online", resume)
          if (voiceUploads.get(key) === opts) sendFile(chat, key, target, file, name, opts, attempt)
        }
        window.addEventListener("online", resume, { once: true })
        probe = setTimeout(resume, OFFLINE_PROBE_MS)
        patch(chat, key, {
          label: "Waits for the connection, then goes on",
          stop: () => {
            woke = true
            if (probe !== undefined) clearTimeout(probe)
            window.removeEventListener("online", resume)
            voiceUploads.delete(key)
            opts.done?.({ ok: false, aborted: true })
          },
        })
        return
      }
      if (attempt < MAX_AUTO_RETRIES && voiceUploads.get(key) === opts) {
        const delay = retryDelayMs(attempt)
        const retryTimer = setTimeout(() => {
          if (voiceUploads.get(key) === opts) sendFile(chat, key, target, file, name, opts, attempt + 1)
        }, delay)
        patch(chat, key, {
          label: "Connection stumbled. Retrying…",
          stop: () => {
            clearTimeout(retryTimer)
            voiceUploads.delete(key)
            opts?.done?.({ ok: false, aborted: true })
          },
        })
        return
      }
      failed("The upload did not get through.")
    }

    patch(chat, key, {
      error: undefined,
      part: 0,
      label: attempt > 0 ? "Retrying upload…" : undefined,
      voicePending: false,
      stop: () => {
        finished = true
        clear()
        try { x.abort() } catch {}
        voiceUploads.delete(key)
        opts?.done?.({ ok: false, aborted: true })
      },
    })
    x.open("POST", `/media?name=${encodeURIComponent(name)}&${where}${mode}${take}${sec}${pks}`)
    x.setRequestHeader("content-type", file.type || "application/octet-stream")
    x.upload.onprogress = e => {
      if (finished) return
      arm(STALL_TIMEOUT_MS)
      if (e.lengthComputable && e.total > 0) patch(chat, key, { part: e.loaded / e.total })
    }
    x.upload.onload = () => { if (!finished) arm(RESPONSE_TIMEOUT_MS) }
    const failed = (why: string) => {
      finished = true
      clear()
      change(chat, { queued: false })
      patch(chat, key, { error: why, part: 0, label: undefined, stop: undefined })
      opts?.done?.({ ok: false })
    }
    x.onabort = () => {
      if (stalled) { scheduleRetry(typeof navigator !== "undefined" && !navigator.onLine); return }
      if (finished) return
      finished = true
      clear()
      voiceUploads.delete(key)
      opts?.done?.({ ok: false, aborted: true })
    }
    x.onerror = () => {
      scheduleRetry(typeof navigator !== "undefined" && !navigator.onLine)
    }
    x.onload = () => {
      if (finished) return
      if ((x.status === 429 || x.status >= 500) && attempt < MAX_AUTO_RETRIES && voiceUploads.get(key) === opts) {
        scheduleRetry(false)
        return
      }
      finished = true
      clear()
      const cur = box(chat).files.find(f => f.key === key)
      if (!cur) { voiceUploads.delete(key); opts?.done?.({ ok: false, aborted: true }); return }
      const out = parseUploadResponse(x.responseText, x.status, cur)
      if (!out.ok) return failed(out.error)
      voiceUploads.delete(key)
      if (opts?.takeId) taken(opts.takeId)
      if (out.revokePreview && cur.preview) URL.revokeObjectURL(cur.preview)
      patch(chat, key, out.patch)
      opts?.done?.({ ok: true, text: opts?.voice === "audio" ? undefined : out.heard })
    }
    arm(STALL_TIMEOUT_MS)
    x.send(file)
  }

  /** Uploads a recorded voice message, reusing its pending local player if already in the tray so playback never interrupts. */
  function uploadVoice(chat: string, target: Target, blob: Blob, name: string, opts: UploadOpts) {
    const cur = box(chat)
    const existing = opts.takeId
      ? cur.files.find(f => !f.id && f.takeId === opts.takeId)
      : cur.files.find(f => f.error && f.name === name)
    if (existing) {
      voiceUploads.set(existing.key, opts)
      const preview = existing.preview ?? URL.createObjectURL(blob)
      patch(chat, existing.key, {
        name,
        type: blob.type || existing.type || "audio/wav",
        size: blob.size,
        kind: "sound",
        part: 0,
        voicePending: false,
        error: undefined,
        source: new File([blob], name, { type: blob.type }),
        target,
        preview,
        previewKind: "sound",
        seconds: opts.seconds ?? existing.seconds,
        peaks: opts.peaks ?? existing.peaks,
      })
      sendFile(chat, existing.key, target, blob, name, opts)
      return
    }
    const key = makeId()
    voiceUploads.set(key, opts)
    const preview = URL.createObjectURL(blob)
    change(chat, {
      files: [
        ...cur.files,
        {
          key,
          name,
          type: blob.type || "audio/wav",
          size: blob.size,
          kind: "sound",
          part: 0,
          preview,
          previewKind: "sound",
          seconds: opts.seconds,
          peaks: opts.peaks,
          ready: false,
          takeId: opts.takeId,
          source: new File([blob], name, { type: blob.type }),
          target,
        },
      ],
    })
    sendFile(chat, key, target, blob, name, opts)
  }

  return { sendFile, uploadVoice, voiceUploads }
}
