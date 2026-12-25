/** Where a message is written: the text stays as a draft, files go up at once, and sending does not wait for them. */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { hide } from "../secret.ts"
import { attachActive, startAttach, type AttachFile } from "./attach.ts"
import { Dictation, notifySent, sendVoiceLater, usePendingVoice } from "./dictation.tsx"
import { holds, useLive } from "./live.ts"
import { enqueue, makeId, parseDraftReply, removeQueued, useOutbox, type DraftReply, type OutboxItem, type Target } from "./outbox.ts"
import { ComposerReplyBar, OutboxReplyLine } from "./reply.tsx"
import { Tray } from "./tray.tsx"
import { go, Icon } from "./ui.tsx"

type File_ = AttachFile
type Box = { text: string; files: File_[]; re?: DraftReply; queued: boolean; note: string }
export type { DraftReply, Target }

// One box for each chat. It lives outside of the page, so uploads go on when somebody looks elsewhere.
const boxes = new Map<string, Box>()
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const sends = new Map<string, () => void>()
let speechOn = false
let unloading = false
if (typeof addEventListener === "function") {
  addEventListener("pagehide", () => { unloading = true })
  addEventListener("pageshow", () => { unloading = false })
}
let pendingFocus: { chat: string; atEndOfFirstLine?: boolean } | undefined

const fields = new Map<string, HTMLTextAreaElement>()
function box(chat: string): Box {
  let b = boxes.get(chat)
  if (!b) {
    let files: File_[] = [], text = "", re: DraftReply | undefined
    try {
      const raw = JSON.parse(localStorage.getItem(`files ${chat}`) ?? "[]")
      if (Array.isArray(raw)) {
        files = raw.flatMap((f): File_[] => {
          if (!f || typeof f !== "object") return []
          if (typeof f.id === "string" && f.pending !== true) {
            return [{ key: typeof f.key === "string" ? f.key : makeId(), name: String(f.name ?? "file"), type: String(f.type ?? "application/octet-stream"), size: Number(f.size ?? 0), id: f.id, ready: true, part: 1, ...(typeof f.quiet === "string" && { quiet: f.quiet }) }]
          }
          if (f.pending === true) {
            return [{ key: typeof f.key === "string" ? f.key : makeId(), name: String(f.name ?? "file"), type: String(f.type ?? "application/octet-stream"), size: Number(f.size ?? 0), ready: false, part: 0, error: "This file was still on its way. Choose it again.", retry: false }]
          }
          return []
        })
      }
    } catch {}
    try { text = localStorage.getItem(`draft ${chat}`) ?? "" } catch {}
    try { re = parseDraftReply(JSON.parse(localStorage.getItem(`reply ${chat}`) ?? "null")) } catch {}
    boxes.set(chat, b = { text, files, re, queued: false, note: "" })
  }
  return b
}
function change(chat: string, x: Partial<Box>) {
  const next = { ...box(chat), ...x }
  boxes.set(chat, next)
  if (!unloading) try {
    const draft = hide(next.text)
    if (draft) localStorage.setItem(`draft ${chat}`, draft); else localStorage.removeItem(`draft ${chat}`)
    const saved: Record<string, unknown>[] = []
    for (const f of next.files) {
      if (f.ready && f.id) saved.push({ key: f.key, name: f.name, type: f.type, size: f.size, id: f.id, ...(f.quiet && { quiet: f.quiet }) })
      else if (!f.ready && !f.error) saved.push({ key: f.key, name: f.name, type: f.type, size: f.size, pending: true })
    }
    if (saved.length) localStorage.setItem(`files ${chat}`, JSON.stringify(saved)); else localStorage.removeItem(`files ${chat}`)
    if (next.re) localStorage.setItem(`reply ${chat}`, JSON.stringify({ ...next.re, text: hide(next.re.text) }))
    else localStorage.removeItem(`reply ${chat}`)
  } catch {}
  for (const f of listeners) f()
  if (next.queued && next.files.every(f => f.ready)) sends.get(chat)?.()
}

/** Sets or clears the chosen reply target for one chat, persisted per chat. */
export function setReply(chat: string, re: DraftReply | undefined) {
  change(chat, { re: parseDraftReply(re) })
}

