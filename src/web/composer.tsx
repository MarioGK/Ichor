/** Where a message is written: the text stays as a draft, files go up at once, and sending does not wait for them. */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { sends as sendsNow, useDevice } from "./device.ts"
import { hide } from "../secret.ts"
import { attachDropped, attachPicked, ComposerNotes, FolderButton, mergeNotes, type FolderHooks } from "./attach-folder.tsx"
import { fromOutboxFiles, inspectHead, parseTrayFiles, parseUploadResponse, planIncoming, serializeTrayFiles, toStoredFiles, Tray, type TrayFile } from "./chip.tsx"
import { addCite, clearCites, ComposerCites, getDraftCites, OutboxCites, registerComposerFocus, replaceCites, useDraftCites } from "./cite.tsx"
import { Dictation, notifySent, sendVoiceLater, usePendingVoice } from "./dictation.tsx"
import { holds, useLive } from "./live.ts"
import { enqueue, makeId, parseDraftReply, removeQueued, useOutbox, type DraftCite, type DraftReply, type OutboxItem, type Target } from "./outbox.ts"
import { ComposerReplyBar, OutboxReplyLine } from "./reply.tsx"
import { Icon } from "./ui.tsx"

type Box = { text: string; files: TrayFile[]; re?: DraftReply; queued: boolean; notes: string[] }
export { addCite }
export type { DraftCite, DraftReply, Target }

