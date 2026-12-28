/** Cited passages: sources (`data-cite`), page-wide selection listener, chips with comments, sent cite cards, and `openCite`.
 *  Kept free of chat internals so other pages (quest pages, findings, tasks, changes) reuse the same parts directly. */
import { readerKey } from "./reply-draft.ts"
import { where } from "./where.ts"
import { activeAnswer } from "./answer-session.ts"
import { useEffect, useLayoutEffect, type ComponentProps, useRef, useSyncExternalStore } from "react"
import { cut, MAX_CITE_CHARS, MAX_CITE_NOTE, MAX_CITES, standsInMarkdown } from "../cite.ts"
import { snippet } from "../reply.ts"
import { hide } from "../secret.ts"
import type { CiteChange, Quest, Task } from "../types.ts"
import { reducedMotion } from "./effects/prefs.ts"
import { makeId, parseDraftCite, parseDraftCiteChange, parseDraftCites, visibleCites, type DraftCite, type DraftCiteChange } from "./outbox.ts"
import { Icon } from "./ui.tsx"
import { citeLabel, validCiteTime } from "./cite-label.ts"

export { placeFloatButton } from "./game/cite-position.ts"

type DiffSelection = typeof import("./game/cite-diff.ts")
let diffSelection: DiffSelection | undefined

export function registerDiffSelection(reader: DiffSelection) {
  diffSelection = reader
}

type CiteUI = typeof import("./game/cite-ui.ts")
let ui: CiteUI | undefined
let loading: Promise<CiteUI> | undefined
const uiListeners = new Set<() => void>()
const subscribeUI = (f: () => void) => (uiListeners.add(f), () => void uiListeners.delete(f))

const importUI = () => import("./game/cite-ui.ts")
let failures = 0

