/** Where a message is written: the text stays as a draft, files go up at once, and sending does not wait for them. */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { holds, order, useLive } from "./live.ts"
import { Icon, size } from "./ui.tsx"

type File_ = { key: string; name: string; type: string; size: number; id?: string; part: number; preview?: string; error?: string; stop?: () => void }
type Box = { text: string; files: File_[]; queued: boolean; note: string }
export type Target = { project?: string; room?: string }

// One box for each chat. It lives outside of the page, so uploads go on when somebody looks elsewhere.
const boxes = new Map<string, Box>()
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const sends = new Map<string, () => void>()
function box(chat: string): Box {
  let b = boxes.get(chat)
  if (!b) {
    let files: File_[] = []
    try { files = (JSON.parse(localStorage.getItem(`files ${chat}`) ?? "[]") as File_[]).map(f => ({ ...f, part: 1 })) } catch {}
    boxes.set(chat, b = { text: localStorage.getItem(`draft ${chat}`) ?? "", files, queued: false, note: "" })
  }
  return b
}
function change(chat: string, x: Partial<Box>) {
  const next = { ...box(chat), ...x }
  boxes.set(chat, next)
  if (next.text) localStorage.setItem(`draft ${chat}`, next.text); else localStorage.removeItem(`draft ${chat}`)
  const done = next.files.filter(f => f.id).map(({ key, name, type, size, id }) => ({ key, name, type, size, id }))
  if (done.length) localStorage.setItem(`files ${chat}`, JSON.stringify(done)); else localStorage.removeItem(`files ${chat}`)
  for (const f of listeners) f()
  if (next.queued && next.files.every(f => f.id)) sends.get(chat)?.()
}
let recording = false
holds.add(() => recording || [...boxes.values()].some(b => b.files.some(f => !f.id && !f.error)))
const patch = (chat: string, key: string, x: Partial<File_>) => change(chat, { files: box(chat).files.map(f => f.key === key ? { ...f, ...x } : f) })