/** Focuses this chat's writing box synchronously inside a user tap/key gesture (required for iOS keyboard). */
export function focusComposer(chat: string): boolean {
  const el = fields.get(chat)
  if (!el || !document.contains(el)) return false
  el.focus()
  return true
}
holds.add(() => attachActive() || [...boxes.values()].some(b => b.files.some(f => !f.ready && !f.error)))
const patch = (chat: string, key: string, x: Partial<File_>) => change(chat, { files: box(chat).files.map(f => f.key === key ? { ...f, ...x } : f) })

/** Runs one file through look, prepare, upload, and (for videos) stills and words. */
function upload(chat: string, target: Target, file: Blob, name: string, heard?: (text?: string) => void, opts?: { skipPrepare?: boolean }) {
  const key = makeId()
  const source = file instanceof File ? file : new File([file], name, { type: file.type || "application/octet-stream" })
  const stop = startAttach({
    chat,
    target,
    file: source,
    name,
    skipPrepare: opts?.skipPrepare,
    speechEnabled: () => speechOn,
    heard,
    patch: x => patch(chat, key, x),
    onError: (why, canRetry) => { change(chat, { queued: false }); patch(chat, key, { error: why, retry: canRetry, label: undefined }) },
  })
  change(chat, {
    note: "",
    files: [...box(chat).files, { key, name, type: source.type || "application/octet-stream", size: source.size, ready: false, part: 0, label: "Waiting…", source, target, skipPrepare: opts?.skipPrepare, heard, stop }],
  })
}
function retry(chat: string, f: File_) {
  if (!f.source || !f.target) return
  if (f.preview) URL.revokeObjectURL(f.preview)
  const stop = startAttach({
    chat,
    target: f.target,
    file: f.source,
    name: f.source.name || f.name,
    skipPrepare: f.skipPrepare,
    speechEnabled: () => speechOn,
    heard: f.heard,
    patch: x => patch(chat, f.key, x),
    onError: (why, canRetry) => { change(chat, { queued: false }); patch(chat, f.key, { error: why, retry: canRetry, label: undefined }) },
  })
  patch(chat, f.key, { name: f.source.name || f.name, type: f.source.type || f.type, size: f.source.size, id: undefined, ready: false, part: 0, label: "Waiting…", quiet: undefined, preview: undefined, blob: undefined, error: undefined, retry: undefined, stop })
}
/** Sends one voice recording. The answer of the server may carry the words of a recording. */
function uploadVoice(chat: string, target: Target, file: Blob, name: string, voice?: "done" | "later", done?: (res: { ok: boolean; text?: string; aborted?: boolean }) => void) {
  const key = makeId(), type = file.type || "application/octet-stream"
  const x = new XMLHttpRequest()
  const where = target.room ? `room=${encodeURIComponent(target.room)}` : `project=${encodeURIComponent(target.project!)}`
  const mode = voice ? `&voice=${encodeURIComponent(voice)}` : ""
  change(chat, { note: "", files: [...box(chat).files, { key, name, type, size: file.size, ready: false, part: 0, preview: /^(image|video)\//.test(type) ? URL.createObjectURL(file) : undefined, stop: () => x.abort() }] })
  x.open("POST", `/media?name=${encodeURIComponent(name)}&${where}${mode}`)
  x.setRequestHeader("content-type", type)
  x.upload.onprogress = e => { if (e.lengthComputable) patch(chat, key, { part: e.loaded / e.total }) }
  const failed = (why: string) => { change(chat, { queued: false }); patch(chat, key, { error: why, label: undefined }); done?.({ ok: false }) }
  x.onabort = () => done?.({ ok: false, aborted: true })
  x.onerror = () => failed("The upload did not get through.")
  x.onload = () => {
    let r: any
    try { r = JSON.parse(x.responseText) } catch {}
    const id = r?.id ?? r?.media?.id
    if (x.status >= 300 || typeof id !== "string") return failed(r?.wrong ?? r?.error ?? (x.responseText.slice(0, 200) || `Ichor did not take the file (${x.status}).`))
    patch(chat, key, { id, ready: true, part: 1, label: undefined })
    done?.({ ok: true, text: typeof r.text === "string" ? r.text : r.media?.text })
  }
  x.send(file)
}
function drop(chat: string, f: File_) {
  f.stop?.()
  if (f.preview) URL.revokeObjectURL(f.preview)
  const next = box(chat).files.filter(x => x.key !== f.key)
  change(chat, { files: next, ...(box(chat).queued && !next.length && !box(chat).text.trim() ? { queued: false } : {}) })
}

/** Attaches a marked picture copy without resizing or re-encoding it again, with an optional quest prefix line. */
export function attachMarked(chat: string, target: Target, file: File, opts?: { prefix?: string; open?: string }): true | string {
  const cur = box(chat)
  if (cur.files.length >= 10) return "A message takes 10 files at most. Remove one first."
  if (opts?.prefix) {
    const old = cur.text
    const trimmedPrefix = opts.prefix.trimEnd()
    const nextText = !old.trim()
      ? opts.prefix
      : old.startsWith(trimmedPrefix)
        ? old
        : `${opts.prefix}\n${old}`.slice(0, 20_000)
    if (nextText !== old) change(chat, { text: nextText, queued: false })
  }
  upload(chat, target, file, file.name, undefined, { skipPrepare: true })
  if (opts?.open) {
    pendingFocus = { chat, atEndOfFirstLine: !!opts.prefix }
    go(opts.open)
  }
  return true
}

export function Outbox({ chat, open, onEdit }: { chat: string; open: boolean; onEdit?: (m: OutboxItem) => void }) {
  const live = useLive()
  const queued = useOutbox()
  const waiting = queued.filter(m => m.person === live.me?.id && m.chat === chat)
  const [, tick] = useState(0)
  const clock = Date.now()
  const soon = open ? waiting.filter(m => !m.wrong).map(m => m.at + 1000 - clock).filter(ms => ms > 0) : []
  const delay = soon.length ? Math.min(...soon) : 0
  useEffect(() => {
    if (!delay) return
    const t = setTimeout(() => tick(n => n + 1), delay + 20)
    return () => clearTimeout(t)
  }, [delay, waiting])
  const shown = waiting.filter(m => m.wrong || !open || clock - m.at >= 1000)
  if (!shown.length) return null
  return <ul className="outbox" aria-label="Messages waiting to send">
    {shown.map(m => {
      const count = m.media?.length ?? 0
      const label = m.text || (count === 1 ? (m.files?.[0]?.name ?? "1 attached file") : `${count} attached files`)
      return <li key={m.id} data-wrong={m.wrong ? true : undefined} role="status">
        <div className="outbox-body">
          {m.re && <OutboxReplyLine re={m.re} />}
          <span className="outbox-text">{label}{m.text && count > 0 ? ` (${count} ${count === 1 ? "file" : "files"})` : ""}</span>
          <small className="outbox-state">{m.wrong ?? (open ? "Sending" : "Waits for the connection")}</small>
        </div>
        {m.wrong && <span className="outbox-actions">
          {onEdit && <button type="button" className="quiet" onClick={() => onEdit(m)}>Edit</button>}
          <button type="button" className="quiet" onClick={() => removeQueued(m.id)}>Delete</button>
        </span>}
      </li>
    })}
  </ul>
}

/** Adds shared text after any existing draft and starts uploading files for a chat, without sending. */
export function fill(chat: string, target: Target, x: { text?: string; files?: File[] }) {
  const added = x.text?.trim() ?? ""
  if (added) {
    const old = box(chat).text
    const text = (old.trim() ? `${old.trimEnd()}\n\n${added}` : added).slice(0, 20_000)
    change(chat, { text, queued: false })
  }
  for (const f of x.files ?? []) {
    if (box(chat).files.length >= 10) { change(chat, { note: "A message takes 10 files at most." }); break }
    upload(chat, target, f, f.name || `shared.${f.type.split("/")[1] ?? "bin"}`)
  }
}

export function Composer({ chat, target, names, placeholder, speech, open, onTyping }: { chat: string; target: (text: string) => Target; names: string[]; placeholder: string; speech: boolean; open: boolean; onTyping?: () => void }) {
  const b = useSyncExternalStore(subscribe, () => box(chat))
  const field = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [at, setAt] = useState<{ from: number; word: string; on: number } | undefined>()
  const found = at ? names.filter(n => n.toLowerCase().startsWith(at.word.toLowerCase())).slice(0, 6) : []
  const live = useLive()
  speechOn = speech
  const pendingVoice = usePendingVoice(chat)

  useEffect(() => {
    if (pendingFocus?.chat !== chat) return
    const want = pendingFocus
    pendingFocus = undefined
    requestAnimationFrame(() => {
      const t = field.current
      if (!t) return
      t.focus()
      if (want.atEndOfFirstLine) {
        const nl = t.value.indexOf("\n")
        const pos = nl === -1 ? t.value.length : nl
        t.selectionStart = t.selectionEnd = pos
      }
    })
  }, [chat, b.text])

  const add = (files: Iterable<File>) => {
    for (const f of files) {
      if (box(chat).files.length >= 10) { change(chat, { note: "A message takes 10 files at most." }); break }
      upload(chat, target(box(chat).text), f, f.name || `pasted.${f.type.split("/")[1] ?? "bin"}`)
    }
    field.current?.focus()
  }
  const send = () => {
    if (pendingVoice) sendVoiceLater(chat)
    const now = box(chat), text = now.text.trim(), media = now.files.filter(f => !f.error)
    if (!text && !media.length) return
    if (media.some(f => !f.ready)) return change(chat, { queued: true })
    if (now.files.some(f => f.error)) return change(chat, { queued: false, note: "Remove the file that failed, then send." })
    const res = enqueue({
      person: live.me?.id,
      chat,
      target,
      text,
      files: media.map(({ id, name, type, size }) => ({ id: id!, name, type, size })),
      re: now.re,
    })
    if (!res.ok) return change(chat, { queued: false, note: res.note })
    notifySent(chat, text)
    // The previews of the browser end here; a file that comes back shows from the server.
    for (const f of now.files) if (f.preview) URL.revokeObjectURL(f.preview)
    change(chat, { text: "", files: [], re: undefined, queued: false, note: "" })
  }
  sends.set(chat, send)

  const editQueued = (m: OutboxItem) => {
    const cur = box(chat)
    if (cur.text.trim() || cur.files.length) {
      change(chat, { note: "Clear what you are writing first to edit that message." })
      field.current?.focus()
      return
    }
    removeQueued(m.id)
    const files: File_[] = (m.media ?? []).map(id => {
      const info = m.files?.find(f => f.id === id) ?? live.media.find(x => x.id === id)
      return { key: makeId(), id, name: info?.name ?? "Attached file", type: info?.type ?? "application/octet-stream", size: info?.size ?? 0, ready: true, part: 1 }
    })
    change(chat, { text: m.text, files, re: m.re, queued: false, note: "" })
    field.current?.focus()
  }

  // Files can be pasted and dropped anywhere while the chat is open.
  useEffect(() => {
    let deep = 0
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files")
    const enter = (e: DragEvent) => { if (files(e)) { deep++; setDragging(true) } }
    const leave = (e: DragEvent) => { if (files(e) && --deep <= 0) { deep = 0; setDragging(false) } }
    const over = (e: DragEvent) => { if (files(e)) e.preventDefault() }
    const dropped = (e: DragEvent) => { if (!files(e)) return; e.preventDefault(); deep = 0; setDragging(false); add(e.dataTransfer!.files) }
    const paste = (e: ClipboardEvent) => { const got = e.clipboardData?.files; if (got?.length) { e.preventDefault(); add(got) } }
    const slash = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || (e.target as Element).closest?.("input, textarea, select")) return
      e.preventDefault(); field.current?.focus()
    }
    addEventListener("dragenter", enter); addEventListener("dragleave", leave); addEventListener("dragover", over); addEventListener("drop", dropped)
    addEventListener("paste", paste); addEventListener("keydown", slash)
    return () => {
      removeEventListener("dragenter", enter); removeEventListener("dragleave", leave); removeEventListener("dragover", over); removeEventListener("drop", dropped)
      removeEventListener("paste", paste); removeEventListener("keydown", slash)
    }
  }, [chat])

  useLayoutEffect(() => {
    const t = field.current
    if (!t) return
    fields.set(chat, t)
    return () => { if (fields.get(chat) === t) fields.delete(chat) }
  }, [chat])

  useLayoutEffect(() => {
    const t = field.current
    if (!t) return
    t.style.height = "auto"
    t.style.height = `${Math.min(t.scrollHeight, Math.max(96, innerHeight * 0.34))}px`
  }, [b.text, chat])

  const look = (t: HTMLTextAreaElement) => {
    const before = t.value.slice(0, t.selectionStart), m = names.length ? /(?:^|\s)@([^\s@]{0,30})$/.exec(before) : null
    setAt(m ? { from: before.length - m[1]!.length, word: m[1]!, on: 0 } : undefined)
  }
  const pick = (name: string) => {
    const t = field.current!, end = at!.from + at!.word.length
    change(chat, { text: `${b.text.slice(0, at!.from)}${name} ${b.text.slice(end)}` })
    setAt(undefined)
    requestAnimationFrame(() => { t.focus(); t.selectionStart = t.selectionEnd = at!.from + name.length + 1 })
  }

  return <form className="say" onMouseDown={e => { if ((e.target as Element).closest("button")) e.preventDefault() }} onSubmit={e => { e.preventDefault(); send() }}>
    {dragging && <div className="drop">Drop to attach</div>}
    {found.length > 0 && <ul className="mentions" role="listbox" aria-label="People and Gods">
      {found.map((n, i) => <li key={n} role="option" aria-selected={i === at!.on}><button type="button" tabIndex={-1} onMouseDown={e => { e.preventDefault(); pick(n) }}>@{n}</button></li>)}
    </ul>}
    <Outbox chat={chat} open={open} onEdit={editQueued} />
    <Tray files={b.files} onDrop={f => drop(chat, f)} onRetry={f => retry(chat, f)} onAttachMarked={file => attachMarked(chat, target(box(chat).text), file)} />
    {b.re && <ComposerReplyBar re={b.re} onCancel={() => { change(chat, { re: undefined }); field.current?.focus() }} />}
    <div className="write">
      <input ref={picker} type="file" multiple hidden onChange={e => { add(e.target.files ?? []); e.target.value = "" }} />
      <button type="button" className="icon-button" aria-label="Attach files" title="Attach files" onClick={() => picker.current!.click()}><Icon name="clip" /></button>
      <textarea ref={field} value={b.text} rows={1} maxLength={20_000} placeholder={placeholder} aria-label="Message" enterKeyHint="send"
        onChange={e => { change(chat, { text: e.target.value, note: "", queued: false }); look(e.target); onTyping?.() }}
        onClick={e => look(e.currentTarget)} onBlur={() => setAt(undefined)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (found.length) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); return setAt({ ...at!, on: (at!.on + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length }) }
            if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); return pick(found[at!.on] ?? found[0]!) }
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return setAt(undefined) }
          }
          if (e.key === "Escape") e.currentTarget.blur()
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send() }
        }} />
      <button className="send" aria-label="Send" title="Send (Enter)" disabled={!b.text.trim() && !b.files.length && !pendingVoice}><Icon name="send" /></button>
    </div>
    {speech && <Dictation
      field={chat}
      target={() => target(box(chat).text)}
      value={b.text}
      onChange={text => { change(chat, { text, note: "", queued: false }); onTyping?.() }}
      textarea={field}
      onSend={send}
      onRecording={(blob, name, voice) => new Promise(resolve => {
        const cur = box(chat)
        const cleaned = cur.files.filter(f => !(f.error && f.name === name))
        if (cleaned.length !== cur.files.length) change(chat, { files: cleaned })
        if (box(chat).files.length >= 10) { change(chat, { note: "A message takes 10 files at most." }); return resolve({ ok: false }) }
        uploadVoice(chat, target(box(chat).text), blob, name, voice, resolve)
      })}
      primary
    />}
    {(b.note || b.queued || !open) && <small className="note" role="status">{b.note || (b.queued ? "Sends when the files are through." : "No connection. Messages you send wait here and go out by themselves.")}</small>}
  </form>
}