function loadUI(): Promise<CiteUI> {
  if (loading) return loading
  // A failed import can stick in the browser's module map. Retry only the
  // bundled entry URL so the controls still share React and the draft store.
  const url = failures && importUI.toString().match(/import\s*\(\s*["']([^"']+)/)?.[1]
  const request: Promise<CiteUI> = url ? import(`${url}?cite=${failures}`) : importUI()
  return loading = request.then(module => {
    ui = module
    for (const listener of uiListeners) listener()
    return module
  }).catch(error => {
    failures++
    loading = undefined
    throw error
  })
}

function useCiteUI(needed: boolean) {
  const ready = useSyncExternalStore(subscribeUI, () => ui, () => undefined)
  useLayoutEffect(() => {
    if (!needed || ready) return
    const load = () => void loadUI().catch(error => console.error("Could not load citations", error))
    // The offline request may still be settling when connectivity returns.
    const reconnect = () => loading ? void loading.catch(load) : load()
    window.addEventListener("online", reconnect)
    load()
    return () => window.removeEventListener("online", reconnect)
  }, [needed, ready])
  return ready
}

export function ComposerCites(props: ComponentProps<CiteUI["ComposerCites"]>) {
  const cites = useDraftCites(props.chat)
  const needed = cites.length > 0
  const view = useCiteUI(needed)
  useLayoutEffect(() => {
    if (!view || !needed) return
    visibleCites.add(cites)
    return () => { visibleCites.delete(cites) }
  }, [cites, view, needed])
  return needed && view ? <view.ComposerCites {...props} /> : null
}

export function OutboxCites(props: ComponentProps<CiteUI["OutboxCites"]>) {
  const view = useCiteUI(!!props.cites.length)
  return props.cites.length && view ? <view.OutboxCites {...props} /> : null
}

export function MessageCites(props: ComponentProps<CiteUI["MessageCites"]>) {
  const view = useCiteUI(!!props.cites.length)
  return props.cites.length && view ? <view.MessageCites {...props} /> : null
}

export function CiteGoneBanner(props: ComponentProps<CiteUI["CiteGoneBanner"]>) {
  const view = useCiteUI(true)
  return view ? <view.CiteGoneBanner {...props} /> : null
}

export type { DraftCite, DraftCiteChange }

// ==========================================================================
// 1. SOURCES & SCOPE
// ==========================================================================

export type CiteSource = {
  message?: string
  quest?: string
  project?: string
  part?: string
  task?: string
  agent?: string
  turn?: number
  sourceAt?: number
  change?: DraftCiteChange
  where?: string
  from?: "you" | "god" | "quest"
}

/** Builds the `data-cite` attribute object for a citable element on a quest page. */
export function questCiteAttr(
  q: Pick<Quest, "id" | "n" | "title" | "project">,
  opts?: {
    part?: string
    task?: Pick<Task, "id" | "n" | "title">
    where?: string
    disabled?: boolean
  },
): { "data-cite"?: string } {
  if (opts?.disabled) return {}
  const base = `Quest ${q.n}: ${snippet(q.title, 60)}`
  const where = opts?.where ?? (
    opts?.task
      ? `${base}, task ${opts.task.n}${opts.task.title ? `: ${snippet(opts.task.title, 40)}` : ""}`
      : opts?.part
        ? `${base}, ${opts.part}`
        : base
  )
  return citeAttr({
    quest: q.id,
    project: q.project,
    ...(opts?.part ? { part: opts.part } : {}),
    ...(opts?.task ? { task: opts.task.id } : {}),
    from: "quest",
    where,
  })
}

/** Keep the same source fields on both sides of the DOM boundary. */
function cleanSource(value: unknown): CiteSource | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const raw = value as Record<string, unknown>
  const source: CiteSource = {}
  for (const key of ["message", "quest", "project", "part", "task", "agent", "where"] as const) {
    const field = raw[key]
    if (typeof field === "string" && field) source[key] = field
  }
  if (source.message && validCiteTime(raw.sourceAt)) source.sourceAt = raw.sourceAt
  if (typeof raw.turn === "number" && Number.isInteger(raw.turn) && raw.turn >= 0) source.turn = raw.turn
  if (!source.message && !source.quest && source.turn === undefined) return
  const change = parseDraftCiteChange(raw.change)
  if (change) source.change = change
  if (raw.from === "you" || raw.from === "god" || raw.from === "quest") source.from = raw.from
  return source
}

export function citeAttr(source: CiteSource | undefined): { "data-cite"?: string } {
  const clean = cleanSource(source)
  return clean ? { "data-cite": JSON.stringify(clean) } : {}
}

export function readCiteSource(el: Element | null): CiteSource | undefined {
  const raw = el?.getAttribute("data-cite")
  if (!raw) return undefined
  try {
    return cleanSource(JSON.parse(raw))
  } catch {
    return undefined
  }
}

/** Chat key (`<projectId>`) that a source belongs to. */
export function citeChatOf(source: Pick<CiteSource, "project">): string | undefined {
  if (source.project) return source.project
  return undefined
}

/** Enforces workspace scope rules matching server `resolveCites`. */
export function citeAllowedInChat(chat: string, source: CiteSource): boolean {
  if (!chat) return false
  if (source.message) return source.project === chat
  if (source.quest) return source.project === chat
  if (source.turn !== undefined) return source.project === chat
  return false
}

export function citePointerKey(p: Pick<CiteSource, "message" | "quest" | "part" | "task" | "agent" | "turn" | "change">): string {
  const ch = p.change ? `${p.change.view}:${p.change.path}:${p.change.line}:${p.change.to ?? ""}:${p.change.side}` : ""
  return [p.message ?? "", p.quest ?? "", p.part ?? "", p.task ?? "", p.agent ?? "", p.turn ?? "", ch].join("\0")
}

const normText = (s: string) => s.replace(/\s+/g, " ").trim()

// ==========================================================================
// 2. DRAFT CITES STORE (persisted in localStorage, works when chat is hidden)
// ==========================================================================

const citeBoxes = new Map<string, DraftCite[]>()
const editingKeys = new Map<string, string | undefined>()
const citeStoreListeners = new Set<() => void>()
const subscribeCiteStore = (f: () => void) => (citeStoreListeners.add(f), () => void citeStoreListeners.delete(f))
const emitCiteStore = () => { for (const f of citeStoreListeners) f() }

// Quiet bottom bar shown after citing from a page whose writing box is not on screen.
type AwayBarState = { chat: string; key: string; focusComment: boolean; seq: number }
let awayBarState: AwayBarState | undefined
let awayBarSeq = 0

function setAwayBar(next: AwayBarState | undefined) {
  awayBarState = next
  emitCiteStore()
}

export function dismissAwayBar() {
  if (!awayBarState) return
  setAwayBar(undefined)
}

export function useAwayBar(): AwayBarState | undefined {
  return useSyncExternalStore(subscribeCiteStore, () => awayBarState, () => undefined)
}

// Pending focus handoff so "Write to the God / room" lands with focus inside the chat composer textarea.
const composerFocusers = new Map<string, () => void>()
let pendingComposerFocus: string | undefined

export function registerComposerFocus(chat: string, fn: () => void): () => void {
  composerFocusers.set(chat, fn)
  if (pendingComposerFocus === chat) {
    pendingComposerFocus = undefined
    fn()
  }
  return () => {
    if (composerFocusers.get(chat) === fn) composerFocusers.delete(chat)
  }
}

export function requestComposerFocus(chat: string) {
  const fn = composerFocusers.get(chat)
  if (fn) {
    pendingComposerFocus = undefined
    fn()
  } else {
    pendingComposerFocus = chat
  }
}

const EMPTY_CITES: DraftCite[] = []

function readCiteBox(chat: string): DraftCite[] {
  const key = readerKey(chat)
  let list = citeBoxes.get(key)
  if (!list) {
    try {
      list = parseDraftCites(JSON.parse(localStorage.getItem(`cites ${key}`) ?? "[]"), makeId)
    } catch {
      list = []
    }
    citeBoxes.set(key, list)
  }
  return list
}

function writeCiteBox(chat: string, list: DraftCite[]) {
  const key = readerKey(chat)
  citeBoxes.set(key, list)
  try {
    if (list.length) {
      const safe = list.map(c => {
        const cleanText = hide(c.text)
        const cleanNote = c.note !== undefined ? hide(c.note) : undefined
        return {
          ...c,
          text: cleanText,
          ...(cleanNote !== undefined && cleanNote !== "" ? { note: cleanNote } : { note: undefined }),
        }
      })
      localStorage.setItem(`cites ${key}`, JSON.stringify(safe))
    } else {
      localStorage.removeItem(`cites ${key}`)
    }
  } catch {}
  emitCiteStore()
}

export function getDraftCites(chat: string): DraftCite[] {
  return chat ? readCiteBox(chat) : EMPTY_CITES
}

export function useDraftCites(chat: string): DraftCite[] {
  return useSyncExternalStore(subscribeCiteStore, () => getDraftCites(chat), () => EMPTY_CITES)
}

export function useEditingCiteKey(chat: string): string | undefined {
  return useSyncExternalStore(subscribeCiteStore, () => editingKeys.get(chat), () => undefined)
}

export function setEditingCiteKey(chat: string, key: string | undefined) {
  if (editingKeys.get(chat) === key) return
  if (key === undefined) editingKeys.delete(chat)
  else editingKeys.set(chat, key)
  emitCiteStore()
}

export type AddCiteInput = CiteSource & {
  text: string
  of?: number
  note?: string
}

export type AddCiteResult =
  | { status: "added"; key: string; cite: DraftCite }
  | { status: "duplicate"; key: string; cite: DraftCite }
  | { status: "full" }
  | { status: "invalid" }

/**
 * Adds a cited passage to a chat's draft box. Works even while that chat is not currently shown.
 * Citing the same passage of the same place again opens the chip that is already there.
 */
export function addCite(
  chat: string,
  input: AddCiteInput,
  opts?: { openComment?: boolean; announce?: boolean },
): AddCiteResult {
  if (!chat || !citeAllowedInChat(chat, input)) return { status: "invalid" }
  const cleanedRaw = hide(input.text).replace(/\r\n?/g, "\n").trim()
  if (!cleanedRaw) return { status: "invalid" }
  const cleanRes = cut(cleanedRaw, MAX_CITE_CHARS, input.of)
  const cleanNote = input.note !== undefined ? hide(input.note).replace(/\r\n?/g, "\n").slice(0, MAX_CITE_NOTE) : undefined
  const parsed = parseDraftCite({
    ...input,
    where: input.where || (input.quest ? "Quest" : "Message"),
    text: cleanRes.text,
    ...(cleanRes.of !== undefined ? { of: cleanRes.of } : {}),
    ...(cleanNote ? { note: cleanNote } : {}),
  })
  if (!parsed) return { status: "invalid" }

  const list = readCiteBox(chat)
  const ptr = citePointerKey(parsed)
  const wantedText = normText(parsed.text)
  const composerHere = activeChatScope?.chat === chat && !activeChatScope.archived
  const existing = list.find(c => citePointerKey(c) === ptr && normText(c.text) === wantedText)
  if (existing) {
    if (composerHere) {
      awayBarState = undefined
      editingKeys.set(chat, existing.key)
    } else {
      editingKeys.delete(chat)
      awayBarState = { chat, key: existing.key, focusComment: opts?.openComment !== false && isFinePointer(), seq: ++awayBarSeq }
    }
    emitCiteStore()
    if (opts?.announce !== false) announceCite("Already cited. Opened its comment.")
    return { status: "duplicate", key: existing.key, cite: existing }
  }

  if (list.length >= MAX_CITES) {
    if (opts?.announce !== false) announceCite("At most 10 passages can be cited in one message.")
    return { status: "full" }
  }

  const next = [...list, parsed]
  if (composerHere) {
    awayBarState = undefined
    if (opts?.openComment) editingKeys.set(chat, parsed.key)
  } else {
    editingKeys.delete(chat)
    awayBarState = { chat, key: parsed.key, focusComment: Boolean(opts?.openComment) && isFinePointer(), seq: ++awayBarSeq }
  }
  writeCiteBox(chat, next)
  if (opts?.announce !== false) {
    announceCite(parsed.where ? `Cited passage from ${citeLabel(parsed)}.` : "Cited passage.")
  }
  return { status: "added", key: parsed.key, cite: parsed }
}

export function updateCiteNote(chat: string, key: string, note: string) {
  const list = readCiteBox(chat)
  const clipped = note.replace(/\r\n?/g, "\n").slice(0, MAX_CITE_NOTE)
  let changed = false
  const next = list.map(c => {
    if (c.key !== key) return c
    changed = true
    const updated: DraftCite = { ...c }
    if (clipped) updated.note = clipped
    else delete updated.note
    return updated
  })
  if (changed) writeCiteBox(chat, next)
}

export function removeCite(chat: string, key: string) {
  const list = readCiteBox(chat)
  const next = list.filter(c => c.key !== key)
  if (next.length === list.length) return
  if (editingKeys.get(chat) === key) editingKeys.delete(chat)
  if (awayBarState?.chat === chat) {
    if (!next.length) awayBarState = undefined
    else if (awayBarState.key === key) awayBarState = { ...awayBarState, key: next[next.length - 1]!.key }
  }
  writeCiteBox(chat, next)
}

export function clearCites(chat: string) {
  editingKeys.delete(chat)
  if (awayBarState?.chat === chat) awayBarState = undefined
  writeCiteBox(chat, [])
}

export function replaceCites(chat: string, cites: readonly DraftCite[]) {
  editingKeys.delete(chat)
  const safe = cites.slice(0, MAX_CITES).map(c => parseDraftCite(c)).filter((c): c is DraftCite => !!c)
  writeCiteBox(chat, safe)
}

// ==========================================================================
// 3. POLITE ANNOUNCEMENTS
// ==========================================================================

let liveAnnouncement = { text: "", seq: 0 }
const announceListeners = new Set<() => void>()
const subscribeAnnounce = (f: () => void) => (announceListeners.add(f), () => void announceListeners.delete(f))
let announceClearTimer: ReturnType<typeof setTimeout> | undefined

export function announceCite(text: string) {
  liveAnnouncement = { text, seq: liveAnnouncement.seq + 1 }
  for (const f of announceListeners) f()
  clearTimeout(announceClearTimer)
  announceClearTimer = setTimeout(() => {
    liveAnnouncement = { text: "", seq: liveAnnouncement.seq + 1 }
    for (const f of announceListeners) f()
  }, 4000)
}

// ==========================================================================
// 4. ACTIVE CHAT SCOPE REGISTRATION (so CiteLayer knows archived & HoldBar ownership)
// ==========================================================================

type ChatScope = { chat: string; archived: boolean; ownsTouchBar: boolean }
export let activeChatScope: ChatScope | undefined
const scopeListeners = new Set<() => void>()
export const subscribeScope = (f: () => void) => (scopeListeners.add(f), () => void scopeListeners.delete(f))
const emitScope = () => { for (const f of scopeListeners) f() }

/** Registers the currently shown chat with CiteLayer so touch selection uses HoldBar (one bar, not two) and archived chats hide Cite. */
export function useRegisterChatScope(chat: string, archived: boolean) {
  useLayoutEffect(() => {
    const scope: ChatScope = { chat, archived, ownsTouchBar: !archived }
    activeChatScope = scope
    if (archived || (activeSel && activeSel.chat !== chat)) clearSelectionState({ notifyExternal: true })
    if (archived) setEditingCiteKey(chat, undefined)
    if (awayBarState) {
      awayBarState = undefined
      emitCiteStore()
    }
    emitScope()
    return () => {
      if (activeChatScope === scope) {
        activeChatScope = undefined
        if (!ui) setEditingCiteKey(chat, undefined)
        emitScope()
      }
    }
  }, [chat, archived])
}

// ==========================================================================
// 5. PAGE-WIDE SELECTION TRACKER (one selectionchange listener mounted in app.tsx)
// ==========================================================================

export type RectBox = { left: number; top: number; right: number; bottom: number; width: number; height: number }

export type ActiveSelection = {
  source: CiteSource
  chat: string
  text: string
  rect: RectBox
  endRect: RectBox
  clientRects: RectBox[]
  sourceEl: HTMLElement
  mode: "mouse" | "touch"
  at: number
}

const EDITABLE_SELECTOR = "input, textarea, select, [contenteditable]"

export function isFinePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches
}

export function toRectBox(r: DOMRect): RectBox {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
}

function isInField(node: Node | null): boolean {
  if (!node) return false
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  return !!el?.closest(EDITABLE_SELECTOR)
}

/**
 * Reads the current DOM selection, trimming ends that only reach into whitespace of a neighbour.
 * Checks light-DOM `[data-cite]` sources first, then shadow-rooted diff sources (`[data-cite-diff]`).
 * Returns undefined if selection is collapsed, inside a field, outside a citable source,
 * or spans across two separate sources.
 */
export function readValidSelection(mode: "mouse" | "touch"): ActiveSelection | undefined {
  if (typeof window === "undefined" || typeof document === "undefined") return undefined
  const activeEl = document.activeElement
  if (activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement) {
    try {
      if ((activeEl.selectionStart ?? 0) !== (activeEl.selectionEnd ?? 0)) return undefined
    } catch {}
  } else if (activeEl && activeEl.matches?.("[contenteditable]")) {
    return undefined
  }

  const sel = window.getSelection?.()
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    return diffSelection?.readShadowDiffSelection(mode)
  }
  const range = sel.getRangeAt(0)
  if (range.collapsed) {
    return diffSelection?.readShadowDiffSelection(mode)
  }
  if (isInField(range.startContainer) || isInField(range.endContainer) || isInField(range.commonAncestorContainer)) {
    return undefined
  }

  // Collect all text nodes intersecting `range` that have at least one non-whitespace character inside `range`.
  const textHits: { node: Text; start: number; end: number; firstNonWs: number; lastNonWs: number }[] = []
  const inspectText = (n: Text) => {
    const start = n === range.startContainer ? range.startOffset : 0
    const end = n === range.endContainer ? range.endOffset : n.data.length
    if (start >= end) return
    try {
      if (range.comparePoint(n, start) !== 0 || range.comparePoint(n, end) !== 0) return
    } catch {
      return
    }
    const parent = n.parentElement
    if (parent?.closest(".sr-only, [aria-hidden='true']")) return
    const slice = n.data.slice(start, end)
    const leadMatch = /\S/.exec(slice)
    if (!leadMatch) return
    let lastNonWs = end - 1
    while (lastNonWs > start + leadMatch.index && !/\S/.test(n.data[lastNonWs]!)) lastNonWs--
    textHits.push({ node: n, start, end, firstNonWs: start + leadMatch.index, lastNonWs })
  }

  if (range.commonAncestorContainer.nodeType === Node.TEXT_NODE) {
    inspectText(range.commonAncestorContainer as Text)
  } else {
    const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT)
    let cur: Node | null
    while ((cur = walker.nextNode())) {
      if (!range.intersectsNode(cur)) continue
      inspectText(cur as Text)
    }
  }

  if (!textHits.length) return diffSelection?.readShadowDiffSelection(mode)

  const firstHit = textHits[0]!
  const lastHit = textHits[textHits.length - 1]!

  // Nearest `[data-cite]` that holds both ends (and every non-whitespace text node in between).
  let candidate = firstHit.node.parentElement?.closest<HTMLElement>("[data-cite]") ?? null
  while (candidate && !candidate.contains(lastHit.node)) {
    candidate = candidate.parentElement?.closest<HTMLElement>("[data-cite]") ?? null
  }
  if (!candidate) return diffSelection?.readShadowDiffSelection(mode)
  for (const hit of textHits) {
    if (!candidate.contains(hit.node)) return diffSelection?.readShadowDiffSelection(mode)
  }

  const source = readCiteSource(candidate)
  if (!source) return undefined
  const chat = citeChatOf(source)
  if (!chat) return undefined
  // Respect active chat scope: never allow citing into an archived chat or across room/owner chat boundary.
  if (activeChatScope) {
    if (activeChatScope.archived && activeChatScope.chat === chat) return undefined
    if (!citeAllowedInChat(activeChatScope.chat, source)) return undefined
  } else if (!citeAllowedInChat(chat, source)) {
    return undefined
  }

  const trimmedRange = document.createRange()
  trimmedRange.setStart(firstHit.node, firstHit.firstNonWs)
  trimmedRange.setEnd(lastHit.node, lastHit.lastNonWs + 1)

  const text = sel.toString().replace(/\r\n?/g, "\n").trim()
  if (!text) return undefined

  const rect = toRectBox(trimmedRange.getBoundingClientRect())
  if (rect.width === 0 && rect.height === 0) return undefined
  const rawRects = [...trimmedRange.getClientRects()].map(toRectBox).filter(r => r.width > 0 && r.height > 0)
  const endRect = rawRects.at(-1) ?? rect

  return {
    source,
    chat: activeChatScope ? activeChatScope.chat : chat,
    text,
    rect,
    endRect,
    clientRects: rawRects.length ? rawRects : [rect],
    sourceEl: candidate,
    mode,
    at: Date.now(),
  }
}

