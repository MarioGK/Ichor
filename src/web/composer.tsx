/** Where a message is written: the text stays as a draft, files go up at once, and sending does not wait for them. */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { sends as sendsNow, useDevice } from "./device.ts"
import { hide } from "../secret.ts"
import { attachDropped, attachPicked, ComposerNotes, FolderButton, mergeNotes, type FolderHooks } from "./attach-folder.tsx"
import { attachActive, startAttach, type AttachFile } from "./attach.ts"
import { fromOutboxFiles, parseTrayFiles, planIncoming, serializeTrayFiles, toStoredFiles } from "./chip.tsx"
import { addCite, clearCites, ComposerCites, getDraftCites, OutboxCites, registerComposerFocus, replaceCites, useDraftCites } from "./cite.tsx"
import { Dictation, notifySent, sendVoiceLater, usePendingVoice, type RecordingMeta } from "./dictation.tsx"
import { holds, useLive } from "./live.ts"
import { enqueue, makeId, parseDraftReply, removeQueued, useOutbox, type DraftCite, type DraftReply, type OutboxItem, type Target } from "./outbox.ts"
import { ComposerReplyBar, OutboxReplyLine } from "./reply.tsx"
import { clearLargeAudioHearing, needsBrowserWords, transcribeLargeAudio } from "./voice-message.tsx"
import { recordingUploads } from "./voice-upload.ts"
import { taken, useVoice } from "./voice/take.ts"
import { Tray } from "./tray.tsx"
import { go, Icon } from "./ui.tsx"

