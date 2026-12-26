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

type Tray = { files: AttachFile[]; queued: boolean }

export function recordingUploads(
  box: (chat: string) => Tray,
  change: (chat: string, fields: Partial<Tray>) => void,
  patch: (chat: string, key: string, fields: Partial<AttachFile>) => void,
) {
  function sendFile(chat: string, key: string, target: Target, file: Blob, name: string, opts?: UploadOpts) {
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
    patch(chat, key, { error: undefined, part: 0, label: undefined, voicePending: false, stop: () => x.abort() })
    x.open("POST", `/media?name=${encodeURIComponent(name)}&${where}${mode}${take}${sec}${pks}`)
    x.setRequestHeader("content-type", file.type || "application/octet-stream")
    x.upload.onprogress = e => { if (e.lengthComputable && e.total > 0) patch(chat, key, { part: e.loaded / e.total }) }
    const failed = (why: string) => { change(chat, { queued: false }); patch(chat, key, { error: why, part: 0, stop: undefined }); opts?.done?.({ ok: false }) }
    x.onabort = () => { voiceUploads.delete(key); opts?.done?.({ ok: false, aborted: true }) }
    x.onerror = () => {
      if (opts?.voice !== "audio" || navigator.onLine) return failed("The upload did not get through.")
      // The connection vanished after Stop. Keep the same take and Send promise.
      const resume = () => {
        if (voiceUploads.get(key) === opts) sendFile(chat, key, target, file, name, opts)
      }
      window.addEventListener("online", resume, { once: true })
      patch(chat, key, {
        label: "Waits for the connection, then goes on",
        stop: () => {
          window.removeEventListener("online", resume)
          opts.done?.({ ok: false, aborted: true })
        },
      })
    }
    x.onload = () => {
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