// --- Shared reactive selection state ---

export type LineCiteSelection = Omit<ActiveSelection, "mode" | "at"> & {
  mode?: "mouse" | "touch"
  onClear?: () => void
  measureRects?: () => { rect: RectBox; endRect: RectBox; clientRects: RectBox[] } | undefined
}

type StoredLineSelection = ActiveSelection & {
  onClear?: () => void
  measureRects?: () => { rect: RectBox; endRect: RectBox; clientRects: RectBox[] } | undefined
}

let activeSel: ActiveSelection | undefined
let lastValidSel: ActiveSelection | undefined
let pinnedSel: ActiveSelection | undefined
let externalSel: StoredLineSelection | undefined
let mouseDragging = false
let lastTouchAt = 0
let graceTimer: ReturnType<typeof setTimeout> | undefined
const selListeners = new Set<() => void>()
const subscribeSel = (f: () => void) => (selListeners.add(f), () => void selListeners.delete(f))
const emitSel = () => { for (const f of selListeners) f() }

function currentMode(): "mouse" | "touch" {
  if (!isFinePointer()) return "touch"
  if (Date.now() - lastTouchAt < 1200) return "touch"
  return "mouse"
}

function clearGrace() {
  clearTimeout(graceTimer)
  graceTimer = undefined
}

