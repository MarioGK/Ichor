/**
 * One dictation component for every answer field in Ichor.
 *
 * Example for future fields (such as src/web/question.tsx or an inbox reply):
 *   <Dictation field={`question ${q.id}`} target={{ project: q.project }} value={draft} onChange={setDraft} textarea={ref} onSend={send} />
 */
import { Button } from "./game/kit.tsx"
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react"
import { isOwner } from "../rights.ts"
import { hide, looksSecret } from "../secret.ts"
import type { Project, Quest } from "../types.ts"
import { fold, offer, right, type Word } from "../words.ts"
import { reducedMotion } from "./effects/prefs.ts"
import { notice, order, useLive } from "./live.ts"
import { HIDDEN_NOTICE, type Target } from "./outbox.ts"
import { Icon, type Route } from "./ui.tsx"
import { drop, level, markTextHandled, start, stop, taken, undo, useVoice, useWaiting, type Voice } from "./voice/take.ts"

export type RecordingMeta = { takeId: string; seconds?: number; peaks?: number[] }
export type RecordingResult = { ok: boolean; text?: string; aborted?: boolean } | void
export type DictationProps = {
  /** Stable key for this field (e.g. chat key, "quest <id> change", "tavern <project>"). */
  field: string
  /** Workspace used for vocabulary, /voice, and /voice/right. */
  target: Target | (() => Target)
  /** Current text in the field. */
  value: string
  /** Updates the field text. */
  onChange: (text: string) => void
  /** Ref to the field's textarea so new words go to the cursor without overwriting. */
  textarea: RefObject<HTMLTextAreaElement | null>
  /** Optional send callback used only when "Send right away" is on. */
  onSend?: () => void
  /** Optional attachment handler for fields that hold files (such as Composer). */
  onRecording?: (blob: Blob, name: string, voice: "done" | "later" | undefined, meta?: RecordingMeta) => Promise<RecordingResult> | RecordingResult
  /** True on the primary message composer so desktop shortcut targets it when no field has focus. */
  primary?: boolean
  /** When true, the caller renders <VoiceOffer field={field} /> outside a closing form. */
  hideOffer?: boolean
}

export const AUTO_SEND_KEY = "ichor.voice.autoSend"
const REFUSED_KEY = "ichor.voice.refused"
const SLIDE_CANCEL_PX = 64
const HOLD_MS = 350
const UNDO_SHOW_MS = 10_000
const RIGHT_TIMEOUT_MS = 6_000

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "")
const SHORTCUT_TEXT = IS_MAC ? "Cmd+Shift+Space" : "Ctrl+Shift+Space"

// --- Device preference: "Send right away" (off at first) ---

let autoSendValue = false
try { autoSendValue = typeof localStorage !== "undefined" && localStorage.getItem(AUTO_SEND_KEY) === "1" } catch {}
const autoSendListeners = new Set<() => void>()

export function setAutoSend(on: boolean) {
  if (autoSendValue === on) return
  autoSendValue = on
  try { localStorage.setItem(AUTO_SEND_KEY, on ? "1" : "0") } catch {}
  for (const fn of autoSendListeners) fn()
}

export function useAutoSend(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(
    fn => { autoSendListeners.add(fn); return () => { autoSendListeners.delete(fn) } },
    () => autoSendValue,
    () => false,
  )
  return [on, setAutoSend]
}

// --- Refused word-list offers (persisted per device) ---

function readRefused(): Set<string> {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(REFUSED_KEY) : null
    if (!raw) return new Set()
    const arr = JSON.parse(raw)
    if (Array.isArray(arr)) return new Set(arr.filter((x): x is string => typeof x === "string"))
  } catch {}
  return new Set()
}

const refusedPairs = readRefused()
const offeredPairs = new Set<string>()

function pairKey(heard: string, word: string): string {
  return `${fold(heard)}=>${fold(word)}`
}

function refusePair(heard: string, word: string) {
  const key = pairKey(heard, word)
  refusedPairs.add(key)
  try {
    const list = [...refusedPairs].slice(-500)
    localStorage.setItem(REFUSED_KEY, JSON.stringify(list))
  } catch {}
}

// --- Per-target vocabulary cache (loaded early via GET /voice/words) ---

type WordsEntry = { words: Word[]; ver: number; pending?: Promise<Word[]> }
const wordsCache = new Map<string, WordsEntry>()
let wordsVersion = 1

function targetKey(t: Target): string {
  return t.project ? `p:${t.project}` : "none"
}

export function invalidateWords() {
  wordsVersion++
}

function cachedWordsFor(t: Target): Word[] {
  return wordsCache.get(targetKey(t))?.words ?? []
}

async function fetchWords(t: Target): Promise<Word[]> {
  const key = targetKey(t)
  const ver = wordsVersion
  const cur = wordsCache.get(key)
  if (cur && cur.ver === ver) {
    return cur.pending ? cur.pending : cur.words
  }
  const params = new URLSearchParams()
  if (t.project) params.set("project", t.project)
  const url = params.size ? `/voice/words?${params.toString()}` : "/voice/words"
  const pending = fetch(url)
    .then(async res => {
      if (!res.ok) return cur?.words ?? []
      const data = await res.json().catch(() => null) as { words?: Word[] } | null
      return Array.isArray(data?.words) ? data.words : (cur?.words ?? [])
    })
    .catch(() => cur?.words ?? [])
    .then(words => {
      const latest = wordsCache.get(key)
      if (!latest || latest.ver <= ver) {
        wordsCache.set(key, { words, ver })
      }
      return words
    })
  wordsCache.set(key, { words: cur?.words ?? [], ver, pending })
  return pending
}

// --- Active word offers per field (survives submit / form close) ---

export type ActiveOffer = { heard: string; word: string; key: string }
const offersByField = new Map<string, ActiveOffer>()
const offerListeners = new Set<() => void>()

function emitOffers() {
  for (const fn of offerListeners) fn()
}

function setFieldOffer(field: string, o?: ActiveOffer) {
  if (o) offersByField.set(field, o)
  else offersByField.delete(field)
  emitOffers()
}

const baselineByField = new Map<string, { text: string; target: Target }>()