// One box for each chat. It lives outside of the page, so uploads go on when somebody looks elsewhere.
const boxes = new Map<string, Box>()
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const sends = new Map<string, () => void>()
const fields = new Map<string, HTMLTextAreaElement>()
function box(chat: string): Box {
  let b = boxes.get(chat)
  if (!b) {
    let files: TrayFile[] = [], text = "", re: DraftReply | undefined
    try { files = parseTrayFiles(JSON.parse(localStorage.getItem(`files ${chat}`) ?? "[]"), makeId) } catch {}
    try { text = localStorage.getItem(`draft ${chat}`) ?? "" } catch {}
    try { re = parseDraftReply(JSON.parse(localStorage.getItem(`reply ${chat}`) ?? "null")) } catch {}
    boxes.set(chat, b = { text, files, re, queued: false, notes: [] })
  }
  return b
}
function change(chat: string, x: Partial<Box>) {
  const next = { ...box(chat), ...x }
  boxes.set(chat, next)
  try {
    const draft = hide(next.text)
    if (draft) localStorage.setItem(`draft ${chat}`, draft); else localStorage.removeItem(`draft ${chat}`)
    const done = serializeTrayFiles(next.files)
    if (done.length) localStorage.setItem(`files ${chat}`, JSON.stringify(done)); else localStorage.removeItem(`files ${chat}`)
    if (next.re) localStorage.setItem(`reply ${chat}`, JSON.stringify({ ...next.re, text: hide(next.re.text) }))
    else localStorage.removeItem(`reply ${chat}`)
  } catch {}
  for (const f of listeners) f()
  if (next.queued && next.files.every(f => f.id)) sends.get(chat)?.()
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
type UploadDone = (res: { ok: boolean; text?: string; aborted?: boolean }) => void
type UploadOpts = { voice?: "done" | "later"; done?: UploadDone }
const voiceUploads = new Map<string, UploadOpts>()
holds.add(() => [...boxes.values()].some(b => b.files.some(f => !f.id && !f.error)))
const patch = (chat: string, key: string, x: Partial<TrayFile>) => change(chat, { files: box(chat).files.map(f => f.key === key ? { ...f, ...x } : f) })
const addNotes = (chat: string, incoming: string[]) => {
  const cur = box(chat).notes, next = mergeNotes(cur, incoming)
  if (next !== cur) change(chat, { notes: next })
}

function sendFile(chat: string, key: string, target: Target, file: Blob, name: string, opts?: UploadOpts) {
  const x = new XMLHttpRequest()
  const where = `project=${encodeURIComponent(target.project!)}`
  const mode = opts?.voice ? `&voice=${encodeURIComponent(opts.voice)}` : ""
  patch(chat, key, { error: undefined, part: 0, stop: () => x.abort() })
  x.open("POST", `/media?name=${encodeURIComponent(name)}&${where}${mode}`)
  x.setRequestHeader("content-type", file.type || "application/octet-stream")
  x.upload.onprogress = e => { if (e.lengthComputable && e.total > 0) patch(chat, key, { part: e.loaded / e.total }) }
  const failed = (why: string) => { change(chat, { queued: false }); patch(chat, key, { error: why, part: 0, stop: undefined }); opts?.done?.({ ok: false }) }
  x.onabort = () => { voiceUploads.delete(key); opts?.done?.({ ok: false, aborted: true }) }
  x.onerror = () => failed("The upload did not get through.")
  x.onload = () => {
    const cur = box(chat).files.find(f => f.key === key)
    if (!cur) { voiceUploads.delete(key); opts?.done?.({ ok: false, aborted: true }); return }
    const out = parseUploadResponse(x.responseText, x.status, cur)
    if (!out.ok) return failed(out.error)
    voiceUploads.delete(key)
    if (out.revokePreview && cur.preview) URL.revokeObjectURL(cur.preview)
    patch(chat, key, out.patch)
    opts?.done?.({ ok: true, text: out.heard })
  }
  x.send(file)
}

function startUpload(chat: string, key: string, target: Target, file: Blob, rawName: string, stem: string, opts?: UploadOpts) {
  let cancelled = false
  patch(chat, key, { stop: () => { cancelled = true } })
  void inspectHead(file, rawName, stem).then(info => {
    if (cancelled || !box(chat).files.some(f => f.key === key)) {
      if (info.preview) URL.revokeObjectURL(info.preview)
      voiceUploads.delete(key)
      opts?.done?.({ ok: false, aborted: true })
      return
    }
    patch(chat, key, info)
    sendFile(chat, key, target, file, info.name, opts)
  }).catch(() => {
    if (cancelled || !box(chat).files.some(f => f.key === key)) {
      voiceUploads.delete(key)
      opts?.done?.({ ok: false, aborted: true })
      return
    }
    change(chat, { queued: false })
    patch(chat, key, { error: "Could not read that file.", part: 0, stop: undefined })
    opts?.done?.({ ok: false })
  })
}

/** Sends one file. First 4 KB decide any local preview; the server answer decides final kind, odd and macros. */
function upload(chat: string, target: Target, file: Blob, name: string, opts?: UploadOpts, rawName = name, stem = "file") {
  const key = makeId(), type = file.type || "application/octet-stream"
  if (opts) voiceUploads.set(key, opts)
  change(chat, { files: [...box(chat).files, { key, name, type, size: file.size, part: 0, file, target }] })
  startUpload(chat, key, target, file, rawName, stem, opts)
}

function retry(chat: string, f: TrayFile) {
  const cur = box(chat).files.find(x => x.key === f.key)
  if (!cur || !cur.file || !cur.target || cur.id) return
  change(chat, { notes: [] })
  sendFile(chat, cur.key, cur.target, cur.file, cur.name, voiceUploads.get(cur.key))
}

function drop(chat: string, f: TrayFile) {
  voiceUploads.delete(f.key)
  f.stop?.()
  if (f.preview) URL.revokeObjectURL(f.preview)
  change(chat, { files: box(chat).files.filter(x => x.key !== f.key), queued: false })
}

function take(chat: string, target: Target, incoming: Iterable<File>, fallbackStem: string) {
  const plan = planIncoming(box(chat).files.length, incoming, fallbackStem)
  if (plan.note) addNotes(chat, [plan.note])
  for (const item of plan.accepted) upload(chat, target, item.file, item.name, undefined, item.rawName, item.stem)
}

function folderHooks(chat: string, target: Target): FolderHooks {
  return {
    count: () => box(chat).files.length,
    addPacking(name, onStop) {
      const key = makeId()
      change(chat, { files: [...box(chat).files, { key, name, type: "application/zip", size: 0, kind: "zip", part: 0, packing: true, target, stop: onStop }] })
      return key
    },
    finishPacking(key, zip) {
      if (!box(chat).files.some(f => f.key === key)) return
      patch(chat, key, { name: zip.name, type: zip.type || "application/zip", size: zip.size, kind: "zip", part: 0, packing: false, file: zip, target })
      startUpload(chat, key, target, zip, zip.name, "folder")
    },
    dropPacking(key, cancelQueued) {
      change(chat, { files: box(chat).files.filter(x => x.key !== key), ...(cancelQueued ? { queued: false } : {}) })
    },
    takeLoose: (files, stem) => take(chat, target, files, stem),
    addNotes: notes => addNotes(chat, notes),
  }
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
      const citeCount = m.cites?.length ?? 0
      const label = m.text
        || (count > 0
          ? (count === 1 ? (m.files?.[0]?.name ?? "1 attached file") : `${count} attached files`)
          : citeCount === 1
            ? "Cited a passage"
            : citeCount > 1
              ? `Cited ${citeCount} passages`
              : "")
      return <li key={m.id} data-wrong={m.wrong ? true : undefined} role="status">
        <div className="outbox-body">
          {m.re && <OutboxReplyLine re={m.re} />}
          {m.cites?.length ? <OutboxCites cites={m.cites} /> : null}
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
  if (x.files?.length) take(chat, target, x.files, "shared")
}

export function Composer({ chat, target, names, placeholder, speech, open, onTyping }: { chat: string; target: (text: string) => Target; names: string[]; placeholder: string; speech: boolean; open: boolean; onTyping?: () => void }) {
  const b = useSyncExternalStore(subscribe, () => box(chat))
  const cites = useDraftCites(chat)
  const field = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null)
  const targetRef = useRef(target)
  targetRef.current = target
  const [dragging, setDragging] = useState(false)
  const [at, setAt] = useState<{ from: number; word: string; on: number } | undefined>()
  const found = at ? names.filter(n => n.toLowerCase().startsWith(at.word.toLowerCase())).slice(0, 6) : []
  const live = useLive(), { enter } = useDevice()
  const pendingVoice = usePendingVoice(chat)

  const add = (files: Iterable<File>, stem = "file") => {
    take(chat, targetRef.current(box(chat).text), files, stem)
    field.current?.focus()
  }
  const send = () => {
    if (pendingVoice) sendVoiceLater(chat)
    const now = box(chat), text = now.text.trim(), nowCites = getDraftCites(chat)
    if (!text && !now.files.length && !nowCites.length) return
    if (now.files.some(f => f.error)) {
      addNotes(chat, ["Try again or remove the file that failed, then send."])
      return change(chat, { queued: false })
    }
    if (now.files.some(f => !f.id)) return change(chat, { queued: true })
    const res = enqueue({
      person: live.me?.id,
      chat,
      target,
      text,
      files: toStoredFiles(now.files),
      re: now.re,
      cites: nowCites,
    })
    if (!res.ok) {
      addNotes(chat, [res.note])
      return change(chat, { queued: false })
    }
    notifySent(chat, text)
    // The previews of the browser end here; a file that comes back shows from the server.
    for (const f of now.files) if (f.preview) URL.revokeObjectURL(f.preview)
    clearCites(chat)
    change(chat, { text: "", files: [], re: undefined, queued: false, notes: [] })
  }
  sends.set(chat, send)

  const editQueued = (m: OutboxItem) => {
    const cur = box(chat)
    if (cur.text.trim() || cur.files.length || getDraftCites(chat).length) {
      addNotes(chat, ["Clear what you are writing first to edit that message."])
      field.current?.focus()
      return
    }
    removeQueued(m.id)
    const files = fromOutboxFiles(m.media, m.files, live.media, makeId)
    replaceCites(chat, m.cites ?? [])
    change(chat, { text: m.text, files, re: m.re, queued: false, notes: [] })
    field.current?.focus()
  }

  // Files can be pasted and dropped anywhere while the chat is open.
  useEffect(() => {
    let deep = 0
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files")
    const enter = (e: DragEvent) => { if (files(e)) { deep++; setDragging(true) } }
    const leave = (e: DragEvent) => { if (files(e) && --deep <= 0) { deep = 0; setDragging(false) } }
    const over = (e: DragEvent) => { if (files(e)) e.preventDefault() }
    const onDrop = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      deep = 0
      setDragging(false)
      attachDropped(e.dataTransfer, folderHooks(chat, targetRef.current(box(chat).text)))
      field.current?.focus()
    }
    const paste = (e: ClipboardEvent) => {
      const direct = e.clipboardData?.files
      const got = direct?.length
        ? [...direct]
        : [...(e.clipboardData?.items ?? [])].filter(i => i.kind === "file").map(i => i.getAsFile()).filter((f): f is File => f !== null)
      if (got.length) { e.preventDefault(); add(got, "pasted") }
    }
    const slash = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || (e.target as Element).closest?.("input, textarea, select")) return
      e.preventDefault(); field.current?.focus()
    }
    addEventListener("dragenter", enter); addEventListener("dragleave", leave); addEventListener("dragover", over); addEventListener("drop", onDrop)
    addEventListener("paste", paste); addEventListener("keydown", slash)
    return () => {
      removeEventListener("dragenter", enter); removeEventListener("dragleave", leave); removeEventListener("dragover", over); removeEventListener("drop", onDrop)
      removeEventListener("paste", paste); removeEventListener("keydown", slash)
    }
  }, [chat])

  useLayoutEffect(() => {
    const t = field.current
    if (!t) return
    fields.set(chat, t)
    const offFocus = registerComposerFocus(chat, () => t.focus())
    return () => {
      offFocus()
      if (fields.get(chat) === t) fields.delete(chat)
    }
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

  return <form className="say" onSubmit={e => { e.preventDefault(); send() }}>
    {dragging && <div className="drop">Drop to attach</div>}
    {found.length > 0 && <ul className="mentions" role="listbox" aria-label="People and Gods">
      {found.map((n, i) => <li key={n} role="option" aria-selected={i === at!.on}><button type="button" tabIndex={-1} onMouseDown={e => { e.preventDefault(); pick(n) }}>@{n}</button></li>)}
    </ul>}
    <Outbox chat={chat} open={open} onEdit={editQueued} />
    <Tray files={b.files} onRemove={f => drop(chat, f)} onRetry={f => retry(chat, f)} />
    {b.re && <ComposerReplyBar re={b.re} onCancel={() => { change(chat, { re: undefined }); field.current?.focus() }} />}
    <ComposerCites
      chat={chat}
      projectId={chat}
      onReturnFocus={() => field.current?.focus()}
    />
    <div className="write">
      <input ref={picker} type="file" multiple hidden onChange={e => { add(e.target.files ?? [], "file"); e.target.value = "" }} />
      <button type="button" className="icon-button" aria-label="Attach files" title="Attach files" onClick={() => picker.current!.click()}><Icon name="clip" /></button>
      <FolderButton onPick={chosen => { attachPicked(chosen, folderHooks(chat, targetRef.current(box(chat).text))); field.current?.focus() }} />
      <textarea ref={field} value={b.text} rows={1} maxLength={20_000} placeholder={placeholder} aria-label="Message" enterKeyHint={enter === "send" ? "send" : "enter"}
        onChange={e => { change(chat, { text: e.target.value, queued: false }); look(e.target); onTyping?.() }}
        onClick={e => look(e.currentTarget)} onBlur={() => setAt(undefined)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (found.length) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); return setAt({ ...at!, on: (at!.on + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length }) }
            if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); return pick(found[at!.on] ?? found[0]!) }
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return setAt(undefined) }
          }
          if (e.key === "Escape") e.currentTarget.blur()
          if (sendsNow(e)) { e.preventDefault(); send() }
        }} />
      <button className="send" aria-label="Send" title="Send (Enter)" disabled={!b.text.trim() && !b.files.length && !cites.length && !pendingVoice}><Icon name="send" /></button>
    </div>
    {speech && <Dictation
      field={chat}
      target={() => targetRef.current(box(chat).text)}
      value={b.text}
      onChange={text => { change(chat, { text, notes: [], queued: false }); onTyping?.() }}
      textarea={field}
      onSend={send}
      onRecording={(blob, name, voice) => new Promise(resolve => {
        const cur = box(chat)
        const cleaned = cur.files.filter(f => !(f.error && f.name === name))
        if (cleaned.length !== cur.files.length) change(chat, { files: cleaned })
        if (box(chat).files.length >= 10) { addNotes(chat, ["A message takes 10 files at most."]); return resolve({ ok: false }) }
        upload(chat, targetRef.current(box(chat).text), blob, name, { voice, done: resolve })
      })}
      primary
    />}
    <ComposerNotes notes={b.notes} queued={b.queued} open={open} />
  </form>
}