function clearSelectionState(opts?: { notifyExternal?: boolean }) {
  clearGrace()
  const prevExt = externalSel
  externalSel = undefined
  activeSel = undefined
  lastValidSel = undefined
  pinnedSel = undefined
  if (opts?.notifyExternal && prevExt?.onClear) prevExt.onClear()
  emitSel()
}

/** Publishes a line-number selection from a diff view so the same Cite button/bar handles it. */
export function setLineCiteSelection(sel: LineCiteSelection | undefined) {
  if (!sel) {
    clearLineCiteSelection({ notify: false })
    return
  }
  const chat = activeChatScope ? activeChatScope.chat : sel.chat
  if (!chat || !citeAllowedInChat(chat, sel.source)) return
  if (activeChatScope && activeChatScope.archived && activeChatScope.chat === chat) return
  try { window.getSelection()?.removeAllRanges() } catch {}
  diffSelection?.clearShadowSelections()
  clearGrace()
  const stored: StoredLineSelection = {
    ...sel,
    chat,
    mode: sel.mode ?? currentMode(),
    at: Date.now(),
  }
  externalSel = stored
  lastValidSel = stored
  pinnedSel = undefined
  activeSel = stored
  emitSel()
}

/** Clears the active line-number selection if one is published. */
export function clearLineCiteSelection(opts?: { notify?: boolean }) {
  const prev = externalSel
  if (!prev) return
  externalSel = undefined
  if (opts?.notify && prev.onClear) prev.onClear()
  if (activeSel === prev) {
    activeSel = undefined
    if (lastValidSel === prev) lastValidSel = undefined
    if (pinnedSel === prev) pinnedSel = undefined
    emitSel()
  }
}