function evaluateOffer(field: string, edited: string, isOwner: boolean) {
  if (!isOwner) return
  const base = baselineByField.get(field)
  if (!base || !base.text.trim() || !edited.trim() || base.text === edited) return
  const words = cachedWordsFor(base.target)
  const hit = offer(base.text, edited, words)
  if (!hit) return
  const key = pairKey(hit.heard, hit.word)
  if (refusedPairs.has(key) || offeredPairs.has(key)) return
  offeredPairs.add(key)
  setFieldOffer(field, { heard: hit.heard, word: hit.word, key })
}

export function VoiceOffer({ field }: { field: string }) {
  const live = useLive()
  const o = useSyncExternalStore(
    fn => { offerListeners.add(fn); return () => { offerListeners.delete(fn) } },
    () => offersByField.get(field),
    () => undefined,
  )
  if (!o || !isOwner(live.me)) return null

  const accept = () => {
    if (order("word", { word: o.word, heard: o.heard })) {
      invalidateWords()
      setFieldOffer(field, undefined)
    }
  }
  const refuse = () => {
    refusePair(o.heard, o.word)
    setFieldOffer(field, undefined)
  }

  return <div className="voice-offer" role="status">
    <span>Remember <b>{o.word}</b> when I hear <b>{o.heard}</b>?</span>
    <span className="voice-offer-actions">
      <Button kind="main" type="button" className="go" onClick={accept}>Yes</Button>
      <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={refuse}>No</Button>
    </span>
  </div>
}

/** The spoken side of "Change something" and "Add something", the same wherever a quest shows them.
 *  A recording that still waits opens its form again. */
export function useQuestVoice(q: Quest, write: "change" | "add" | null | undefined, open: (mode: "change" | "add") => void, changes: boolean, adds: boolean) {
  const live = useLive()
  const changeField = `quest ${q.id} change`, addField = `quest ${q.id} add`
  const change = useVoice(changeField, live.me?.id), add = useVoice(addField, live.me?.id)
  const target = useMemo((): Target => ({ project: q.project }), [q.project])
  useEffect(() => {
    if (write) return
    if (changes && change && change.state !== "failed") open("change")
    else if (adds && add && add.state !== "failed") open("add")
  }, [write, changes, adds, change, add])
  return { field: write === "change" ? changeField : addField, target, offers: <><VoiceOffer field={changeField} /><VoiceOffer field={addField} /></> }
}

// --- Mounted field registry for keyboard shortcut, open-field tracking, send-early, and notifySent ---

type FieldEntry = {
  id: number
  field: string
  primary: boolean
  isOwner: () => boolean
  textarea: RefObject<HTMLTextAreaElement | null>
  isRecording: () => boolean
  toggle: () => void
  cancel: () => void
  hasPendingRecording: () => boolean
  sendLater: () => boolean
  onFieldSent: (sentText?: string) => void
}

let nextEntryId = 1
const entries = new Map<number, FieldEntry>()
const mountedListeners = new Set<() => void>()
let mountedVersion = 0
let shortcutAttached = false

function emitMounted() {
  mountedVersion++
  for (const fn of mountedListeners) fn()
}

function isFieldOpen(field: string): boolean {
  for (const e of entries.values()) if (e.field === field) return true
  return false
}

function onGlobalKeyDown(e: KeyboardEvent) {
  if (!entries.size) return

  // Escape cancels an active recording (capture phase so it doesn't close forms or navigate away).
  if (e.key === "Escape") {
    for (const entry of entries.values()) {
      if (entry.isRecording()) {
        e.preventDefault()
        e.stopPropagation()
        entry.cancel()
        return
      }
    }
    return
  }

  // Ctrl+Shift+Space (Cmd+Shift+Space on Mac) toggles dictation for the focused field, else primary message field.
  const mod = IS_MAC ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey)
  if (!mod || !e.shiftKey || e.altKey || (e.code !== "Space" && e.key !== " ")) return

  // If any field is currently recording, stop it.
  for (const entry of entries.values()) {
    if (entry.isRecording()) {
      e.preventDefault()
      entry.toggle()
      return
    }
  }

  const activeEl = document.activeElement
  let chosen: FieldEntry | undefined
  if (activeEl) {
    for (const entry of entries.values()) {
      const ta = entry.textarea.current
      if (ta && (ta === activeEl || ta.form?.contains(activeEl))) {
        chosen = entry
        break
      }
    }
  }
  if (!chosen) {
    for (const entry of entries.values()) {
      if (entry.primary) { chosen = entry; break }
    }
  }
  if (!chosen && entries.size === 1) {
    chosen = entries.values().next().value
  }
  if (chosen) {
    e.preventDefault()
    chosen.toggle()
  }
}

function syncShortcutListener() {
  if (typeof window === "undefined") return
  if (entries.size > 0 && !shortcutAttached) {
    shortcutAttached = true
    window.addEventListener("keydown", onGlobalKeyDown, true)
  } else if (entries.size === 0 && shortcutAttached) {
    shortcutAttached = false
    window.removeEventListener("keydown", onGlobalKeyDown, true)
  }
}

/** True when this field has an unfinished recording ready to be uploaded with voice=later on Send. */
export function usePendingVoice(field: string): boolean {
  const live = useLive()
  const voice = useVoice(field, live.me?.id)
  return !!voice && !voice.whole && (voice.state === "ending" || voice.state === "waits") && !!voice.recording
}

/** Starts a voice=later upload for an unfinished recording when the user taps Send before text arrives. */
export function sendVoiceLater(field: string): boolean {
  for (const entry of entries.values()) {
    if (entry.field === field) return entry.sendLater()
  }
  return false
}

/** Call when a field sends its text: clears fileless takes via taken() and keeps any hand-correction offer visible. */
export function notifySent(field: string, sentText?: string) {
  let handled = false
  for (const entry of entries.values()) {
    if (entry.field === field) {
      entry.onFieldSent(sentText)
      handled = true
    }
  }
  if (!handled && sentText !== undefined) {
    evaluateOffer(field, sentText, true)
    baselineByField.delete(field)
  }
}

// --- Helpers ---

function cleanDictated(raw: string): string {
  const clean = hide(raw)
  if (clean !== raw) notice(HIDDEN_NOTICE)
  return clean
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
}

function waitingSentence(why?: string): string {
  const base = why?.trim() || "Waiting to turn your recording into text."
  return /safe|kept/i.test(base) ? base : `${base} Your sound is safe.`
}

// --- A used-up speech service: one sentence, counted down in minutes ---

