/** Where a message is written: the text stays as a draft, files go up at once, and sending does not wait for them. */
import { PlanOpen } from "./game/brainstorm-open.tsx"
import { useAnswerState, type AnswerState } from "./game/answer-editor.ts"
import { AnswerSuggestionControl, useSuggestionEdits, useSuggestionKey } from "./game/answer-suggestion.tsx"
import { replySuggestion } from "./game/reply-suggestion.ts"
import { Button } from "./game/kit.tsx"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { beginAnswer, endAnswer } from "./answer-session.ts"
import { sends as sendsNow, useDevice } from "./device.ts"
import { voiceDeliveryFor } from "../voice-delivery.ts"
import { readerKey, readReplyDraft, saveReplyDraft } from "./reply-draft.ts"
import { attachDropped, attachPicked, ComposerNotes, FolderButton, mergeNotes, type FolderHooks } from "./attach-folder.tsx"
import { attachActive, startAttach, type AttachFile } from "./attach.ts"
import { fromOutboxFiles, parseTrayFiles, planIncoming, serializeTrayFiles, toStoredFiles } from "./chip.tsx"
import { addCite, clearCites, ComposerCites, getDraftCites, OutboxCites, registerComposerFocus, replaceCites, useDraftCites } from "./cite.tsx"
import { localChatSend } from "./game/chat/arrivals.ts"
import { Dictation, notifySent, sendWhenSpoken, type RecordingMeta } from "./dictation.tsx"
import { openGodQuestion, questionVersion } from "./decisions.ts"
import { holds, liveSnapshot, onLive, useLiveStore, useProject, type State } from "./live.ts"
import { enqueue, makeId, matchesChat, parseDraftReply, queuedReply, removeQueued, useOutbox, type DraftCite, type DraftReply, type OutboxItem, type Target } from "./outbox.ts"
import { ComposerReplyBar, OutboxReplyLine } from "./reply.tsx"
import { recordingUploads } from "./voice-upload.ts"
import { getVoiceForField } from "./voice/take/store.ts"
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
  const key = readerKey(chat)
  let b = boxes.get(key)
  if (!b) {
    const live = useLiveStore.getState()
    const project = live.projectById.get(chat)
    const draft = readReplyDraft(chat, live.me?.id, !!project && !project.members?.length)
    let files: AttachFile[] = []
    try { files = parseTrayFiles(JSON.parse(localStorage.getItem(`files ${key}`) ?? "[]"), makeId) } catch {}
    boxes.set(key, b = { ...draft, files, queued: false, notes: [] })
  }
  return b
}
function change(chat: string, x: Partial<Box>) {
  const key = readerKey(chat)
  const next = { ...box(chat), ...x }
  boxes.set(key, next)
  if (!unloading) try {
    saveReplyDraft(chat, useLiveStore.getState().me?.id, next.text, next.re)
    const saved = serializeTrayFiles(next.files)
    if (saved.length) localStorage.setItem(`files ${key}`, JSON.stringify(saved)); else localStorage.removeItem(`files ${key}`)
  } catch {}
  for (const f of listeners) f()
  if (next.queued && next.files.every(f => f.ready)) sends.get(key)?.()
}

/** Sets or clears the chosen reply target for one chat, persisted per chat. */
export function setReply(chat: string, re: DraftReply | undefined) {
  const id = re?.message
  const note = id && liveSnapshot().message.find(m => m.id === id)
  if (re && note && note.from === "god" && note.asks && !note.question && !note.about) {
    re = { ...re, question: questionVersion(note) }
  }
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
    patch: x => patch(chat, key, x),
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
    const nextText = !old
      ? opts.prefix
      : old.startsWith(trimmedPrefix)
        ? old
        : `${opts.prefix}\n${old}`
    if (nextText.length > 20_000) return "Adding the quest title would exceed the 20,000-character limit. Shorten your draft and try again."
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
  const meId = useLiveStore(s => s.me?.id)
  const queued = useOutbox()
  const waiting = queued.filter(m => m.person === meId && m.chat === chat && matchesChat(m.person, chat, m.target))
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
          {onEdit && <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => onEdit(m)}>Edit</Button>}
          <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => removeQueued(m.id)}>Delete</Button>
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
  } else if (x.files?.length) change(chat, { queued: false })
  if (x.files?.length) take(chat, target, x.files, "shared")
}