function setActiveSelection(next: ActiveSelection | undefined) {
  if (
    activeSel?.text === next?.text &&
    activeSel?.mode === next?.mode &&
    activeSel?.sourceEl === next?.sourceEl &&
    activeSel?.rect.top === next?.rect.top &&
    activeSel?.rect.bottom === next?.rect.bottom &&
    activeSel?.rect.left === next?.rect.left &&
    activeSel?.rect.right === next?.rect.right
  ) {
    return
  }
  activeSel = next
  emitSel()
}

export function useCiteSelection(): ActiveSelection | undefined {
  const sel = useSyncExternalStore(subscribeSel, () => activeSel, () => undefined)
  const ready = useSyncExternalStore(subscribeUI, () => !!ui, () => false)
  return ready && sel?.sourceEl.isConnected ? sel : undefined
}

/** Captures the current valid selection on pointerdown/touchstart before iOS Safari clears it. */
export function pinCiteSelection() {
  const fresh = readValidSelection(currentMode())
  if (fresh) {
    lastValidSel = fresh
    pinnedSel = fresh
  } else if (externalSel && externalSel.sourceEl.isConnected) {
    lastValidSel = externalSel
    pinnedSel = externalSel
  } else if (lastValidSel && lastValidSel.sourceEl.isConnected) {
    pinnedSel = lastValidSel
  }
  clearGrace()
}

/** Cites the currently active or pinned selection and clears the browser selection so system menus close. */
export function citeCurrentSelection(opts?: {
  targetChat?: string
  openComment?: boolean
  mode?: "mouse" | "touch"
}): AddCiteResult {
  const mode = opts?.mode ?? currentMode()
  const chosen = readValidSelection(mode) ?? (externalSel?.sourceEl.isConnected ? externalSel : undefined) ?? pinnedSel ?? lastValidSel
  return commitSelection(chosen, opts?.targetChat, opts?.openComment)
}

function commitSelection(chosen: ActiveSelection | undefined, targetChat?: string, comment?: boolean): AddCiteResult {
  if (!chosen?.sourceEl.isConnected) return { status: "invalid" }
  const chat = targetChat ?? chosen.chat
  if ((activeChatScope && (activeChatScope.archived || activeChatScope.chat !== chat)) || !citeAllowedInChat(chat, chosen.source)) {
    clearSelectionState({ notifyExternal: true })
    return { status: "invalid" }
  }
  const openComment = comment ?? (chosen.mode !== "touch")
  const res = addCite(chat, { ...chosen.source, text: chosen.text }, { openComment })
  try { window.getSelection()?.removeAllRanges() } catch {}
  diffSelection?.clearShadowSelections()
  clearSelectionState({ notifyExternal: true })
  return res
}

/** Cites an entire item (used by keyboard shortcut Q when nothing is selected). */
export function citeWholeItem(
  chat: string,
  source: CiteSource,
  text: string,
  opts?: { openComment?: boolean },
): AddCiteResult {
  if (!chat || !citeAllowedInChat(chat, source)) return { status: "invalid" }
  return addCite(chat, { ...source, text }, { openComment: opts?.openComment ?? true })
}

export function dismissCiteSelection() {
  clearSelectionState({ notifyExternal: true })
  try { window.getSelection()?.removeAllRanges() } catch {}
  diffSelection?.clearShadowSelections()
}

export const CiteIcon = ({ size = 14 }: { size?: number }) => <Icon name="quote" size={size} />

/**
 * Mounted once in `app.tsx`. Installs the single `selectionchange` listener for the whole page,
 * visualViewport keyboard tracking, desktop floating `Cite` button, standalone touch Cite bar
 * (when no chat writing box is shown), keyboard shortcuts (Tab / Enter / Escape / Q), and polite SR announcements.
 */