type Box = { text: string; files: AttachFile[]; re?: DraftReply; queued: boolean; notes: string[] }
export { addCite }
export type { DraftCite, DraftReply, Target }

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
    let files: AttachFile[] = [], text = "", re: DraftReply | undefined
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
  if (!unloading) try {
    const draft = hide(next.text)
    if (draft) localStorage.setItem(`draft ${chat}`, draft); else localStorage.removeItem(`draft ${chat}`)
    const saved = serializeTrayFiles(next.files)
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
const wordsAborts = new Map<string, AbortController>()
holds.add(() => attachActive() || [...boxes.values()].some(b => b.files.some(f => !f.ready && !f.error)))
const patch = (chat: string, key: string, x: Partial<AttachFile>) => {
  const cur = box(chat)
  if (!cur.files.some(f => f.key === key)) return
  change(chat, { files: cur.files.map(f => f.key === key ? { ...f, ...x } : f) })
}
const { sendFile, uploadVoice, voiceUploads } = recordingUploads(box, change, patch)
const addNotes = (chat: string, incoming: string[]) => {
  const cur = box(chat).notes, next = mergeNotes(cur, incoming)
  if (next !== cur) change(chat, { notes: next })
}

function runLargeAudioWords(chat: string, key: string, mediaId: string, file: Blob) {
  wordsAborts.get(key)?.abort()
  const ac = new AbortController()
  wordsAborts.set(key, ac)
  let cleared = false
  const clearOnce = () => {
    if (cleared) return Promise.resolve()
    cleared = true
    return clearLargeAudioHearing(mediaId)
  }
  patch(chat, key, {
    stop: () => {
      ac.abort()
      void clearOnce()
    },
  })
  void transcribeLargeAudio(mediaId, file, {
    signal: ac.signal,
    onProgress: p => patch(chat, key, { wordsStatus: p.text, wordsFailed: undefined }),
  }).then(async res => {
    if (wordsAborts.get(key) === ac) wordsAborts.delete(key)
    if (ac.signal.aborted) {
      void clearOnce()
      return
    }
    if (res.ok) {
      patch(chat, key, {
        ready: true,
        part: 1,
        label: undefined,
        stop: undefined,
        source: undefined,
        wordsStatus: undefined,
        wordsFailed: undefined,
      })
    } else {
      await clearOnce()
      patch(chat, key, {
        ready: true,
        part: 1,
        label: undefined,
        stop: undefined,
        source: undefined,
        wordsStatus: undefined,
        wordsFailed: res.error || "The file is attached, but its words are missing.",
      })
    }
  })
}

/** Starts an existing tray entry through look, prepare, resumable upload, and (for videos) stills and words. */
function runAttach(
  chat: string,
  key: string,
  target: Target,
  source: File,
  name: string,
  opts?: { rawName?: string; stem?: string; skipPrepare?: boolean; heard?: (text?: string) => void },
) {
  const stop = startAttach({
    chat,
    target,
    file: source,
    name,
    rawName: opts?.rawName,
    stem: opts?.stem,
    skipPrepare: opts?.skipPrepare,
    speechEnabled: () => speechOn,
    heard: opts?.heard,
    patch: x => {
      if (x.ready && x.id && speechOn && needsBrowserWords({ size: x.size ?? source.size, type: x.type || source.type, kind: x.kind }, x.type)) {
        patch(chat, key, {
          ...x,
          ready: false,
          part: 0.99,
          label: "Listening to the words",
          wordsStatus: "Reading the sound file…",
          wordsFailed: undefined,
        })
        runLargeAudioWords(chat, key, x.id, source)
        return
      }
      patch(chat, key, x)
    },
    onError: (why, canRetry) => { change(chat, { queued: false }); patch(chat, key, { error: why, retry: canRetry, label: undefined, stop: undefined }) },
  })
  patch(chat, key, { stop })
}

/** Runs one file through look, prepare, resumable upload, and (for videos) stills and words. */
function upload(
  chat: string,
  target: Target,
  file: Blob,
  name: string,
  heard?: (text?: string) => void,
  opts?: { rawName?: string; stem?: string; skipPrepare?: boolean },
) {
  const key = makeId()
  const source = file instanceof File ? file : new File([file], name, { type: file.type || "application/octet-stream" })
  change(chat, {
    files: [
      ...box(chat).files,
      {
        key,
        name,
        type: source.type || "application/octet-stream",
        size: source.size,
        ready: false,
        part: 0,
        label: "Waiting…",
        source,
        target,
        rawName: opts?.rawName,
        stem: opts?.stem,
        skipPrepare: opts?.skipPrepare,
        heard,
      },
    ],
  })
  runAttach(chat, key, target, source, name, { rawName: opts?.rawName, stem: opts?.stem, skipPrepare: opts?.skipPrepare, heard })
}

function retry(chat: string, f: AttachFile) {
  const cur = box(chat).files.find(x => x.key === f.key)
  if (!cur || !cur.source || !cur.target || cur.ready) return
  const recording = voiceUploads.get(cur.key)
  if (recording) {
    change(chat, { notes: [] })
    sendFile(chat, cur.key, cur.target, cur.source, cur.name, recording)
    return
  }
  if (cur.preview) URL.revokeObjectURL(cur.preview)
  change(chat, { notes: [] })
  patch(chat, cur.key, {
    name: cur.source.name || cur.name,
    type: cur.source.type || cur.type,
    size: cur.source.size,
    id: undefined,
    ready: false,
    part: 0,
    label: "Waiting…",
    quiet: undefined,
    preview: undefined,
    previewKind: undefined,
    blob: undefined,
    error: undefined,
    retry: undefined,
  })
  runAttach(chat, cur.key, cur.target, cur.source, cur.source.name || cur.name, {
    rawName: cur.rawName,
    stem: cur.stem,
    skipPrepare: cur.skipPrepare,
    heard: cur.heard,
  })
}

function drop(chat: string, f: AttachFile) {
  const wordsAbort = wordsAborts.get(f.key)
  if (wordsAbort) {
    wordsAbort.abort()
    wordsAborts.delete(f.key)
  }
  const takeId = f.takeId ?? voiceUploads.get(f.key)?.takeId
  voiceUploads.delete(f.key)
  f.stop?.()
  if (f.preview) URL.revokeObjectURL(f.preview)
  if (takeId && !f.id) taken(takeId)
  change(chat, { files: box(chat).files.filter(x => x.key !== f.key), queued: false })
}

function take(chat: string, target: Target, incoming: Iterable<File>, fallbackStem: string) {
  const plan = planIncoming(box(chat).files.length, incoming, fallbackStem)
  if (plan.note) addNotes(chat, [plan.note])
  for (const item of plan.accepted) {
    upload(chat, target, item.file, item.name, undefined, { rawName: item.rawName, stem: item.stem })
  }
}

function folderHooks(chat: string, target: Target): FolderHooks {
  return {
    count: () => box(chat).files.length,
    addPacking(name, onStop) {
      const key = makeId()
      change(chat, { files: [...box(chat).files, { key, name, type: "application/zip", size: 0, kind: "zip", ready: false, part: 0, packing: true, target, stop: onStop }] })
      return key
    },
    finishPacking(key, zip) {
      if (!box(chat).files.some(f => f.key === key)) return
      patch(chat, key, { name: zip.name, type: zip.type || "application/zip", size: zip.size, kind: "zip", ready: false, part: 0, packing: false, label: "Waiting…", source: zip, target })
      runAttach(chat, key, target, zip, zip.name, { rawName: zip.name, stem: "folder", skipPrepare: true })
    },
    dropPacking(key, cancelQueued) {
      change(chat, { files: box(chat).files.filter(x => x.key !== key), ...(cancelQueued ? { queued: false } : {}) })
    },
    takeLoose: (files, stem) => take(chat, target, files, stem),
    addNotes: notes => addNotes(chat, notes),
  }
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
  upload(chat, target, file, file.name, undefined, { rawName: file.name, skipPrepare: true })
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
  const activeVoice = useVoice(chat, speech ? live.me?.id : undefined)

  // Show a finished recording in the tray at once after Stop, playable from the device before upload begins.
  useEffect(() => {
    if (!speech) return
    const cur = box(chat)
    const showPending = !!activeVoice && !!activeVoice.recording && !!activeVoice.name && (activeVoice.state === "ending" || activeVoice.state === "waits")
    const stalePending = cur.files.filter(f => f.voicePending && (!showPending || f.takeId !== activeVoice!.id))
    if (stalePending.length) {
      for (const f of stalePending) if (f.preview) URL.revokeObjectURL(f.preview)
      change(chat, { files: cur.files.filter(f => !stalePending.includes(f)) })
    }
    if (showPending && activeVoice?.recording && activeVoice.name) {
      const latest = box(chat)
      const exists = latest.files.some(f => f.takeId === activeVoice.id)
      if (!exists && latest.files.length < 10) {
        const preview = URL.createObjectURL(activeVoice.recording)
        change(chat, {
          files: [
            ...latest.files,
            {
              key: makeId(),
              takeId: activeVoice.id,
              voicePending: true,
              name: activeVoice.name,
              type: activeVoice.recording.type || "audio/wav",
              size: activeVoice.recording.size,
              kind: "sound",
              part: 0,
              seconds: activeVoice.seconds,
              peaks: activeVoice.peaks,
              preview,
              previewKind: "sound",
              ready: false,
              target: targetRef.current(latest.text),
            },
          ],
        })
      }
    }
  }, [speech, chat, activeVoice])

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
    if (now.files.some(f => !f.ready)) return change(chat, { queued: true })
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

  return <form className="say" onMouseDown={e => { if ((e.target as Element).closest("button")) e.preventDefault() }} onSubmit={e => { e.preventDefault(); send() }}>
    {dragging && <div className="drop">Drop to attach</div>}
    {found.length > 0 && <ul className="mentions" role="listbox" aria-label="People and Gods">
      {found.map((n, i) => <li key={n} role="option" aria-selected={i === at!.on}><button type="button" tabIndex={-1} onMouseDown={e => { e.preventDefault(); pick(n) }}>@{n}</button></li>)}
    </ul>}
    <Outbox chat={chat} open={open} onEdit={editQueued} />
    <Tray files={b.files} onDrop={f => drop(chat, f)} onRetry={f => retry(chat, f)} onAttachMarked={file => attachMarked(chat, target(box(chat).text), file)} />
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
      onRecording={(blob, name, voice, meta?: RecordingMeta) => new Promise(resolve => {
        const cur = box(chat)
        const hasSame = Boolean(meta?.takeId && cur.files.some(f => !f.id && f.takeId === meta.takeId))
        if (!hasSame) {
          const cleaned = cur.files.filter(f => !(f.error && f.name === name))
          if (cleaned.length !== cur.files.length) change(chat, { files: cleaned })
          if (box(chat).files.length >= 10) { addNotes(chat, ["A message takes 10 files at most."]); return resolve({ ok: false }) }
        }
        uploadVoice(chat, targetRef.current(box(chat).text), blob, name, {
          voice,
          takeId: meta?.takeId,
          seconds: meta?.seconds,
          peaks: meta?.peaks,
          done: resolve,
        })
      })}
      primary
    />}
    <ComposerNotes notes={b.notes} queued={b.queued} open={open} />
  </form>
}