export function Composer({ chat, target, names, placeholder, speech, open, onTyping, renderOutbox }: { chat: string; target: (text: string) => Target; names: string[]; placeholder: string; speech: boolean; open: boolean; onTyping?: () => void; renderOutbox?: (onEdit: (m: OutboxItem) => void) => ReactNode }) {
  const b = useSyncExternalStore(subscribe, () => box(chat), () => box(chat))
  const cites = useDraftCites(chat)
  const form = useRef<HTMLFormElement>(null)
  const field = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null)
  const replyKeyRef = useRef<string | undefined>(undefined)
  const targetRef = useRef(target)
  targetRef.current = target
  const [dragging, setDragging] = useState(false)
  const [at, setAt] = useState<{ from: number; word: string; on: number } | undefined>()
  const found = at ? names.filter(n => n.toLowerCase().startsWith(at.word.toLowerCase())).slice(0, 6) : []
  const meId = useLiveStore(s => s.me?.id), { enter } = useDevice()
  const replyMsg = useLiveStore(s => b.re?.message ? s.message.find(m => m.id === b.re!.message && meId && matchesChat(meId, chat, m)) : undefined)
  const isQuestionReply = !!(b.re?.message && replyMsg?.from === "god" && replyMsg?.asks)
  const staleReply = useSyncExternalStore(onLive, () => {
    if (!b.re?.question) return false
    const live = liveSnapshot()
    const note = live.message.find(m => m.id === b.re?.message)
    return !note || !live.me || !matchesChat(live.me.id, chat, note) || b.re.question !== questionVersion(note) ||
      !openGodQuestion(live.me, live.project, live.user, live.message, note)
  }, () => false)
  const answerKey = !staleReply && b.re?.message && (isQuestionReply || replyKeyRef.current === `reply:${chat}:${b.re.message}`)
    ? `reply:${chat}:${b.re.message}`
    : undefined
  speechOn = speech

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
  const destination = target(b.text)
  const project = useProject(destination.project)
  const model = project?.models?.god?.trim()
  // If the destination is still unknown,
  // keep the sound until the server can decide how to deliver it.
  const recordingOnly = !project || !model || voiceDeliveryFor(project, model) === "audio"
  const activeVoice = useVoice(chat, meId)
  const canRecord = speech || recordingOnly || !!activeVoice?.recordingOnly

  const finishing = canRecord && (activeVoice?.state === "asking" || activeVoice?.state === "on" ||
    activeVoice?.state === "ending" || activeVoice?.state === "waits")

  const [composing, setComposing] = useState(false)
  const composingNow = useRef(false)
  const outbox = useOutbox()
  const pending = b.re?.message && outbox.some(item => item.person === meId && item.target.project === destination.project &&
    item.target.questChat === destination.questChat && item.re?.message === b.re?.message && !item.wrong)
  const held = useLiveStore(s => isQuestionReply ? s.snap : undefined)
  const { project: projectId, questChat } = destination
  const { offer, inspect } = useMemo(() => {
    const resolve = (s: State) => b.re && replySuggestion(s, b.re, { project: projectId, questChat })
    const offer = held && resolve(held)
    // Typing leaves the source documents alone. Recheck only when a new frame arrives.
    let last = held
    let current = offer
    function inspect(live: State): AnswerState {
      if (live.state !== "open") return "offline"
      if (last !== live) {
        last = live
        current = resolve(live)
      }
      return offer && current?.identity === offer.identity ? "open" : "stale"
    }
    return { offer, inspect }
  }, [held, b.re, projectId, questChat])
  const status = useAnswerState(!!offer, open, inspect)
  const suggestionEdit = useSuggestionEdits(offer?.identity)
  const edit = offer && suggestionEdit(chat, b.text, offer.suggestion)
  const disabled = !offer || staleReply || !open || status !== "open" || composing || finishing || !!pending || b.queued ||
    !edit || (edit.action === "insert" && (edit.text === b.text || edit.text.length > 20_000))

  // The answer view holds the original question. Check the live request and the
  // actual writing box before taking a shortcut, even between React commits.
  const canInsert = (voiceBusy: boolean) => {
    const t = field.current
    if (disabled || voiceBusy || composingNow.current || !t?.isConnected || t.readOnly || t.disabled ||
      box(chat) !== b || t.value !== b.text || !b.re?.message || !projectId || queuedReply(meId, projectId, b.re.message)) return false
    const voice = getVoiceForField(chat, meId)
    if (voice && voice.state !== "done" && voice.state !== "failed") return false
    const route = targetRef.current(b.text)
    return route.project === projectId && route.questChat === questChat && inspect(liveSnapshot()) === "open"
  }
  const selection = useRef<{ field: HTMLTextAreaElement; text: string; start: number } | undefined>(undefined)
  useLayoutEffect(() => {
    const pending = selection.current
    selection.current = undefined
    if (!pending || field.current !== pending.field || b.text !== pending.text || composingNow.current) return
    pending.field.focus({ preventScroll: true })
    pending.field.setSelectionRange(pending.start, pending.text.length)
  }, [b.text, chat])
  const applySuggestion = (voiceBusy: boolean) => {
    const t = field.current
    if (!t || !edit || !canInsert(voiceBusy)) return
    if (!edit.apply(t)) return
    selection.current = { field: t, text: edit.text, start: edit.start }
    change(chat, { text: edit.text })
    setAt(undefined)
    onTyping?.()
  }

  useEffect(() => {
    const prev = replyKeyRef.current
    if (prev && answerKey !== prev && (!b.re?.message || staleReply)) {
      replyKeyRef.current = undefined
      endAnswer(prev)
      return
    }
    if (prev && answerKey && prev !== answerKey) {
      replyKeyRef.current = undefined
      endAnswer(prev)
    }
    if (!answerKey || !form.current) return
    if (replyKeyRef.current === answerKey) return
    if (finishing || b.text.length > 0 || document.activeElement === field.current) {
      replyKeyRef.current = answerKey
      beginAnswer(answerKey, form.current)
    }
  }, [answerKey, b.re?.message, finishing, b.text, chat, staleReply])

  useEffect(() => () => {
    if (replyKeyRef.current) {
      endAnswer(replyKeyRef.current)
      replyKeyRef.current = undefined
    }
  }, [chat])

  // Show a finished recording in the tray at once after Stop, playable from the device before upload begins.
  useEffect(() => {
    if (!canRecord) return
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
  }, [canRecord, chat, activeVoice])

  const add = (files: Iterable<File>, stem = "file") => {
    take(chat, targetRef.current(box(chat).text), files, stem)
    field.current?.focus()
  }
  const submit = () => {
    if (!meId || meId !== useLiveStore.getState().me?.id) return
    const now = box(chat), text = now.text.trim(), nowCites = getDraftCites(chat)
    if (!text && !now.files.length && !nowCites.length) return
    const live = liveSnapshot()
    if (meId !== live.me?.id) return
    if (now.re?.question) {
      const note = live.message.find(m => m.id === now.re?.message)
      if (live.state !== "open" || !note || !live.me || !matchesChat(live.me.id, chat, note) || now.re.question !== questionVersion(note) ||
          !openGodQuestion(live.me, live.project, live.user, live.message, note)) {
        addNotes(chat, ["Reconnect and check that this question is still open. Your reply was not sent."])
        return change(chat, { queued: false })
      }
    }
    if (now.files.some(f => f.error)) {
      addNotes(chat, ["Try again or remove the file that failed, then send."])
      return change(chat, { queued: false })
    }
    if (now.files.some(f => !f.ready)) return change(chat, { queued: true })
    const res = enqueue({
      person: meId,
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
    if (replyKeyRef.current) {
      endAnswer(replyKeyRef.current)
      replyKeyRef.current = undefined
    }
    localChatSend(chat)
    notifySent(chat, text)
    // The previews of the browser end here; a file that comes back shows from the server.
    for (const f of now.files) if (f.preview) URL.revokeObjectURL(f.preview)
    clearCites(chat)
    change(chat, { text: "", files: [], re: undefined, queued: false, notes: [] })
  }
  sends.set(readerKey(chat), submit)
  const send = () => {
    field.current?.focus({ preventScroll: true })
    if (sendWhenSpoken(chat, takeId => {
      // Upload progress and the recording itself may change while speech finishes.
      const keys = (draft: Box) => draft.files.filter(f => f.takeId !== takeId).map(f => f.key).join(",")
      const now = box(chat)
      return now.re === b.re && getDraftCites(chat) === cites && keys(now) === keys(b)
    })) return
    submit()
  }

  const editQueued = (m: OutboxItem) => {
    if (m.person !== meId || m.chat !== chat || !matchesChat(m.person, chat, m.target)) return
    const cur = box(chat)
    if (cur.re || cur.text.trim() || cur.files.length || getDraftCites(chat).length) {
      addNotes(chat, ["Clear what you are writing first to edit that message."])
      field.current?.focus()
      return
    }
    removeQueued(m.id)
    const files = fromOutboxFiles(m.media, m.files, useLiveStore.getState().media, makeId)
    replaceCites(chat, m.cites ?? [])
    change(chat, { text: m.text, files, re: m.re, queued: false, notes: [] })
    field.current?.focus()
  }

  // Files can be pasted and dropped anywhere while the chat is open.
  useEffect(() => {
    let deep = 0
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files")
    const enter = (e: DragEvent) => { if (files(e) && !document.querySelector(".brainstorm")) { deep++; setDragging(true) } }
    const leave = (e: DragEvent) => { if (files(e) && --deep <= 0) { deep = 0; setDragging(false) } }
    const over = (e: DragEvent) => { if (files(e)) e.preventDefault() }
    const onDrop = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      if (document.querySelector(".brainstorm")) return
      deep = 0
      setDragging(false)
      attachDropped(e.dataTransfer, folderHooks(chat, targetRef.current(box(chat).text)))
      field.current?.focus()
    }
    const paste = (e: ClipboardEvent) => {
      const direct = e.clipboardData?.files
      if (document.querySelector(".brainstorm")) return
      const got = direct?.length
        ? [...direct]
        : [...(e.clipboardData?.items ?? [])].filter(i => i.kind === "file").map(i => i.getAsFile()).filter((f): f is File => f !== null)
      if (got.length) { e.preventDefault(); add(got, "pasted") }
    }
    const slash = (e: KeyboardEvent) => {
      if (document.querySelector(".brainstorm")) return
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

  return <form ref={form} className="say" onMouseDown={e => { if ((e.target as Element).closest("button")) e.preventDefault() }} onSubmit={e => { e.preventDefault(); send() }}>
    {dragging && <div className="drop">Drop to attach</div>}
    {found.length > 0 && <ul className="mentions" role="listbox" aria-label="People and Gods">
      {found.map((n, i) => <li key={n} role="option" aria-selected={i === at!.on}><button type="button" tabIndex={-1} onMouseDown={e => { e.preventDefault(); pick(n) }}>@{n}</button></li>)}
    </ul>}
    {renderOutbox ? renderOutbox(editQueued) : <Outbox chat={chat} open={open} onEdit={editQueued} />}
    <Tray files={b.files} onDrop={f => drop(chat, f)} onRetry={f => retry(chat, f)} onAttachMarked={file => attachMarked(chat, target(box(chat).text), file)} />
    {b.re && <ComposerReplyBar re={b.re.question ? { ...b.re, text: !staleReply && isQuestionReply ? replyMsg!.text.slice(0, 120) : "Question unavailable" } : b.re} onCancel={() => {
      if (replyKeyRef.current) {
        endAnswer(replyKeyRef.current)
        replyKeyRef.current = undefined
      }
      change(chat, { re: undefined })
      field.current?.focus()
    }} />}
    <ComposerCites
      chat={chat}
      projectId={chat}
      onReturnFocus={() => field.current?.focus()}
    />
    <ComposerNotes notes={b.notes} queued={b.queued} open={open} />
    <Dictation
      key={chat}
      field={chat}
      recordingOnly={recordingOnly}
      target={() => targetRef.current(box(chat).text)}
      value={b.text}
      onChange={text => { change(chat, { text, notes: [], queued: false }); onTyping?.() }}
      textarea={field}
      sendForTake={takeId => box(chat).files.some(f => f.takeId === takeId && f.ready) ? submit : undefined}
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
      around={(button, voiceBusy) => <>
        {offer && <AnswerSuggestionControl suggestion={offer.suggestion} action={edit?.action}
          disabled={disabled || voiceBusy} onUse={() => applySuggestion(voiceBusy)} />}
        <div className="write">
          {project?.id === chat && !b.re && !cites.length && <PlanOpen project={chat} disabled={finishing || b.queued || b.files.some(f => !f.ready)} />}
          <input ref={picker} type="file" multiple hidden onChange={e => { add(e.target.files ?? [], "file"); e.target.value = "" }} />
          <button type="button" className="icon-button" aria-label="Attach files" title="Attach files" onClick={() => picker.current!.click()}><Icon name="clip" size={20} /></button>
          <FolderButton onPick={chosen => { attachPicked(chosen, folderHooks(chat, targetRef.current(box(chat).text))); field.current?.focus() }} />
          <textarea ref={field} value={b.text} rows={1} maxLength={20_000} placeholder={placeholder} aria-label="Message" enterKeyHint={enter === "send" ? "send" : "enter"}
            onCompositionStart={() => { composingNow.current = true; setComposing(true) }}
            onCompositionEnd={() => { composingNow.current = false; setComposing(false) }}
            onFocus={() => {
              if (answerKey && form.current) {
                replyKeyRef.current = answerKey
                beginAnswer(answerKey, form.current)
              }
            }}
            onChange={e => { change(chat, { text: e.target.value, queued: false }); look(e.target); onTyping?.() }}
            onClick={e => look(e.currentTarget)} onBlur={() => setAt(undefined)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || composingNow.current) return
              if ((e.ctrlKey || e.metaKey) && useSuggestionKey(e, () => applySuggestion(voiceBusy), edit?.action === "clear" || !canInsert(voiceBusy))) return
              if (found.length) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); return setAt({ ...at!, on: (at!.on + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length }) }
                if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); return pick(found[at!.on] ?? found[0]!) }
                if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return setAt(undefined) }
              }
              if (e.key === "Escape") e.currentTarget.blur()
              if (sendsNow(e)) { e.preventDefault(); send() }
            }} />
          {button}
          <button className="send" aria-label="Send" title={finishing ? "Finish and send" : "Send (Enter)"} disabled={staleReply || (!!b.re?.question && !open) || (!b.text.trim() && !b.files.length && !cites.length && !finishing)}><Icon name="send" size={21} /></button>
        </div>
      </>}
    />
  </form>
}