export function CiteLayer() {
  const sel = useSyncExternalStore(subscribeSel, () => activeSel, () => undefined)
  const away = useAwayBar()
  const view = useCiteUI(!!sel || !!away)
  const floatRef = useRef<HTMLButtonElement>(null)
  const pendingTab = useRef<ActiveSelection | undefined>(undefined)
  useLayoutEffect(() => {
    const pending = pendingTab.current
    if (!pending || !view) return
    pendingTab.current = undefined
    if (sel && sel.sourceEl === pending.sourceEl && sel.text === pending.text && sel.sourceEl.isConnected) {
      floatRef.current?.focus()
    }
  }, [sel, view])
  const ann = useSyncExternalStore(subscribeAnnounce, () => liveAnnouncement, () => liveAnnouncement)

  // Track visualViewport for open phone keyboards (especially iOS Safari).
  useEffect(() => {
    if (typeof window === "undefined") return
    const syncViewport = () => {
      const vv = window.visualViewport
      if (!vv) {
        document.documentElement.style.setProperty("--vv-bottom", "0px")
        document.documentElement.style.setProperty("--vv-height", `${window.innerHeight}px`)
        return
      }
      const bottom = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))
      document.documentElement.style.setProperty("--vv-bottom", `${bottom}px`)
      document.documentElement.style.setProperty("--vv-height", `${Math.round(vv.height)}px`)
    }
    syncViewport()
    const vv = window.visualViewport
    vv?.addEventListener("resize", syncViewport)
    vv?.addEventListener("scroll", syncViewport)
    window.addEventListener("resize", syncViewport)
    return () => {
      vv?.removeEventListener("resize", syncViewport)
      vv?.removeEventListener("scroll", syncViewport)
      window.removeEventListener("resize", syncViewport)
    }
  }, [])

  // Single page-wide selectionchange + pointer/touch/route/keyboard listeners.
  useLayoutEffect(() => {
    let lastDownTarget: EventTarget | null = null

    const refresh = (allowGrace: boolean) => {
      if (mouseDragging) return
      const mode = currentMode()
      const next = readValidSelection(mode)
      if (next) {
        clearGrace()
        if (externalSel) {
          const prev = externalSel
          externalSel = undefined
          prev.onClear?.()
        }
        lastValidSel = next
        setActiveSelection(next)
        return
      }
      if (externalSel && externalSel.sourceEl.isConnected) {
        lastValidSel = externalSel
        setActiveSelection(externalSel)
        return
      }
      // Selection collapsed or left citable source.
      if (!activeSel) return
      const curSel = window.getSelection?.()
      const hasInvalidRange = !!curSel && curSel.rangeCount > 0 && !curSel.isCollapsed
      const downEl = lastDownTarget instanceof Element ? lastDownTarget : null
      const hitCiteUi = !!downEl?.closest(".cite-float, .hold-bar, .cite-touch-bar")
      // If there is an active non-collapsed selection that is invalid (e.g. across two messages or outside sources),
      // hide immediately — grace is only for dropped/collapsed selections (iPhone click trap & touch handle drags).
      if (hasInvalidRange && !hitCiteUi) {
        clearSelectionState()
        return
      }
      const hitSameSource = activeSel.mode === "touch" && !!downEl && activeSel.sourceEl.contains(downEl)
      const keepAlive = allowGrace && (hitCiteUi || hitSameSource || activeSel.mode === "touch")
      if (keepAlive) {
        // Keep button alive briefly so iPhone clicks arrive and handle drags never blink;
        // clear faster if user tapped completely outside both Cite UI and the source text.
        const ms = hitCiteUi ? 600 : hitSameSource ? 420 : 80
        clearGrace()
        graceTimer = setTimeout(() => {
          graceTimer = undefined
          const again = readValidSelection(currentMode())
          if (again) {
            lastValidSel = again
            setActiveSelection(again)
          } else if (externalSel && externalSel.sourceEl.isConnected) {
            lastValidSel = externalSel
            setActiveSelection(externalSel)
          } else {
            activeSel = undefined
            lastValidSel = undefined
            pinnedSel = undefined
            emitSel()
          }
        }, ms)
      } else {
        clearSelectionState()
      }
    }

    const onSelectionChange = () => {
      refresh(true)
      if (!activeSel) pendingTab.current = undefined
    }

    const onPointerDown = (e: PointerEvent) => {
      cancelFocus()
      lastDownTarget = e.target
      const targetEl = e.target instanceof Element ? e.target : null
      if (e.pointerType === "touch") {
        lastTouchAt = Date.now()
      }
      const hitDiffGutter = diffSelection?.diffPointerDown(e)

      if (targetEl?.closest(".cite-float, .hold-btn-cite, .cite-touch-btn")) {
        pinCiteSelection()
        return
      }
      if (hitDiffGutter) {
        // Line-number click/tap/drag is owned by the diff component's onLineSelectionEnd.
        return
      }
      if (externalSel) {
        clearLineCiteSelection({ notify: true })
      }
      if (e.pointerType === "mouse" && e.button === 0) {
        mouseDragging = true
        clearGrace()
        if (activeSel) {
          activeSel = undefined
          emitSel()
        }
      }
    }

    const onTouchStart = (e: TouchEvent) => {
      lastTouchAt = Date.now()
      lastDownTarget = e.target
      const targetEl = e.target instanceof Element ? e.target : null
      if (targetEl?.closest(".hold-btn-cite, .cite-touch-btn")) {
        pinCiteSelection()
      }
    }

    const finishMouseDrag = () => {
      if (!mouseDragging) return
      mouseDragging = false
      // Let the browser finalize selection after mouseup before measuring.
      requestAnimationFrame(() => refresh(false))
    }

    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerType === "mouse" || mouseDragging) finishMouseDrag()
    }

    const onScrollOrResize = () => {
      if (!activeSel || mouseDragging) return
      if (externalSel && externalSel.sourceEl.isConnected) {
        const measured = externalSel.measureRects?.()
        if (measured) {
          externalSel = { ...externalSel, ...measured }
          lastValidSel = externalSel
          setActiveSelection(externalSel)
        }
        return
      }
      const fresh = readValidSelection(activeSel.mode)
      if (fresh) {
        lastValidSel = fresh
        setActiveSelection(fresh)
      }
    }

    const onHashChange = () => {
      cancelFocus()
      // Never carry a selection from one chat into another.
      clearSelectionState({ notifyExternal: true })
      // Chromium also clears the caret in a focused answer when a notification changes the URL.
      if (!activeAnswer()?.root.contains(document.activeElement)) {
        try { window.getSelection()?.removeAllRanges() } catch {}
      }
      diffSelection?.clearShadowSelections()
      // Clear the away bar if navigation enters a different workspace.
      if (awayBarState) {
        const raw = where()
        const [at, id] = raw.split("/")
        const routeChat = at === "w" && id ? id : undefined
        if (!routeChat || routeChat !== awayBarState.chat) {
          setAwayBar(undefined)
        }
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
      const key = e.key
      if (!["Tab", "Enter", "Escape", "q", "Q"].includes(key)) return
      const target = e.target instanceof Element ? e.target : null
      if (target?.closest(EDITABLE_SELECTOR)) return
      // Let the focused quest update collapse or dismiss before Cite clears a passage.
      if (key === "Escape" && target?.closest("[data-god-caption]")) return
      const mode = currentMode()
      const fresh = readValidSelection(mode) ?? externalSel
      const onFloat = document.activeElement === floatRef.current
      const selected = fresh ?? (onFloat || key === "Escape" ? activeSel : undefined)
      if (!selected?.sourceEl.isConnected || activeChatScope?.archived) return
      if (key === "Enter" && !onFloat && (target?.closest("a, button, summary") ||
        e.composedPath().some(n => n instanceof Element && n.hasAttribute("data-column-number")))) return
      if (key === "Tab" && (selected.mode !== "mouse" || onFloat)) return

      e.preventDefault()
      e.stopPropagation()
      if (key === "Escape") return dismissCiteSelection()
      if (key === "Tab") {
        clearGrace()
        pinnedSel = lastValidSel = selected
        setActiveSelection(selected)
        if (floatRef.current) floatRef.current.focus()
        else pendingTab.current = activeSel
      } else {
        // Commit now. Loading only renders the new draft and must never replay the key.
        commitSelection(selected, selected.chat, mode !== "touch")
      }
    }

    const cancelFocus = () => {
      pendingTab.current = undefined
      if (ui) return
      if (activeChatScope) setEditingCiteKey(activeChatScope.chat, undefined)
      if (awayBarState?.focusComment) setAwayBar({ ...awayBarState, focusComment: false })
    }
    const onBlur = () => {
      cancelFocus()
      if (ui) return finishMouseDrag()
      mouseDragging = false
      clearSelectionState({ notifyExternal: true })
    }

    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(hover: hover) and (pointer: fine)") : undefined
    const onMqChange = () => refresh(false)

    document.addEventListener("selectionchange", onSelectionChange)
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("pointerup", onPointerUp, true)
    window.addEventListener("mouseup", finishMouseDrag, true)
    window.addEventListener("blur", onBlur)
    document.addEventListener("focusin", cancelFocus)
    document.addEventListener("touchstart", onTouchStart, { capture: true, passive: true })
    window.addEventListener("scroll", onScrollOrResize, true)
    window.addEventListener("resize", onScrollOrResize)
    window.addEventListener("hashchange", onHashChange)
    window.addEventListener("keydown", onKeyDown, true)
    mq?.addEventListener?.("change", onMqChange)

    return () => {
      clearGrace()
      document.removeEventListener("selectionchange", onSelectionChange)
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("pointerup", onPointerUp, true)
      window.removeEventListener("mouseup", finishMouseDrag, true)
      window.removeEventListener("blur", onBlur)
      document.removeEventListener("focusin", cancelFocus)
      document.removeEventListener("touchstart", onTouchStart, true)
      window.removeEventListener("scroll", onScrollOrResize, true)
      window.removeEventListener("resize", onScrollOrResize)
      window.removeEventListener("hashchange", onHashChange)
      window.removeEventListener("keydown", onKeyDown, true)
      mq?.removeEventListener?.("change", onMqChange)
    }
  }, [])

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {ann.text}
      </div>

      {view && (sel || away) && <view.CiteControls floatRef={floatRef} />}
    </>
  )
}