/** Sends one file. The answer of the server may carry the words of a recording. */
function upload(chat: string, target: Target, file: Blob, name: string, heard?: (text?: string) => void) {
  const key = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`, type = file.type || "application/octet-stream"
  const x = new XMLHttpRequest()
  const where = target.room ? `room=${encodeURIComponent(target.room)}` : `project=${encodeURIComponent(target.project!)}`
  change(chat, { note: "", files: [...box(chat).files, { key, name, type, size: file.size, part: 0, preview: /^(image|video)\//.test(type) ? URL.createObjectURL(file) : undefined, stop: () => x.abort() }] })
  x.open("POST", `/media?name=${encodeURIComponent(name)}&${where}`)
  x.setRequestHeader("content-type", type)
  x.upload.onprogress = e => { if (e.lengthComputable) patch(chat, key, { part: e.loaded / e.total }) }
  const failed = (why: string) => { change(chat, { queued: false }); patch(chat, key, { error: why }) }
  x.onerror = () => failed("The upload did not get through.")
  x.onload = () => {
    let r: any
    try { r = JSON.parse(x.responseText) } catch {}
    const id = r?.id ?? r?.media?.id
    if (x.status >= 300 || typeof id !== "string") return failed(r?.wrong ?? r?.error ?? (x.responseText.slice(0, 200) || `Ichor did not take the file (${x.status}).`))
    patch(chat, key, { id, part: 1 })
    heard?.(typeof r.text === "string" ? r.text : r.media?.text)
  }
  x.send(file)
}
function drop(chat: string, f: File_) {
  f.stop?.()
  if (f.preview) URL.revokeObjectURL(f.preview)
  change(chat, { files: box(chat).files.filter(x => x.key !== f.key) })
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
  const last = useRef<{ chat: string; text: string; files: File_[]; when: number } | undefined>(undefined)
  const live = useLive()
  // Ichor said no right after a send: the words come back, so nothing that was written is lost.
  useEffect(() => {
    const sent = last.current
    if (!live.wrong || !sent || Date.now() - sent.when > 5000 || box(sent.chat).text) return
    if (live.message.some(m => m.from === "you" && m.text === sent.text.trim() && Math.abs(m.at - sent.when) < 60_000)) return
    last.current = undefined
    change(sent.chat, { text: sent.text, files: sent.files })
  }, [live.wrong])

  const add = (files: Iterable<File>) => {
    for (const f of files) {
      if (box(chat).files.length >= 10) { change(chat, { note: "A message takes 10 files at most." }); break }
      upload(chat, target(box(chat).text), f, f.name || `pasted.${f.type.split("/")[1] ?? "bin"}`)
    }
    field.current?.focus()
  }
  const send = () => {
    const now = box(chat), text = now.text.trim(), media = now.files.filter(f => !f.error)
    if (!text && !media.length) return
    if (media.some(f => !f.id)) return change(chat, { queued: true })
    if (now.files.some(f => f.error)) return change(chat, { queued: false, note: "Remove the file that failed, then send." })
    if (!order("say", { ...target(text), text, media: media.length ? media.map(f => f.id!) : undefined })) return change(chat, { queued: false })
    // The previews of the browser end here; a file that comes back shows from the server.
    last.current = { chat, text: now.text, files: now.files.map(f => ({ ...f, preview: undefined })), when: Date.now() }
    for (const f of now.files) if (f.preview) URL.revokeObjectURL(f.preview)
    change(chat, { text: "", files: [], queued: false, note: "" })
  }
  sends.set(chat, send)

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
    {b.files.length > 0 && <ul className="tray" aria-label="Attached">
      {b.files.map(f => <li key={f.key} data-wrong={f.error ? true : undefined}>
        {f.preview && f.type.startsWith("image/") ? <img src={f.preview} alt="" /> : f.preview ? <video src={f.preview} muted preload="metadata" /> : f.id && f.type.startsWith("image/") ? <img src={`/media/${f.id}`} alt="" /> : <span className="kind"><Icon name={f.type.startsWith("audio/") ? "mic" : "file"} /></span>}
        <span className="what"><b>{f.name}</b><small>{f.error ?? (f.id ? size(f.size) : `Uploading, ${Math.round(f.part * 100)}%`)}</small></span>
        {!f.id && !f.error && <i style={{ width: `${f.part * 100}%` }} />}
        <button type="button" className="icon-button" aria-label={`Remove ${f.name}`} onClick={() => drop(chat, f)}><Icon name="close" size={14} /></button>
      </li>)}
    </ul>}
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
      {speech && <Mic onRecorded={(blob, name) => upload(chat, target(box(chat).text), blob, name, text => {
        if (text?.trim()) change(chat, { text: `${box(chat).text ? `${box(chat).text.trimEnd()} ` : ""}${text.trim()}` })
        else change(chat, { note: "The recording is attached. It could not be turned into text." })
        field.current?.focus()
      })} onWrong={note => change(chat, { note })} />}
      <button className="send" aria-label="Send" title="Send (Enter)" disabled={!b.text.trim() && !b.files.length}><Icon name="send" /></button>
    </div>
    {(b.note || b.queued || !open) && <small className="note" role="status">{b.note || (b.queued ? "Sends when the files are through." : "No connection. What you write stays here.")}</small>}
  </form>
}

function Mic({ onRecorded, onWrong }: { onRecorded: (b: Blob, name: string) => void; onWrong: (why: string) => void }) {
  const [since, set] = useState(0), [, tick] = useState(0)
  const rec = useRef<MediaRecorder | undefined>(undefined), keep = useRef(true)
  const end = (use: boolean) => { keep.current = use; if (rec.current?.state === "recording") rec.current.stop() }
  useEffect(() => () => end(false), [])
  useEffect(() => {
    if (!since) return
    const t = setInterval(() => tick(Date.now()), 500)
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); end(false) } }
    addEventListener("keydown", esc, true)
    return () => { clearInterval(t); removeEventListener("keydown", esc, true) }
  }, [since])
  async function start() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return onWrong("This browser cannot record.")
    let stream: MediaStream
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }) } catch { return onWrong("The microphone is not allowed for this page.") }
    const r = new MediaRecorder(stream), parts: Blob[] = []
    r.ondataavailable = e => parts.push(e.data)
    r.onstop = () => {
      recording = false
      for (const t of stream.getTracks()) t.stop()
      set(0)
      const type = (r.mimeType || "audio/webm").split(";")[0]!
      if (keep.current && parts.length) onRecorded(new Blob(parts, { type }), `voice-${new Date().toISOString().slice(0, 19).replaceAll(":", "-")}.${type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm"}`)
    }
    keep.current = true
    rec.current = r
    r.start()
    recording = true
    set(Date.now())
  }
  if (!since) return <button type="button" className="icon-button" aria-label="Record a voice message" title="Record a voice message" onClick={start}><Icon name="mic" /></button>
  const s = Math.floor((Date.now() - since) / 1000)
  return <span className="recording">
    <button type="button" className="icon-button" aria-label="Throw the recording away" title="Throw away (Esc)" onClick={() => end(false)}><Icon name="close" /></button>
    <button type="button" className="rec" aria-label="Stop recording" onClick={() => end(true)}><Icon name="stop" />{Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}</button>
  </span>
}