/** Reader-scoped input and upload tray, without a Send callback or outbox entry. */
export function usePlanInput(field: string) {
  const current = useSyncExternalStore(subscribe, () => box(field), () => box(field))
  const clear = () => {
    if (box(field) !== current) return
    for (const f of current.files) if (f.preview) URL.revokeObjectURL(f.preview)
    change(field, { text: "", files: [], notes: [] })
  }
  return {
    ...current,
    write: (text: string) => change(field, { text }),
    add: (files: FileList) => take(field, {}, files, "file"),
    mark: (file: File) => attachMarked(field, {}, file),
    remove: (file: AttachFile) => drop(field, file),
    retry: (file: AttachFile) => retry(field, file),
    clear,
  }
}

// Until the first edit, chat already stores this wish. Keeping a second saved
// copy would bring a sent wish back when Plan first opens for the next one.
// Every edit replaces the box through change(), saving an independent draft.
const planPreviews = new WeakSet<Box>()
export function copyPlanInput(field: string, chat: string) {
  const dest = box(field), from = box(chat)
  if (!planPreviews.has(dest) && (dest.text || dest.files.length)) return
  if (from.re || from.queued || getDraftCites(chat).length || from.files.some(f => !f.ready)) return
  // The original chat owns its preview URLs and any edits to that draft.
  const copy = { ...dest, text: from.text, files: from.files.map(({ preview, ...file }) => file) }
  planPreviews.add(copy)
  boxes.set(readerKey(field), copy)
  for (const f of listeners) f()
}

/** Read unsent plan input without mutating composer boxes or touching ordinary chat drafts. */
export function peekPlanInput(field: string): { text: string; hasFiles: boolean } {
  const live = useLiveStore.getState()
  const key = readerKey(field, live.me?.id)
  const existing = boxes.get(key)
  if (existing) return { text: existing.text, hasFiles: existing.files.length > 0 }
  const draft = readReplyDraft(field, live.me?.id, false)
  let hasFiles = false
  try {
    const raw = localStorage.getItem(`files ${key}`)
    if (raw) hasFiles = parseTrayFiles(JSON.parse(raw), makeId).length > 0
  } catch {}
  return { text: draft.text, hasFiles }
}

/** Never erase edits, a reply or an unrelated wish on a different device. */
export function clearPlannedWish(chat: string, text: string, media: string[]) {
  const from = box(chat)
  if (from.re || from.queued || getDraftCites(chat).length || from.text.trim() !== text || from.files.length !== media.length ||
    from.files.some((f, i) => !f.ready || f.id !== media[i])) return
  for (const f of from.files) if (f.preview) URL.revokeObjectURL(f.preview)
  change(chat, { text: "", files: [], notes: [] })
}