// ==========================================================================
// 6. JUMP & HIGHLIGHT (`openCite`, CSS Custom Highlight API + data-flash fallback)
// ==========================================================================

export type CiteTarget = {
  message?: string
  quest?: string
  project?: string
  part?: string
  task?: string
  agent?: string
  turn?: number
  sourceAt?: number
  change?: Partial<CiteChange>
  where?: string
  note?: string
  text: string
}

export type CiteOpenResult = "reached" | "gone" | "offline"

export type CiteOpenRequest = {
  seq: number
  cite: CiteTarget
  viaKeyboard?: boolean
  resolve: (res: CiteOpenResult) => void
}

type CiteHandler = (req: CiteOpenRequest) => boolean
export const citeHandlers = new Set<CiteHandler>()
export const pendingJump: { current?: CiteOpenRequest } = {}

/** Pages that display citable content register a local handler so `openCite` jumps locally (preserving Back history). */
export function registerCiteHandler(handler: CiteHandler): () => void {
  citeHandlers.add(handler)
  if (pendingJump.current) {
    const pending = pendingJump.current
    if (handler(pending)) pendingJump.current = undefined
  }
  return () => { citeHandlers.delete(handler) }
}

/** Cards use the loaded implementation directly. Keep the public jump API for other callers. */
export async function openCite(...args: Parameters<CiteUI["openCite"]>): Promise<CiteOpenResult> {
  return (ui ?? await loadUI()).openCite(...args)
}

const alnum = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")

/** True when `passage` (possibly cut with `[...]`) still exists in `sourceText` (Markdown or plain). */
export function passageStillInText(passage: string, sourceText: string | undefined): boolean {
  if (!passage.trim() || !sourceText?.trim()) return false
  if (standsInMarkdown(passage, sourceText)) return true
  const hay = sourceText.replace(/\s+/g, "")
  const needle = passage.replace(/\s+/g, "")
  if (needle && hay.includes(needle)) return true
  const parts = passage.split(/(?:\r?\n\[\.\.\.\]\r?\n| \[\.\.\.\] )/)
  if (parts.length === 2) {
    const h = parts[0]!.replace(/\s+/g, "")
    const t = parts[1]!.replace(/\s+/g, "")
    const idx = h ? hay.indexOf(h) : -1
    if (idx >= 0 && t && hay.indexOf(t, idx + h.length) >= 0) return true
  }
  return false
}