function useMinutesLeft(until?: number): number {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!until) return
    const left = until - Date.now()
    if (left <= 60_000) return
    const timer = setTimeout(() => tick(n => n + 1), ((left - 1) % 60_000) + 50)
    return () => clearTimeout(timer)
  })
  return until ? Math.max(1, Math.ceil((until - Date.now()) / 60_000)) : 0
}

function laterSentence(minutes: number, place?: ReactNode) {
  const about = minutes === 1 ? "1 minute" : `${minutes} minutes`
  return <>Your recording{place && <> for {place}</>} is safe, and the text comes by itself in about {about}.</>
}

// --- Moving level line drawn on <canvas> without React re-rendering per frame ---

function VoiceWave({ active }: { active: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    if (!active) return
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    const reduced = reducedMotion()
    const bars = 28
    const samples = new Float32Array(bars)
    let latest = 0
    let raf = 0
    let lastDraw = 0
    let alive = true

    const readColor = () => {
      try {
        const st = getComputedStyle(canvas)
        return {
          fg: st.getPropertyValue("--bright").trim() || "#ff5565",
          bg: st.getPropertyValue("--seam-2").trim() || "#383d49",
        }
      } catch {
        return { fg: "#ff5565", bg: "#383d49" }
      }
    }
    const colors = readColor()

    const drawReduced = (lvl: number) => {
      const w = canvas.width, h = canvas.height
      ctx.clearRect(0, 0, w, h)
      const trackY = Math.round(h / 2)
      ctx.fillStyle = colors.bg
      ctx.fillRect(0, trackY - 3, w, 6)
      const fillW = Math.max(6, Math.round(w * Math.min(1, Math.max(0.06, lvl))))
      ctx.fillStyle = colors.fg
      ctx.fillRect(0, trackY - 3, fillW, 6)
    }

    const drawWave = () => {
      const w = canvas.width, h = canvas.height
      ctx.clearRect(0, 0, w, h)
      const step = w / bars
      const barW = Math.max(2, step - 2)
      const mid = h / 2
      for (let i = 0; i < bars; i++) {
        const amp = Math.min(1, samples[i]!)
        const barH = Math.max(3, amp * (h - 4))
        ctx.fillStyle = amp > 0.08 ? colors.fg : colors.bg
        ctx.fillRect(i * step + 1, mid - barH / 2, barW, barH)
      }
    }

    const unsub = level(loudness => {
      latest = loudness
      if (reduced) {
        const now = performance.now()
        if (now - lastDraw >= 220) {
          lastDraw = now
          drawReduced(latest)
        }
      }
    })

    if (reduced) {
      drawReduced(0.08)
    } else {
      const loop = (now: number) => {
        if (!alive) return
        if (now - lastDraw >= 45) {
          lastDraw = now
          samples.copyWithin(0, 1)
          samples[bars - 1] = latest
          drawWave()
        }
        raf = requestAnimationFrame(loop)
      }
      raf = requestAnimationFrame(loop)
    }

    return () => {
      alive = false
      unsub()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [active])

  return <canvas ref={canvasRef} className="voice-wave" width={112} height={24} aria-hidden="true" />
}

// --- Session state for non-overwriting live text insertion & post-stop repair ---

type TextSession = {
  takeId: string
  prefix: string
  suffix: string
  lead: string
  trail: string
  lastWritten: string
  appliedFirmCount: number
  userTouched: boolean
  settled: boolean
  uploadStarted: boolean
  uploadOk: boolean
  uploadFailed: boolean
  wholeHandled: boolean
  fromUndo: boolean
  sentEarly: boolean
  rawText: string
  tidiedText: string
}

type ToggleState = {
  takeId: string
  raw: string
  tidied: string
  showing: "tidied" | "raw"
  prefix: string
  lead: string
  trail: string
  suffix: string
  lastWritten: string
}

const undoneFields = new Set<string>()
const settledTakeIds = new Set<string>()

function spliceText(s: Pick<TextSession, "prefix" | "lead" | "trail" | "suffix">, inserted: string): string {
  if (!inserted) return s.prefix + s.suffix
  return `${s.prefix}${s.lead}${inserted}${s.trail}${s.suffix}`
}

export function Dictation({ field, target, value, onChange, textarea, onSend, onRecording, primary, hideOffer }: DictationProps) {
  const live = useLive()
  const voice = useVoice(field, live.me?.id)
  const [autoSend, toggleAutoSend] = useAutoSend()
  const minutes = useMinutesLeft(voice?.later)
  const switchId = useId()

  const valueRef = useRef(value)
  valueRef.current = value
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onSendRef = useRef(onSend)
  onSendRef.current = onSend
  const onRecordingRef = useRef(onRecording)
  onRecordingRef.current = onRecording
  const autoSendRef = useRef(autoSend)
  autoSendRef.current = autoSend
  const targetRef = useRef(target)
  targetRef.current = target
  const voiceRef = useRef(voice)
  voiceRef.current = voice
  const mountedRef = useRef(true)

  const resolveTarget = useCallback((): Target => {
    const t = targetRef.current
    return typeof t === "function" ? t() : t
  }, [])

  const sessionRef = useRef<TextSession | null>(null)
  const cursorRef = useRef<{ pos: number; seen: boolean }>({ pos: value.length, seen: false })
  const toggleRef = useRef<ToggleState | null>(null)
  const [toggleView, setToggleView] = useState<"tidied" | "raw" | null>(null)
  const [undoReady, setUndoReady] = useState(false)
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [slidingCancel, setSlidingCancel] = useState(false)
  const [note, setNote] = useState("")
  const [retryUpload, setRetryUpload] = useState(false)
  const [firmSpeak, setFirmSpeak] = useState("")
  const [tidying, setTidying] = useState(false)
  const rightAbortRef = useRef<AbortController | undefined>(undefined)
  const gestureRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startAt: number
    action: "start" | "stop"
    sliding: boolean
  } | null>(null)

  const owner = isOwner(live.me)
  const person = live.me?.id ?? ""

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimeout(undoTimerRef.current)
      rightAbortRef.current?.abort()
    }
  }, [])

  // Preload vocabulary early and refresh when owner settings words or socket hello change.
  const settingsWordsKey = useMemo(() => {
    const w = live.settings.find(s => s.id === "main")?.words
    return w ? JSON.stringify(w) : ""
  }, [live.settings])

  useEffect(() => {
    if (!live.speech || !live.seen) return
    invalidateWords()
    void fetchWords(resolveTarget())
  }, [live.speech, live.seen, live.hellos, settingsWordsKey, field, resolveTarget])

  // Track cursor position inside the field's textarea so dictated words go where the cursor was.
  useEffect(() => {
    const el = textarea.current
    if (!el) return
    const savePos = () => {
      cursorRef.current = { pos: el.selectionEnd ?? el.value.length, seen: true }
    }
    el.addEventListener("select", savePos)
    el.addEventListener("keyup", savePos)
    el.addEventListener("mouseup", savePos)
    el.addEventListener("focus", savePos)
    el.addEventListener("blur", savePos)
    return () => {
      el.removeEventListener("select", savePos)
      el.removeEventListener("keyup", savePos)
      el.removeEventListener("mouseup", savePos)
      el.removeEventListener("focus", savePos)
      el.removeEventListener("blur", savePos)
    }
  }, [textarea, field, live.speech])

  // Detect manual edits by the user (protects against overwriting & triggers word-list offer).
  useEffect(() => {
    const s = sessionRef.current
    if (s && value !== s.lastWritten) {
      s.userTouched = true
    }
    const tog = toggleRef.current
    if (tog && value !== tog.lastWritten) {
      toggleRef.current = null
      setToggleView(null)
    }
    if (!owner || !value.trim()) return
    const base = baselineByField.get(field)
    if (!base || base.text === value) return
    const timer = setTimeout(() => {
      evaluateOffer(field, valueRef.current, owner)
    }, 350)
    return () => clearTimeout(timer)
  }, [value, field, owner])

  const makeSession = useCallback((takeId: string, curVal: string): TextSession => {
    const el = textarea.current
    let pos = curVal.length
    if (el && (document.activeElement === el || cursorRef.current.seen)) {
      pos = Math.min(curVal.length, Math.max(0, el.selectionEnd ?? cursorRef.current.pos))
    }
    const prefix = curVal.slice(0, pos)
    const suffix = curVal.slice(pos)
    const lead = prefix.length > 0 && !/[\s(\[{“"']$/.test(prefix) ? " " : ""
    const trail = suffix.length > 0 && !/^[\s.,!?;:)\]}”"']/.test(suffix) ? " " : ""
    const fromUndo = undoneFields.delete(field)
    return {
      takeId,
      prefix,
      suffix,
      lead,
      trail,
      lastWritten: curVal,
      appliedFirmCount: 0,
      userTouched: false,
      settled: false,
      uploadStarted: false,
      uploadOk: false,
      uploadFailed: false,
      wholeHandled: false,
      fromUndo,
      sentEarly: false,
      rawText: "",
      tidiedText: "",
    }
  }, [field, textarea])

  const replaceWithoutMovingCursor = useCallback((nextVal: string, s: TextSession) => {
    const el = textarea.current
    const focused = !!el && document.activeElement === el
    const startSel = el?.selectionStart ?? nextVal.length
    const endSel = el?.selectionEnd ?? nextVal.length
    const oldLen = s.lastWritten.length
    const wasAtEndOfInserted = focused && startSel === endSel && startSel === (s.prefix.length + s.lead.length + (oldLen - s.prefix.length - s.suffix.length - s.lead.length - s.trail.length))
    s.lastWritten = nextVal
    onChangeRef.current(nextVal)
    if (focused && el) {
      requestAnimationFrame(() => {
        if (!mountedRef.current || document.activeElement !== el) return
        if (wasAtEndOfInserted) {
          const endOfInserted = nextVal.length - s.suffix.length - s.trail.length
          el.selectionStart = el.selectionEnd = Math.max(0, Math.min(nextVal.length, endOfInserted))
        } else {
          el.selectionStart = Math.max(0, Math.min(nextVal.length, startSel))
          el.selectionEnd = Math.max(0, Math.min(nextVal.length, endSel))
        }
      })
    }
  }, [textarea])

  const runUpload = useCallback(async (v: Voice, s: TextSession, mode: "done" | "later" | undefined): Promise<{ ok: boolean; text?: string; aborted?: boolean }> => {
    const handler = onRecordingRef.current
    if (!handler || !v.recording || !v.name) return { ok: false }
    s.uploadStarted = true
    s.uploadFailed = false
    setRetryUpload(false)
    try {
      const meta: RecordingMeta = {
        takeId: v.id,
        ...(v.seconds > 0 ? { seconds: v.seconds } : {}),
        ...(v.peaks?.length ? { peaks: v.peaks } : {}),
      }
      const res = await handler(v.recording, v.name, mode, meta)
      const ok = res === undefined ? true : res.ok
      const aborted = !!res && !!res.aborted
      if (!mountedRef.current) return { ok, text: res ? res.text : undefined, aborted }
      if (ok) {
        s.uploadOk = true
        s.uploadFailed = false
        setRetryUpload(false)
        setNote(prev => prev === "The upload did not get through." ? "" : prev)
        return { ok: true, text: res ? res.text : undefined }
      }
      if (aborted) {
        s.uploadFailed = false
        setRetryUpload(false)
        return { ok: false, aborted: true }
      }
      s.uploadFailed = true
      setRetryUpload(true)
      setNote("The upload did not get through.")
      return { ok: false }
    } catch {
      if (mountedRef.current) {
        s.uploadFailed = true
        setRetryUpload(true)
        setNote("The upload did not get through.")
      }
      return { ok: false }
    }
  }, [])

  const applyPostStopRepair = useCallback((v: Voice, s: TextSession, rawParts: { text: string; lang?: string }[], t: Target) => {
    const rawJoined = rawParts.map(p => p.text).join(" ").trim()
    const rawClean = cleanDictated(rawJoined)
    s.rawText = rawClean

    if (!rawClean) {
      return
    }

    const words = cachedWordsFor(t)
    const ruledRaw = right(rawParts, words) || rawJoined
    const ruledClean = cleanDictated(ruledRaw)
    s.tidiedText = ruledClean

    if (!s.sentEarly) {
      if (!s.userTouched && valueRef.current === s.lastWritten) {
        const nextVal = spliceText(s, ruledClean)
        s.lastWritten = nextVal
        onChangeRef.current(nextVal)
      } else if (v.parts.length > s.appliedFirmCount) {
        const tail = cleanDictated(v.parts.slice(s.appliedFirmCount).map(p => p.text).join(" ").trim())
        s.appliedFirmCount = v.parts.length
        if (tail) {
          const cur = valueRef.current
          const sep = cur.length > 0 && !/\s$/.test(cur) ? " " : ""
          const nextVal = `${cur}${sep}${tail}`
          s.lastWritten = nextVal
          onChangeRef.current(nextVal)
        }
      }

      baselineByField.set(field, { text: s.lastWritten, target: t })
      if (rawClean !== ruledClean && !s.userTouched) {
        toggleRef.current = {
          takeId: v.id,
          raw: rawClean,
          tidied: ruledClean,
          showing: "tidied",
          prefix: s.prefix,
          lead: s.lead,
          trail: s.trail,
          suffix: s.suffix,
          lastWritten: s.lastWritten,
        }
        setToggleView("tidied")
      }
    }

    // Call POST /voice/right for fast-model polish; only apply if untouched, unsent, and same take.
    rightAbortRef.current?.abort()
    const controller = new AbortController()
    rightAbortRef.current = controller
    const timeout = setTimeout(() => controller.abort(), RIGHT_TIMEOUT_MS)
    setTidying(true)

    void fetch("/voice/right", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        parts: rawParts,
        ...(t.project ? { project: t.project } : {}),
      }),
      signal: controller.signal,
    })
      .then(async res => {
        if (!res.ok) return null
        return await res.json().catch(() => null) as { text?: string; by?: string } | null
      })
      .catch(() => null)
      .finally(() => {
        clearTimeout(timeout)
        if (mountedRef.current && rightAbortRef.current === controller) {
          setTidying(false)
        }
      })
      .then(data => {
        if (!mountedRef.current || sessionRef.current !== s || s.sentEarly) return
        const modelText = typeof data?.text === "string" ? data.text.trim() : ""
        if (modelText) {
          const modelClean = cleanDictated(modelText)
          if (modelClean && modelClean !== s.tidiedText) {
            s.tidiedText = modelClean
            const tog = toggleRef.current
            if (tog && tog.takeId === v.id) {
              tog.tidied = modelClean
            }
            if (!s.userTouched && valueRef.current === s.lastWritten && (!tog || tog.showing === "tidied")) {
              const nextVal = spliceText(s, modelClean)
              replaceWithoutMovingCursor(nextVal, s)
              baselineByField.set(field, { text: nextVal, target: t })
              if (s.rawText && s.rawText !== modelClean) {
                toggleRef.current = {
                  takeId: v.id,
                  raw: s.rawText,
                  tidied: modelClean,
                  showing: "tidied",
                  prefix: s.prefix,
                  lead: s.lead,
                  trail: s.trail,
                  suffix: s.suffix,
                  lastWritten: nextVal,
                }
                setToggleView("tidied")
              }
            }
          }
        }

        // Send right away: only when switch is ON and every safety guard holds.
        const canAutoSendBase = () =>
          mountedRef.current &&
          autoSendRef.current &&
          !!onSendRef.current &&
          !v.resumed &&
          !s.fromUndo &&
          !s.userTouched &&
          !s.sentEarly &&
          !s.uploadFailed &&
          sessionRef.current === s &&
          (!toggleRef.current || toggleRef.current.showing === "tidied") &&
          s.lastWritten.trim().length > 0

        if (canAutoSendBase()) {
          // Wait for React to flush the final text into controlled fields before onSend runs.
          setTimeout(() => {
            if (canAutoSendBase() && valueRef.current === s.lastWritten) {
              onSendRef.current!()
            }
          }, 25)
        }
      })
  }, [field, replaceWithoutMovingCursor])

  // Sync voice engine snapshots into field text, live screen-reader announcements, post-stop repair, and uploads.
  useEffect(() => {
    if (!voice) {
      setRetryUpload(false)
      setNote(prev => prev === "The upload did not get through." ? "" : prev)
      return
    }
    if (voice.state === "done" && settledTakeIds.has(voice.id)) return

    let s = sessionRef.current
    if (!s || s.takeId !== voice.id) {
      s = makeSession(voice.id, valueRef.current)
      sessionRef.current = s
      setRetryUpload(false)
      setNote(voice.resumed && voice.state === "done" ? "Your earlier dictation is ready." : "")
    }

    const firmParts = voice.parts.filter(p => p.firm)
    if (!voice.whole && !s.sentEarly && firmParts.length > s.appliedFirmCount && voice.state !== "done") {
      const newlyFirm = firmParts.slice(s.appliedFirmCount).map(p => p.text).join(" ").trim()
      if (newlyFirm) setFirmSpeak(cleanDictated(newlyFirm))

      const fullFirm = cleanDictated(firmParts.map(p => p.text).join(" ").trim())
      if (!s.userTouched && valueRef.current === s.lastWritten) {
        const nextVal = spliceText(s, fullFirm)
        s.lastWritten = nextVal
        s.appliedFirmCount = firmParts.length
        onChangeRef.current(nextVal)
      } else {
        s.userTouched = true
        const delta = cleanDictated(newlyFirm)
        s.appliedFirmCount = firmParts.length
        if (delta) {
          const cur = valueRef.current
          const sep = cur.length > 0 && !/\s$/.test(cur) ? " " : ""
          const nextVal = `${cur}${sep}${delta}`
          s.lastWritten = nextVal
          onChangeRef.current(nextVal)
        }
      }
    }

    if (voice.state === "done" && !s.settled) {
      s.settled = true
      settledTakeIds.add(voice.id)
      const t = resolveTarget()
      if (voice.resumed) setNote("Your earlier dictation is ready.")

      if (voice.whole) {
        if (!s.wholeHandled) {
          s.wholeHandled = true
          if (onRecordingRef.current && voice.recording && voice.name) {
            void runUpload(voice, s, undefined).then(res => {
              if (!mountedRef.current) return
              if (res.aborted) { taken(voice.id); return }
              if (!res.ok) return
              const returned = res.text?.trim()
              if (returned) {
                applyPostStopRepair(voice, s!, [{ text: returned }], t)
              } else {
                setNote("The recording is attached. It could not be turned into text.")
              }
              taken(voice.id)
            })
          }
        }
        return
      }

      const rawParts = voice.parts.map(p => ({ text: p.text, ...(p.lang ? { lang: p.lang } : {}) }))
      const hasWords = rawParts.some(p => p.text.trim().length > 0)
      const rawJoined = rawParts.map(p => p.text).join(" ").trim()
      const draftFold = fold(valueRef.current)
      const ruledJoined = hasWords ? (right(rawParts, cachedWordsFor(t)) || rawJoined) : ""
      const alreadyInDraft = Boolean(
        voice.resumed && hasWords && draftFold && (
          draftFold.includes(fold(rawJoined)) || (ruledJoined && draftFold.includes(fold(ruledJoined)))
        ),
      )
      if (hasWords && !alreadyInDraft) {
        const newlyFirm = voice.parts.slice(s.appliedFirmCount).map(p => p.text).join(" ").trim()
        if (newlyFirm) setFirmSpeak(cleanDictated(newlyFirm))
        applyPostStopRepair(voice, s, rawParts, t)
        // Teach keeps edits independently of Send. Replaying a handled take would
        // duplicate saved words or retry an insertion that exceeded the field limit.
        if (field.startsWith("teach ") || field === "teach.try" || field.startsWith("teach.try ")) markTextHandled(voice.id)
      } else if (!hasWords && voice.recording && voice.recording.size > 0 && onRecordingRef.current) {
        setNote("The recording is attached. No speech was heard.")
      }

      // Attach recording for fields that hold files (Composer), and call taken() only once upload succeeds.
      if (onRecordingRef.current && voice.recording && voice.name && !s.uploadStarted && !s.sentEarly) {
        void runUpload(voice, s, "done").then(res => {
          if (res.ok || res.aborted) taken(voice.id)
        })
      }
    }
  }, [voice, makeSession, resolveTarget, runUpload, applyPostStopRepair])

  // Actions: start, stop, cancel, undo, retry upload, toggle Raw/Tidied.
  const startRecording = useCallback(() => {
    if (!person) return
    clearTimeout(undoTimerRef.current)
    setUndoReady(false)
    setNote("")
    setRetryUpload(false)
    setToggleView(null)
    toggleRef.current = null
    setFieldOffer(field, undefined)
    rightAbortRef.current?.abort()
    void fetchWords(resolveTarget())
    const most = primary ? (isOwner(live.me) ? 1500 : 300) : (owner ? 600 : 300)
    void start({ field, person, target: resolveTarget(), most })
  }, [field, person, owner, primary, live.me, resolveTarget])

  const stopRecording = useCallback(() => {
    setSlidingCancel(false)
    stop()
  }, [])

  const cancelRecording = useCallback(() => {
    const v = voiceRef.current
    const hadAudio = !!v && (v.state === "on" || v.parts.length > 0)
    const s = sessionRef.current
    if (s && v && s.takeId === v.id && !s.userTouched && valueRef.current === s.lastWritten) {
      const restored = s.prefix + s.suffix
      s.lastWritten = restored
      onChangeRef.current(restored)
    }
    sessionRef.current = null
    rightAbortRef.current?.abort()
    setSlidingCancel(false)
    setNote("")
    drop()
    if (hadAudio) {
      setUndoReady(true)
      clearTimeout(undoTimerRef.current)
      undoTimerRef.current = setTimeout(() => setUndoReady(false), UNDO_SHOW_MS)
    }
  }, [])

  const handleUndo = useCallback(() => {
    clearTimeout(undoTimerRef.current)
    setUndoReady(false)
    undoneFields.add(field)
    if (!undo()) {
      undoneFields.delete(field)
    }
  }, [field])

  const handleToggleRaw = useCallback(() => {
    const tog = toggleRef.current
    if (!tog) return
    const nextShowing = tog.showing === "tidied" ? "raw" : "tidied"
    const nextSpan = nextShowing === "raw" ? tog.raw : tog.tidied
    const nextVal = spliceText(tog, nextSpan)
    tog.showing = nextShowing
    tog.lastWritten = nextVal
    if (sessionRef.current?.takeId === tog.takeId) {
      sessionRef.current.lastWritten = nextVal
    }
    setToggleView(nextShowing)
    onChangeRef.current(nextVal)
    baselineByField.set(field, { text: nextVal, target: resolveTarget() })
  }, [field, resolveTarget])

  const handleRetryUpload = useCallback(() => {
    const v = voiceRef.current
    const s = sessionRef.current
    if (!v || !s || !v.recording || !v.name || !onRecordingRef.current) return
    const mode = v.whole ? undefined : s.sentEarly ? "later" : "done"
    void runUpload(v, s, mode).then(res => {
      if (!mountedRef.current || !res.ok) return
      if (v.whole && res.text?.trim()) {
        applyPostStopRepair(v, s, [{ text: res.text.trim() }], resolveTarget())
      }
      taken(v.id)
    })
  }, [runUpload, applyPostStopRepair, resolveTarget])

  // Register this field for keyboard shortcuts, open-field tracking, send-early, and notifySent.
  useEffect(() => {
    if (!live.speech) return
    const id = nextEntryId++
    const entry: FieldEntry = {
      id,
      field,
      primary: !!primary,
      isOwner: () => owner,
      textarea,
      isRecording: () => {
        const st = voiceRef.current?.state
        return st === "asking" || st === "on"
      },
      toggle: () => {
        const st = voiceRef.current?.state
        if (st === "asking" || st === "on") stopRecording()
        else startRecording()
      },
      cancel: cancelRecording,
      hasPendingRecording: () => {
        const v = voiceRef.current
        return !!v && !v.whole && (v.state === "ending" || v.state === "waits") && !!v.recording
      },
      sendLater: () => {
        const v = voiceRef.current
        const s = sessionRef.current
        if (!v || !v.recording || !v.name || !onRecordingRef.current) return false
        const sess = s && s.takeId === v.id ? s : makeSession(v.id, valueRef.current)
        sessionRef.current = sess
        // The composer sends again by itself when the upload has its id: the same sound must not go up twice.
        if (sess.sentEarly && !sess.uploadFailed) return false
        sess.sentEarly = true
        rightAbortRef.current?.abort()
        void runUpload(v, sess, "later").then(res => {
          if (res.ok || res.aborted) taken(v.id)
        })
        return true
      },
      onFieldSent: (sentText?: string) => {
        const textToCheck = sentText ?? valueRef.current
        evaluateOffer(field, textToCheck, owner)
        baselineByField.delete(field)
        toggleRef.current = null
        setToggleView(null)
        setNote("")
        rightAbortRef.current?.abort()
        // Fileless fields (quest, tavern) keep sound on device until their text was sent, then taken().
        const v = voiceRef.current
        if (v && !onRecordingRef.current) {
          taken(v.id)
        }
        sessionRef.current = null
      },
    }
    entries.set(id, entry)
    syncShortcutListener()
    emitMounted()
    return () => {
      entries.delete(id)
      syncShortcutListener()
      emitMounted()
    }
  }, [live.speech, field, primary, owner, textarea, startRecording, stopRecording, cancelRecording, makeSession, runUpload])

  // Pointer gestures: tap to start/stop, hold to talk, slide away to cancel; system pointercancel keeps the sound.
  const isRecording = voice?.state === "asking" || voice?.state === "on"
  const isEnding = voice?.state === "ending"
  const isWaiting = voice?.state === "waits"
  const isFailed = voice?.state === "failed"

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return
    try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch {}
    if (isRecording) {
      gestureRef.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, startAt: Date.now(), action: "stop", sliding: false }
      return
    }
    gestureRef.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, startAt: Date.now(), action: "start", sliding: false }
    startRecording()
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const g = gestureRef.current
    if (!g || g.pointerId !== e.pointerId || g.action !== "start") return
    const dist = Math.hypot(e.clientX - g.startX, e.clientY - g.startY)
    const next = dist >= SLIDE_CANCEL_PX
    if (next !== g.sliding) {
      g.sliding = next
      setSlidingCancel(next)
    }
  }

  const onPointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const g = gestureRef.current
    if (!g || g.pointerId !== e.pointerId) return
    gestureRef.current = null
    try { e.currentTarget.releasePointerCapture?.(e.pointerId) } catch {}
    if (g.action === "stop") {
      stopRecording()
      return
    }
    if (g.sliding) {
      cancelRecording()
      return
    }
    const heldMs = Date.now() - g.startAt
    if (heldMs >= HOLD_MS) {
      stopRecording()
    }
  }

  const onPointerCancel = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const g = gestureRef.current
    if (!g || g.pointerId !== e.pointerId) return
    // A pointer cancelled by the system (call, OS gesture) must NEVER lose the sound.
    gestureRef.current = null
    setSlidingCancel(false)
  }

  const onButtonClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    // Handle keyboard activation (Enter/Space) cleanly; pointer interactions are already handled in pointer events.
    if (e.detail !== 0) return
    if (isRecording) stopRecording()
    else startRecording()
  }

  if (!live.speech) return null

  const firmText = voice?.parts.filter(p => p.firm).map(p => p.text).join(" ").trim() ?? ""
  const softText = voice?.parts.filter(p => !p.firm).map(p => p.text).join(" ").trim() ?? ""
  const showLiveLine = (isRecording || isEnding) && (!!firmText || !!softText)

  const statusText =
    isFailed ? (voice?.why || "Could not use the microphone.")
      : isRecording && voice?.quiet && voice?.why ? voice.why
      : minutes ? laterSentence(minutes)
      : isWaiting ? waitingSentence(voice?.why)
      : isEnding ? "Finishing what you said…"
      : tidying ? "Tidying up…"
      : note

  return <div className="dictation" data-state={voice?.state ?? "idle"} data-sliding={slidingCancel || undefined}>
    <span className="sr-only" aria-live="polite" aria-atomic="true">{firmSpeak}</span>

    {showLiveLine && <p className="voice-live" aria-label="Heard so far">
      {firmText && <span className="voice-firm">{firmText}</span>}
      {firmText && softText ? " " : ""}
      {softText && <span className="voice-soft">{softText}</span>}
    </p>}

    <div className="voice-bar">
      {isRecording ? <>
        <button
          type="button"
          className="icon-button voice-cancel"
          aria-label="Throw the recording away"
          title="Throw away (Esc)"
          onClick={cancelRecording}
        >
          <Icon name="close" />
        </button>
        <div className="voice-meter">
          <VoiceWave active={voice?.state === "on"} />
          <span className="voice-time" aria-label="Recording time">{formatTime(voice?.seconds ?? 0)}</span>
          {slidingCancel && <span className="voice-slide-hint" role="status">Release to cancel</span>}
          {!slidingCancel && gestureRef.current?.action === "start" && <span className="voice-slide-hint">Slide away to cancel</span>}
        </div>
        <button
          type="button"
          className="voice-btn voice-stop"
          ref={button => {
            if (!button) return
            // Pointerup replaces Stop with the switch. Cancel the synthetic click before it can land there.
            const preventClick = (e: TouchEvent) => e.preventDefault()
            button.addEventListener("touchstart", preventClick, { passive: false })
            return () => button.removeEventListener("touchstart", preventClick)
          }}
          aria-label={slidingCancel ? "Release to cancel recording" : "Stop dictation"}
          title={`Stop (${SHORTCUT_TEXT})`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onClick={onButtonClick}
          onContextMenu={e => e.preventDefault()}
        >
          <Icon name="stop" size={18} />
          <span>{slidingCancel ? "Cancel" : "Stop"}</span>
        </button>
      </> : <>
        <button
          type="button"
          className="voice-btn"
          aria-label="Dictate"
          title={`Dictate (${SHORTCUT_TEXT})`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onClick={onButtonClick}
          onContextMenu={e => e.preventDefault()}
        >
          <Icon name="mic" size={18} />
          <span>Dictate</span>
        </button>

        {toggleView && <Button feelKind={false}
          type="button"
          className="quiet voice-toggle"
          onClick={handleToggleRaw}
        >
          {toggleView === "tidied" ? "As I said it" : "Tidied"}
        </Button>}

        {onSend && <label className="switch voice-auto" htmlFor={switchId}>
          <input
            id={switchId}
            type="checkbox"
            role="switch"
            checked={autoSend}
            onChange={e => toggleAutoSend(e.target.checked)}
          />
          <span>Send right away</span>
        </label>}
      </>}
    </div>

    {undoReady && !isRecording && <div className="voice-undo" role="status">
      <span>Thrown away.</span>
      <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={handleUndo}>Undo</Button>
    </div>}

    {statusText && <div className="voice-status" data-kind={isFailed ? "error" : isWaiting || minutes || (isRecording && voice?.quiet) ? "warn" : "info"} role={isFailed ? "alert" : "status"}>
      <span>{statusText}</span>
      {retryUpload && <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={handleRetryUpload}>Try again</Button>}
    </div>}

    {!hideOffer && <VoiceOffer field={field} />}
  </div>
}

// --- One small line in app.tsx when a waiting dictation belongs to another field ---

export function WaitingVoiceBanner({ route, project, view }: { route: Route; project?: Project; view: string }) {
  const live = useLive()
  const person = live.me?.id ?? ""
  const waitingList = useWaiting(live.speech && person ? person : "")
  // Re-evaluate whenever any Dictation component mounts or unmounts.
  useSyncExternalStore(
    fn => { mountedListeners.add(fn); return () => { mountedListeners.delete(fn) } },
    () => mountedVersion,
    () => 0,
  )

  // Pick the first waiting/ready/ending take whose field is NOT currently open.
  const other = waitingList.find(v => {
    if (v.state === "asking" || v.state === "on") return false
    if (v.state === "failed" && !v.recording && !v.parts.length) return false
    if (isFieldOpen(v.field)) return false
    return true
  })
  const minutes = useMinutesLeft(other?.later)
  if (!live.speech || !person || !other) return null

  let label = "another field"
  let href = "#"
  if (other.field.startsWith("quest ")) {
    const parts = other.field.split(" ")
    const qid = parts[1] ?? ""
    const q = live.quest.find(x => x.id === qid)
    if (q) {
      label = q.n !== undefined ? `Quest ${q.n}: ${q.title}` : q.title
      href = `#w/${q.project}/quest/${q.id}`
    } else {
      label = "a quest"
      href = project ? `#w/${project.id}/board` : "#"
    }
  } else if (other.field.startsWith("tavern ")) {
    const pid = other.field.slice(7)
    const p = live.project.find(x => x.id === pid)
    label = p ? `${p.name} notes` : "notes"
    href = `#w/${pid}/history/notes`
  } else {
    const p = live.project.find(x => x.id === other.field)
    label = p ? `${p.name} (God)` : "a God"
    href = p ? `#w/${p.id}/chat` : "#"
  }

  // Silence unused route/view lint while keeping them as reactive triggers when navigating.
  void route
  void view

  const ready = other.state === "done"
  return <div className="voice-waiting-bar" role="status">
    {!ready && minutes
      // One sentence, and all of it is the way there.
      ? <a className="voice-waiting-later" href={href}>{laterSentence(minutes, <b>{label}</b>)}</a>
      : <>
        <span>{ready ? "Something you said is ready in" : "Something you said is waiting in"}</span>
        <a href={href}>{label}</a>
      </>}
  </div>
}

// --- The owner's own words, in the tab "Voice" of the settings ---

function parseHeardInput(raw: string): string[] {
  return raw
    .split(/[,;\n]+/)
    .map(s => s.trim())
    .filter(Boolean)
}

export function VoiceWords() {
  const live = useLive()
  const owner = isOwner(live.me)
  const [newWord, setNewWord] = useState("")
  const [newHeard, setNewHeard] = useState("")
  const [formError, setFormError] = useState("")
  const [editing, setEditing] = useState<{ was: string; word: string; heard: string } | null>(null)

  if (!owner) return null

  const words = live.settings.find(s => s.id === "main")?.words ?? []

  const addEntry = (e: FormEvent) => {
    e.preventDefault()
    setFormError("")
    const w = newWord.trim()
    const heard = parseHeardInput(newHeard)
    if (!w) return
    if (looksSecret(w) || heard.some(looksSecret)) {
      setFormError("Do not put secrets in the word list.")
      return
    }
    if (order("word", { word: w, heard })) {
      invalidateWords()
      setNewWord("")
      setNewHeard("")
    }
  }

  const saveEdit = (e: FormEvent) => {
    e.preventDefault()
    if (!editing) return
    setFormError("")
    const w = editing.word.trim()
    const heard = parseHeardInput(editing.heard)
    if (!w) return
    if (looksSecret(w) || heard.some(looksSecret)) {
      setFormError("Do not put secrets in the word list.")
      return
    }
    if (order("word", { was: editing.was, word: w, heard, replace: true })) {
      invalidateWords()
      setEditing(null)
    }
  }

  const removeEntry = (word: string) => {
    if (order("word.gone", { word })) {
      invalidateWords()
      if (editing && fold(editing.was) === fold(word)) setEditing(null)
    }
  }

  return <div className="voice-words-block">
      {words.length > 0 ? <ul className="voice-words-list">
        {words.map(w => {
          const isEdit = editing && fold(editing.was) === fold(w.word)
          if (isEdit) {
            return <li key={w.word} className="voice-word-edit">
              <form className="stack" onSubmit={saveEdit}>
                <label>Word
                  <input value={editing.word} maxLength={80} required onChange={e => setEditing({ ...editing, word: e.target.value })} />
                </label>
                <label>What is heard instead (separated by commas)
                  <input value={editing.heard} maxLength={400} placeholder="itcher, icor" onChange={e => setEditing({ ...editing, heard: e.target.value })} />
                </label>
                <div className="orders">
                  <Button kind="main" type="submit" className="go" disabled={!editing.word.trim()}>Save</Button>
                  <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => setEditing(null)}>Cancel</Button>
                </div>
              </form>
            </li>
          }
          return <li key={w.word} className="voice-word-row">
            <div className="voice-word-text">
              <b>{w.word}</b>
              <small>{w.heard.length ? `Heard instead: ${w.heard.join(", ")}` : "Exact spelling only"}</small>
            </div>
            <div className="voice-word-actions">
              <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => setEditing({ was: w.word, word: w.word, heard: w.heard.join(", ") })}>Change</Button>
              <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => removeEntry(w.word)}>Remove</Button>
            </div>
          </li>
        })}
      </ul> : <p><small>No own words added yet.</small></p>}

      <form className="stack voice-word-add" onSubmit={addEntry}>
        <div className="two">
          <label>Word
            <input value={newWord} maxLength={80} placeholder="TerraScale" onChange={e => setNewWord(e.target.value)} />
          </label>
          <label>What is heard instead
            <input value={newHeard} maxLength={400} placeholder="terascale, terra scale" onChange={e => setNewHeard(e.target.value)} />
          </label>
        </div>
        {formError && <p className="why" role="alert">{formError}</p>}
        <div className="orders">
          <Button kind="main" type="submit" className="go" disabled={!newWord.trim()}>Add word</Button>
        </div>
      </form>
  </div>
}