/** Finds DOM Range(s) matching `passage` inside `container`, ignoring whitespace differences and supporting `[...]` cuts. */
export function findPassageRanges(container: HTMLElement, passage: string): Range[] {
  const trimmed = passage.trim()
  if (!trimmed) return []

  const buildMap = (mode: "nonws" | "alnum") => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    let text = ""
    const pos: [Text, number][] = []
    let node: Node | null
    while ((node = walker.nextNode())) {
      const t = node as Text
      if (t.parentElement?.closest(".sr-only, button")) continue
      const data = t.data
      for (let i = 0; i < data.length; i++) {
        const ch = data[i]!
        if (mode === "nonws") {
          if (/\S/.test(ch)) {
            text += ch
            pos.push([t, i])
          }
        } else {
          if (/[\p{L}\p{N}]/u.test(ch)) {
            text += ch.toLowerCase()
            pos.push([t, i])
          }
        }
      }
    }
    return { text, pos }
  }

  const makeRange = (pos: [Text, number][], start: number, len: number): Range | undefined => {
    if (start < 0 || len <= 0 || start + len > pos.length) return undefined
    const a = pos[start]!
    const b = pos[start + len - 1]!
    const r = document.createRange()
    r.setStart(a[0], a[1])
    r.setEnd(b[0], b[1] + 1)
    return r
  }

  const matchIn = (hay: string, pos: [Text, number][], norm: (s: string) => string): Range[] => {
    const full = norm(trimmed)
    if (full) {
      const idx = hay.indexOf(full)
      if (idx >= 0) {
        const r = makeRange(pos, idx, full.length)
        return r ? [r] : []
      }
    }
    const parts = trimmed.split(/(?:\r?\n\[\.\.\.\]\r?\n| \[\.\.\.\] )/)
    if (parts.length === 2) {
      const h = norm(parts[0]!)
      const t = norm(parts[1]!)
      if (h && t) {
        const hIdx = hay.indexOf(h)
        if (hIdx >= 0) {
          const tIdx = hay.indexOf(t, hIdx + h.length)
          if (tIdx >= 0) {
            const r1 = makeRange(pos, hIdx, h.length)
            const r2 = makeRange(pos, tIdx, t.length)
            return [r1, r2].filter((x): x is Range => !!x)
          }
        }
      }
    }
    return []
  }

  // 1. Exact non-whitespace match
  const nonws = buildMap("nonws")
  const exactHits = matchIn(nonws.text, nonws.pos, s => s.replace(/\s+/g, ""))
  if (exactHits.length) return exactHits

  // 2. Case-insensitive alphanumeric fallback (handles Markdown punctuation/quotes)
  const alpha = buildMap("alnum")
  return matchIn(alpha.text, alpha.pos, alnum)
}

let highlightClearTimer: ReturnType<typeof setTimeout> | undefined
let highlightRaf1: number | undefined
let highlightRaf2: number | undefined
let activeLitEl: HTMLElement | undefined

export function clearActiveHighlight() {
  clearTimeout(highlightClearTimer)
  highlightClearTimer = undefined
  if (highlightRaf1 !== undefined) cancelAnimationFrame(highlightRaf1)
  if (highlightRaf2 !== undefined) cancelAnimationFrame(highlightRaf2)
  highlightRaf1 = undefined
  highlightRaf2 = undefined
  try { (CSS as unknown as { highlights?: Map<string, unknown> }).highlights?.delete("ichor-cite") } catch {}
  if (activeLitEl) {
    delete activeLitEl.dataset.citeLit
    activeLitEl = undefined
  }
}

/**
 * Opens any closed `<details>` inside `container`, finds the exact passage words, scrolls them into view,
 * and lights them up with the CSS Custom Highlight API (or calls `onFallbackFlash` when that API is missing).
 * Returns true if the passage was found and highlighted, false if the words are gone.
 */
export function highlightPassageInElement(
  container: HTMLElement,
  passage: string,
  onFallbackFlash?: () => void,
): boolean {
  for (let p = container.parentElement; p; p = p.parentElement) {
    // A visible summary can be searched without opening (and loading) its body.
    if (p instanceof HTMLDetailsElement && !p.open && !(container.tagName === "SUMMARY" && container.parentElement === p)) p.open = true
  }
  for (const d of container.querySelectorAll("details")) d.open = true
  const ranges = findPassageRanges(container, passage)
  if (!ranges.length) return false

  const anchorEl = ranges[0]!.startContainer.parentElement ?? container
  anchorEl.scrollIntoView({ block: "center", behavior: reducedMotion() ? "instant" : "auto" })

  const cssHighlights = typeof CSS !== "undefined" ? (CSS as unknown as { highlights?: Map<string, unknown> }).highlights : undefined
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: AbstractRange[]) => unknown }).Highlight

  if (cssHighlights && typeof HighlightCtor === "function") {
    const alreadyLit = cssHighlights.has("ichor-cite")
    clearActiveHighlight()
    const apply = () => {
      highlightRaf1 = undefined
      highlightRaf2 = undefined
      try {
        cssHighlights.set("ichor-cite", new HighlightCtor(...ranges))
        container.dataset.citeLit = "true"
        activeLitEl = container
        highlightClearTimer = setTimeout(clearActiveHighlight, 2600)
      } catch {
        onFallbackFlash?.()
      }
    }
    if (alreadyLit) {
      // Clear for a full frame before re-applying so tapping twice visibly re-triggers.
      highlightRaf1 = requestAnimationFrame(() => {
        highlightRaf2 = requestAnimationFrame(apply)
      })
    } else {
      highlightRaf1 = requestAnimationFrame(apply)
    }
    return true
  }

  onFallbackFlash?.()
  return true
}

export const GONE_OR_CHANGED_LINE = "This place is gone or has changed. This is what was cited."
