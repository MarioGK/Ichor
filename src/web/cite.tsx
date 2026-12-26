/** Cited passages: sources (`data-cite`), page-wide selection listener, chips with comments, sent cite cards, and `openCite`.
 *  Kept free of chat internals so other pages (quest pages, findings, tasks, changes) reuse the same parts directly. */
import { where } from "./where.ts"
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { flushSync } from "react-dom"
import { cut, formatChangeWhere, MAX_CITE_CHARS, MAX_CITE_NOTE, MAX_CITES, standsInMarkdown } from "../cite.ts"
import { snippet } from "../reply.ts"
import { hide } from "../secret.ts"
import type { Cite, CiteChange, Quest, Task } from "../types.ts"
import { makeId, parseDraftCite, parseDraftCites, type DraftCite, type DraftCiteChange } from "./outbox.ts"
import { agentHref, changesHref, godTurnHref } from "./places.ts"
import { citeLabel, messageSourceAt, validCiteTime, type CiteMessages } from "./cite-label.ts"
import { go, Icon } from "./ui.tsx"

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

/** Builds the `data-cite` attribute object for a citable element. */
export function citeAttr(source: CiteSource | undefined): { "data-cite"?: string } {
  if (!source) return {}
  if (!source.message && !source.quest && source.turn === undefined) return {}
  const clean: CiteSource = {
    ...(source.message ? { message: source.message } : {}),
    ...(source.message && validCiteTime(source.sourceAt) ? { sourceAt: source.sourceAt } : {}),
    ...(source.quest ? { quest: source.quest } : {}),
    ...(source.project ? { project: source.project } : {}),
    ...(source.part ? { part: source.part } : {}),
    ...(source.task ? { task: source.task } : {}),
    ...(source.agent ? { agent: source.agent } : {}),
    ...(source.turn !== undefined ? { turn: source.turn } : {}),
    ...(source.change ? { change: source.change } : {}),
    ...(source.where ? { where: source.where } : {}),
    ...(source.from ? { from: source.from } : {}),
  }
  return { "data-cite": JSON.stringify(clean) }
}

/** Reads and validates a `CiteSource` from an element's `data-cite` attribute. */
export function readCiteSource(el: Element | null): CiteSource | undefined {
  const raw = el?.getAttribute("data-cite")
  if (!raw) return undefined
  try {
    const o = JSON.parse(raw)
    if (!o || typeof o !== "object" || Array.isArray(o)) return undefined
    const r = o as Record<string, unknown>
    const message = typeof r.message === "string" && r.message ? r.message : undefined
    const quest = typeof r.quest === "string" && r.quest ? r.quest : undefined
    const project = typeof r.project === "string" && r.project ? r.project : undefined
    const part = typeof r.part === "string" && r.part ? r.part : undefined
    const task = typeof r.task === "string" && r.task ? r.task : undefined
    const agent = typeof r.agent === "string" && r.agent ? r.agent : undefined
    const turn = typeof r.turn === "number" && Number.isInteger(r.turn) && r.turn >= 0 ? r.turn : undefined
    const where = typeof r.where === "string" ? r.where : undefined
    const from = r.from === "you" || r.from === "god" || r.from === "quest" ? r.from : undefined
    let change: DraftCiteChange | undefined
    if (r.change && typeof r.change === "object" && !Array.isArray(r.change)) {
      const c = r.change as Record<string, unknown>
      if (
        typeof c.view === "string" && c.view &&
        typeof c.path === "string" && c.path &&
        typeof c.line === "number" && Number.isInteger(c.line) && c.line >= 1 &&
        (c.side === "new" || c.side === "old")
      ) {
        const to = typeof c.to === "number" && Number.isInteger(c.to) && c.to >= c.line ? c.to : undefined
        change = { view: c.view, path: c.path, line: c.line, ...(to !== undefined ? { to } : {}), side: c.side }
      }
    }
    if (!message && !quest && turn === undefined) return undefined
    return {
      ...(message ? { message } : {}),
      ...(message && validCiteTime(r.sourceAt) ? { sourceAt: r.sourceAt } : {}),
      ...(quest ? { quest } : {}),
      ...(project ? { project } : {}),
      ...(part ? { part } : {}),
      ...(task ? { task } : {}),
      ...(agent ? { agent } : {}),
      ...(turn !== undefined ? { turn } : {}),
      ...(change ? { change } : {}),
      ...(where ? { where } : {}),
      ...(from ? { from } : {}),
    }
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

function useAwayBar(): AwayBarState | undefined {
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
  let list = citeBoxes.get(chat)
  if (!list) {
    try {
      list = parseDraftCites(JSON.parse(localStorage.getItem(`cites ${chat}`) ?? "[]"), makeId)
    } catch {
      list = []
    }
    citeBoxes.set(chat, list)
  }
  return list
}

function writeCiteBox(chat: string, list: DraftCite[]) {
  citeBoxes.set(chat, list)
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
      localStorage.setItem(`cites ${chat}`, JSON.stringify(safe))
    } else {
      localStorage.removeItem(`cites ${chat}`)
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
let activeChatScope: ChatScope | undefined
const scopeListeners = new Set<() => void>()
const subscribeScope = (f: () => void) => (scopeListeners.add(f), () => void scopeListeners.delete(f))
const emitScope = () => { for (const f of scopeListeners) f() }

/** Registers the currently shown chat with CiteLayer so touch selection uses HoldBar (one bar, not two) and archived chats hide Cite. */
export function useRegisterChatScope(chat: string, archived: boolean) {
  useEffect(() => {
    const scope: ChatScope = { chat, archived, ownsTouchBar: !archived }
    activeChatScope = scope
    if (awayBarState) {
      awayBarState = undefined
      emitCiteStore()
    }
    emitScope()
    return () => {
      if (activeChatScope === scope) {
        activeChatScope = undefined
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

function isFinePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches
}

function toRectBox(r: DOMRect): RectBox {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
}

function isInField(node: Node | null): boolean {
  if (!node) return false
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
  return !!el?.closest(EDITABLE_SELECTOR)
}

type DiffCiteMeta = {
  quest: string
  project: string
  questN?: number
  view: string
  path: string
}

let lastDiffAnchor: { host: HTMLElement; side: "deletions" | "additions" } | undefined

function findOpenShadowRoot(host: HTMLElement): ShadowRoot | null {
  if (host.shadowRoot) return host.shadowRoot
  const nodes = host.querySelectorAll("*")
  for (let i = 0; i < nodes.length; i++) {
    const sr = nodes[i]!.shadowRoot
    if (sr) return sr
  }
  return null
}

function readDiffCiteMeta(host: HTMLElement): DiffCiteMeta | undefined {
  const raw = host.getAttribute("data-cite-diff")
  if (!raw) return undefined
  try {
    const o = JSON.parse(raw) as Record<string, unknown>
    if (
      typeof o.quest === "string" && o.quest &&
      typeof o.project === "string" && o.project &&
      typeof o.view === "string" && o.view &&
      typeof o.path === "string" && o.path
    ) {
      return {
        quest: o.quest,
        project: o.project,
        ...(typeof o.questN === "number" && Number.isInteger(o.questN) ? { questN: o.questN } : {}),
        view: o.view,
        path: o.path,
      }
    }
  } catch {}
  return undefined
}

function clampedRowRange(row: HTMLElement, liveRange: Range): Range | undefined {
  try {
    const r = document.createRange()
    r.selectNodeContents(row)
    const cmpStart = r.comparePoint(liveRange.startContainer, liveRange.startOffset)
    const cmpEnd = r.comparePoint(liveRange.endContainer, liveRange.endOffset)
    if (cmpStart > 0 || cmpEnd < 0) return undefined
    if (cmpStart === 0) r.setStart(liveRange.startContainer, liveRange.startOffset)
    if (cmpEnd === 0) r.setEnd(liveRange.endContainer, liveRange.endOffset)
    return r.collapsed ? undefined : r
  } catch {
    return undefined
  }
}

function unionRectBoxes(boxes: readonly RectBox[]): RectBox | undefined {
  if (!boxes.length) return undefined
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const b of boxes) {
    if (b.width <= 0 && b.height <= 0) continue
    if (b.left < left) left = b.left
    if (b.top < top) top = b.top
    if (b.right > right) right = b.right
    if (b.bottom > bottom) bottom = b.bottom
  }
  if (!Number.isFinite(left)) return undefined
  return { left, top, right, bottom, width: right - left, height: bottom - top }
}

function clearShadowSelections() {
  if (typeof document === "undefined") return
  const hosts = document.querySelectorAll<HTMLElement>("[data-cite-diff]")
  for (let i = 0; i < hosts.length; i++) {
    const sr = findOpenShadowRoot(hosts[i]!)
    if (!sr) continue
    const srGetSel = (sr as unknown as { getSelection?: () => Selection | null }).getSelection
    if (typeof srGetSel === "function") {
      try { srGetSel.call(sr)?.removeAllRanges() } catch {}
    }
  }
}

/**
 * Reads a text selection inside a shadow-rooted diff (`[data-cite-diff]`) via
 * `Selection.getComposedRanges({ shadowRoots })` with `shadowRoot.getSelection()` fallback.
 * Single-line selections keep the selected words; multi-line selections return whole patch lines
 * with `+`/`-`/` ` prefixes and without line numbers. In split mode, only the starting side counts.
 */
function readShadowDiffSelection(mode: "mouse" | "touch"): ActiveSelection | undefined {
  const hostEls = document.querySelectorAll<HTMLElement>("[data-cite-diff]")
  if (!hostEls.length) return undefined

  const hosts: { host: HTMLElement; shadowRoot: ShadowRoot; meta: DiffCiteMeta }[] = []
  for (let i = 0; i < hostEls.length; i++) {
    const host = hostEls[i]!
    const meta = readDiffCiteMeta(host)
    if (!meta) continue
    const shadowRoot = findOpenShadowRoot(host)
    if (!shadowRoot) continue
    hosts.push({ host, shadowRoot, meta })
  }
  if (!hosts.length) return undefined

  const shadowRoots = hosts.map(h => h.shadowRoot)
  let startContainer: Node | null = null
  let startOffset = 0
  let endContainer: Node | null = null
  let endOffset = 0
  let anchorNode: Node | null = null

  const sel = window.getSelection?.() as (Selection & {
    getComposedRanges?: (opts: { shadowRoots: ShadowRoot[] }) => StaticRange[]
  }) | null

  // 1. Standard getComposedRanges({ shadowRoots }) (Chromium & Safari; also supports Safari's rest-arg signature).
  if (sel && typeof sel.getComposedRanges === "function") {
    let ranges: StaticRange[] = []
    try {
      ranges = sel.getComposedRanges({ shadowRoots })
    } catch {
      try {
        ranges = (sel.getComposedRanges as unknown as (...srs: ShadowRoot[]) => StaticRange[])(...shadowRoots)
      } catch {}
    }
    const r = ranges?.[0]
    if (r && !r.collapsed) {
      startContainer = r.startContainer
      startOffset = r.startOffset
      endContainer = r.endContainer
      endOffset = r.endOffset
      anchorNode = sel.anchorNode
    }
  }

  // 2. Fallback: shadowRoot.getSelection() when getComposedRanges is missing or returned nothing.
  if (!startContainer) {
    for (const h of hosts) {
      const srGetSel = (h.shadowRoot as unknown as { getSelection?: () => Selection | null }).getSelection
      if (typeof srGetSel !== "function") continue
      try {
        const srSel = srGetSel.call(h.shadowRoot)
        if (srSel && srSel.rangeCount > 0 && !srSel.isCollapsed) {
          const r = srSel.getRangeAt(0)
          if (!r.collapsed) {
            startContainer = r.startContainer
            startOffset = r.startOffset
            endContainer = r.endContainer
            endOffset = r.endOffset
            anchorNode = srSel.anchorNode
            break
          }
        }
      } catch {}
    }
  }

  if (!startContainer || !endContainer) return undefined
  const startRoot = startContainer.getRootNode()
  const endRoot = endContainer.getRootNode()
  if (startRoot !== endRoot) return undefined
  const matched = hosts.find(h => h.shadowRoot === startRoot)
  if (!matched) return undefined

  let liveRange: Range
  try {
    liveRange = document.createRange()
    liveRange.setStart(startContainer, startOffset)
    liveRange.setEnd(endContainer, endOffset)
  } catch {
    return undefined
  }
  if (liveRange.collapsed) return undefined

  const { host, shadowRoot, meta } = matched
  const pre = shadowRoot.querySelector("pre")
  const isSplit = pre?.getAttribute("data-diff-type") === "split"

  const allLineEls = shadowRoot.querySelectorAll<HTMLElement>("[data-line]")
  let activeRows: { row: HTMLElement; range: Range }[] = []
  for (let i = 0; i < allLineEls.length; i++) {
    const row = allLineEls[i]!
    if (!liveRange.intersectsNode(row)) continue
    const rr = clampedRowRange(row, liveRange)
    if (!rr) continue
    if (rr.toString().length === 0) continue
    activeRows.push({ row, range: rr })
  }
  if (!activeRows.length) return undefined

  let chosenSplitCol: "deletions" | "additions" = "additions"
  if (isSplit) {
    const anchorEl = anchorNode
      ? (anchorNode.nodeType === Node.ELEMENT_NODE ? (anchorNode as Element) : anchorNode.parentElement)
      : null
    const anchorCol = anchorEl?.closest("[data-deletions], [data-additions]")
    if (lastDiffAnchor && lastDiffAnchor.host === host) {
      chosenSplitCol = lastDiffAnchor.side
    } else if (anchorCol) {
      chosenSplitCol = anchorCol.hasAttribute("data-deletions") ? "deletions" : "additions"
    } else {
      chosenSplitCol = activeRows[0]!.row.closest("[data-deletions]") ? "deletions" : "additions"
    }
    const colSelector = chosenSplitCol === "deletions" ? "[data-deletions]" : "[data-additions]"
    activeRows = activeRows.filter(({ row }) => !!row.closest(colSelector))
    if (!activeRows.length) return undefined
  }

  let text: string
  let line: number
  let to: number | undefined
  let side: "old" | "new"

  if (activeRows.length === 1) {
    const { row, range: rr } = activeRows[0]!
    text = rr.toString().replace(/\r\n?/g, "\n").trim()
    if (!text) return undefined
    const n = Number(row.getAttribute("data-line"))
    if (!Number.isInteger(n) || n < 1) return undefined
    line = n
    side = isSplit
      ? (chosenSplitCol === "deletions" ? "old" : "new")
      : (row.getAttribute("data-line-type") === "change-deletion" ? "old" : "new")
  } else {
    const prefixOf = (el: HTMLElement) => {
      const lt = el.getAttribute("data-line-type")
      if (lt === "change-addition") return "+"
      if (lt === "change-deletion") return "-"
      return " "
    }
    const patchLines = activeRows.map(({ row }) => {
      const raw = (row.textContent ?? "").replace(/\r?\n$/, "")
      return `${prefixOf(row)}${raw}`
    })
    text = patchLines.join("\n").replace(/\n+$/, "")
    if (!text.trim()) return undefined

    const allDel = activeRows.every(({ row }) => row.getAttribute("data-line-type") === "change-deletion")
    side = isSplit
      ? (chosenSplitCol === "deletions" ? "old" : "new")
      : (allDel ? "old" : "new")
    const numRows = side === "old"
      ? activeRows
      : activeRows.filter(({ row }) => row.getAttribute("data-line-type") !== "change-deletion")
    const nums = (numRows.length ? numRows : activeRows)
      .map(({ row }) => Number(row.getAttribute("data-line")))
      .filter(n => Number.isInteger(n) && n >= 1)
    if (!nums.length) return undefined
    line = Math.min(...nums)
    const last = Math.max(...nums)
    if (last > line) to = last
  }

  const change: DraftCiteChange = {
    view: meta.view,
    path: meta.path,
    line,
    ...(to !== undefined ? { to } : {}),
    side,
  }
  const where = formatChangeWhere(change, meta.questN !== undefined ? { n: meta.questN } : undefined)
  const source: CiteSource = {
    quest: meta.quest,
    project: meta.project,
    from: "quest",
    change,
    where,
  }
  const chat = citeChatOf(source)
  if (!chat) return undefined
  if (activeChatScope) {
    if (activeChatScope.archived && activeChatScope.chat === chat) return undefined
    if (!citeAllowedInChat(activeChatScope.chat, source)) return undefined
  } else if (!citeAllowedInChat(chat, source)) {
    return undefined
  }

  const clientRects: RectBox[] = []
  for (const { range: rr } of activeRows) {
    const rects = [...rr.getClientRects()].map(toRectBox).filter(r => r.width > 0 && r.height > 0)
    if (rects.length) clientRects.push(...rects)
    else {
      const br = toRectBox(rr.getBoundingClientRect())
      if (br.width > 0 && br.height > 0) clientRects.push(br)
    }
  }
  const rect = unionRectBoxes(clientRects)
  if (!rect) return undefined
  const endRect = clientRects.at(-1) ?? rect

  return {
    source,
    chat: activeChatScope ? activeChatScope.chat : chat,
    text,
    rect,
    endRect,
    clientRects,
    sourceEl: host,
    mode,
    at: Date.now(),
  }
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
    return readShadowDiffSelection(mode)
  }
  const range = sel.getRangeAt(0)
  if (range.collapsed) {
    return readShadowDiffSelection(mode)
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

  if (!textHits.length) return readShadowDiffSelection(mode)

  const firstHit = textHits[0]!
  const lastHit = textHits[textHits.length - 1]!

  // Nearest `[data-cite]` that holds both ends (and every non-whitespace text node in between).
  let candidate = firstHit.node.parentElement?.closest<HTMLElement>("[data-cite]") ?? null
  while (candidate && !candidate.contains(lastHit.node)) {
    candidate = candidate.parentElement?.closest<HTMLElement>("[data-cite]") ?? null
  }
  if (!candidate) return readShadowDiffSelection(mode)
  for (const hit of textHits) {
    if (!candidate.contains(hit.node)) return readShadowDiffSelection(mode)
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
  clearShadowSelections()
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
  return useSyncExternalStore(subscribeSel, () => activeSel, () => undefined)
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
  if (!chosen || !chosen.sourceEl.isConnected) return { status: "invalid" }
  const chat = opts?.targetChat ?? chosen.chat
  if (!citeAllowedInChat(chat, chosen.source)) {
    clearSelectionState({ notifyExternal: true })
    return { status: "invalid" }
  }
  const openComment = opts?.openComment ?? (chosen.mode !== "touch")
  const res = addCite(chat, { ...chosen.source, text: chosen.text }, { openComment })
  try { window.getSelection()?.removeAllRanges() } catch {}
  clearShadowSelections()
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
  clearShadowSelections()
}

/** Computes a floating button position near the end of the selection, inside the viewport and never overlapping selected words. */
export function placeFloatButton(
  selRect: RectBox,
  endRect: RectBox,
  clientRects: readonly RectBox[],
  btnW: number,
  btnH: number,
  vw: number,
  vh: number,
): { left: number; top: number } {
  const M = 8
  const G = 8
  const overlaps = (x: number, y: number) => {
    const r = { left: x, top: y, right: x + btnW, bottom: y + btnH }
    for (const cr of clientRects) {
      if (cr.width <= 0 || cr.height <= 0) continue
      if (!(r.right <= cr.left + 1 || r.left >= cr.right - 1 || r.bottom <= cr.top + 1 || r.top >= cr.bottom - 1)) {
        return true
      }
    }
    return false
  }
  const inView = (x: number, y: number) => x >= M && y >= M && x + btnW <= vw - M && y + btnH <= vh - M
  const clampX = (x: number) => Math.max(M, Math.min(vw - btnW - M, x))
  const clampY = (y: number) => Math.max(M, Math.min(vh - btnH - M, y))

  const candidates: [number, number][] = [
    [clampX(endRect.right - btnW), endRect.bottom + G],
    [clampX(endRect.right), endRect.bottom + G],
    [clampX(selRect.right - btnW), selRect.bottom + G],
    [clampX(endRect.right - btnW), selRect.top - btnH - G],
    [clampX(selRect.left), selRect.top - btnH - G],
    [endRect.right + G, clampY(endRect.top)],
    [selRect.left - btnW - G, clampY(selRect.top)],
  ]
  for (const [x, y] of candidates) {
    if (inView(x, y) && !overlaps(x, y)) return { left: Math.round(x), top: Math.round(y) }
  }
  const below = selRect.bottom + G
  const above = selRect.top - btnH - G
  const top = below + btnH <= vh - M ? below : above >= M ? above : clampY(below)
  return { left: Math.round(clampX(endRect.right - btnW)), top: Math.round(top) }
}

export const CiteIcon = ({ size = 14 }: { size?: number }) => <Icon name="quote" size={size} />

/**
 * Mounted once in `app.tsx`. Installs the single `selectionchange` listener for the whole page,
 * visualViewport keyboard tracking, desktop floating `Cite` button, standalone touch Cite bar
 * (when no chat writing box is shown), keyboard shortcuts (Tab / Enter / Escape / Q), and polite SR announcements.
 */
export function CiteLayer() {
  const sel = useCiteSelection()
  const scope = useSyncExternalStore(subscribeScope, () => activeChatScope, () => undefined)
  const away = useAwayBar()
  const awayCites = useDraftCites(away?.chat ?? "")
  const ann = useSyncExternalStore(subscribeAnnounce, () => liveAnnouncement, () => liveAnnouncement)
  const floatRef = useRef<HTMLButtonElement>(null)
  const touchBarRef = useRef<HTMLDivElement>(null)
  const awayInputRef = useRef<HTMLInputElement>(null)
  const [floatPos, setFloatPos] = useState<{ left: number; top: number } | undefined>()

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
  useEffect(() => {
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

    const onSelectionChange = () => refresh(true)

    const onPointerDown = (e: PointerEvent) => {
      lastDownTarget = e.target
      const targetEl = e.target instanceof Element ? e.target : null
      if (e.pointerType === "touch") {
        lastTouchAt = Date.now()
      }
      const path = typeof e.composedPath === "function" ? e.composedPath() : []
      let hitDiffGutter = false
      let diffHost: HTMLElement | undefined
      let diffSide: "deletions" | "additions" | undefined
      for (let i = 0; i < path.length; i++) {
        const node = path[i]
        if (!(node instanceof Element)) continue
        if (!hitDiffGutter && node.hasAttribute("data-column-number")) hitDiffGutter = true
        if (!diffSide && (node.hasAttribute("data-deletions") || node.hasAttribute("data-additions"))) {
          diffSide = node.hasAttribute("data-deletions") ? "deletions" : "additions"
        }
        if (!diffHost && node instanceof HTMLElement && node.hasAttribute("data-cite-diff")) {
          diffHost = node
          break
        }
      }
      lastDiffAnchor = diffHost && diffSide ? { host: diffHost, side: diffSide } : undefined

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
      // Never carry a selection from one chat into another.
      clearSelectionState({ notifyExternal: true })
      try { window.getSelection()?.removeAllRanges() } catch {}
      clearShadowSelections()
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
      const targetEl = e.target instanceof Element ? e.target : null
      const inField = !!targetEl?.closest(EDITABLE_SELECTOR)
      const path = typeof e.composedPath === "function" ? e.composedPath() : []
      const onDiffLineNumber = path.some(n => n instanceof Element && n.hasAttribute("data-column-number"))

      // With an active selection: Tab focuses floating Cite button, Enter cites, Escape closes.
      const hasSel = Boolean(activeSel || externalSel || readValidSelection(currentMode()))
      if (hasSel && !inField) {
        if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const btn = floatRef.current
          if (btn && document.activeElement !== btn) {
            e.preventDefault()
            e.stopPropagation()
            pinCiteSelection()
            btn.focus()
            return
          }
        }
        if (e.key === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          dismissCiteSelection()
          return
        }
        if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const onFloat = document.activeElement === floatRef.current
          const onOtherInteractive = !onFloat && (onDiffLineNumber || !!targetEl?.closest("a, button, summary"))
          if (!onOtherInteractive) {
            e.preventDefault()
            e.stopPropagation()
            pinCiteSelection()
            citeCurrentSelection({ openComment: currentMode() !== "touch" })
            return
          }
        }
      }

      // Key Q (without Ctrl/Meta/Alt, not in a field) cites the active selection.
      if ((e.key === "q" || e.key === "Q") && !e.ctrlKey && !e.metaKey && !e.altKey && !inField) {
        const fresh = readValidSelection(currentMode()) ?? (externalSel?.sourceEl.isConnected ? externalSel : undefined) ?? activeSel
        if (fresh) {
          e.preventDefault()
          e.stopPropagation()
          pinCiteSelection()
          citeCurrentSelection({ openComment: currentMode() !== "touch" })
        }
      }
    }

    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(hover: hover) and (pointer: fine)") : undefined
    const onMqChange = () => refresh(false)

    document.addEventListener("selectionchange", onSelectionChange)
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("pointerup", onPointerUp, true)
    window.addEventListener("mouseup", finishMouseDrag, true)
    window.addEventListener("blur", finishMouseDrag)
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
      window.removeEventListener("blur", finishMouseDrag)
      document.removeEventListener("touchstart", onTouchStart, true)
      window.removeEventListener("scroll", onScrollOrResize, true)
      window.removeEventListener("resize", onScrollOrResize)
      window.removeEventListener("hashchange", onHashChange)
      window.removeEventListener("keydown", onKeyDown, true)
      mq?.removeEventListener?.("change", onMqChange)
    }
  }, [])

  const showFloat = !!sel && sel.mode === "mouse" && !(scope?.archived && scope.chat === sel.chat)
  const showStandaloneTouch = !!sel && sel.mode === "touch" && !scope?.ownsTouchBar && !(scope?.archived && scope.chat === sel.chat)
  const awayCite = away && awayCites.length > 0
    ? (awayCites.find(c => c.key === away.key) ?? awayCites[awayCites.length - 1])
    : undefined
  const showAwayBar = !!away && !!awayCite && !scope && !showStandaloneTouch

  // Scroll the selected text clear of the standalone touch bar when it would otherwise overlap.
  useLayoutEffect(() => {
    if (!showStandaloneTouch || !sel) return
    const bar = touchBarRef.current
    if (!bar) return
    const barRect = bar.getBoundingClientRect()
    if (sel.rect.bottom <= barRect.top - 4) return
    const scroller = sel.sourceEl.closest<HTMLElement>(".gq-scroll, .ag-scroll, .scroller, main")
    if (scroller) scroller.scrollTop += Math.ceil(sel.rect.bottom - barRect.top + 16)
  }, [showStandaloneTouch, sel?.sourceEl, sel?.rect.bottom])

  // Focus the away bar comment input ONLY on fine-pointer desktop (never auto-focus on touch).
  useEffect(() => {
    if (!showAwayBar || !away?.focusComment || !isFinePointer()) return
    const input = awayInputRef.current
    if (!input) return
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }, [showAwayBar, away?.seq, away?.focusComment])

  useLayoutEffect(() => {
    if (!showFloat || !sel) {
      setFloatPos(undefined)
      return
    }
    const btn = floatRef.current
    const w = btn?.offsetWidth || 72
    const h = btn?.offsetHeight || 32
    const vw = window.visualViewport?.width ?? window.innerWidth
    const vh = window.visualViewport?.height ?? window.innerHeight
    setFloatPos(placeFloatButton(sel.rect, sel.endRect, sel.clientRects, w, h, vw, vh))
  }, [showFloat, sel])

  const selectionLabel = sel && citeLabel(sel.source)
  const citeAriaLabel = selectionLabel ? `Cite selected passage from ${selectionLabel}` : "Cite selected passage"

  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {ann.text}
      </div>

      {showFloat && sel && (
        <button
          ref={floatRef}
          type="button"
          className="cite-float"
          aria-label={citeAriaLabel}
          style={floatPos ? { left: floatPos.left, top: floatPos.top } : { left: Math.max(8, Math.round(sel.endRect.right - 72)), top: Math.round(sel.endRect.bottom + 8) }}
          onMouseDown={e => {
            e.preventDefault()
            pinCiteSelection()
          }}
          onPointerDown={() => pinCiteSelection()}
          onClick={() => citeCurrentSelection({ openComment: true, mode: "mouse" })}
        >
          <CiteIcon size={13} />
          <span>Cite</span>
        </button>
      )}

      {showStandaloneTouch && sel && (
        <div ref={touchBarRef} className="cite-touch-bar" role="region" aria-label="Cite selected passage">
          <div className="cite-touch-head">
            <span className="cite-touch-who">{selectionLabel || "Selected passage"}</span>
            <span className="cite-touch-preview">{snippet(sel.text, 70)}</span>
          </div>
          <button
            type="button"
            className="cite-touch-btn"
            aria-label={citeAriaLabel}
            onTouchStart={() => pinCiteSelection()}
            onPointerDown={() => pinCiteSelection()}
            onClick={() => citeCurrentSelection({ openComment: false, mode: "touch" })}
          >
            <CiteIcon size={16} />
            <span>Cite</span>
          </button>
        </div>
      )}

      {showAwayBar && away && awayCite && (() => {
        const isCut = awayCite.of !== undefined && awayCite.of > awayCite.text.length
        const goLabel = "Write to the God"
        return (
          <aside className="cite-away-bar" role="region" aria-label="Cited passage">
            <div className="cite-away-head">
              <CiteIcon size={13} />
              <span className="cite-away-passage" title={citeLabel(awayCite) || undefined}>
                {snippet(awayCite.text, 120)}
              </span>
              {isCut && <span className="cite-cut-tag">cut</span>}
              <button
                type="button"
                className="icon-button cite-away-close"
                aria-label="Close citation bar"
                title="Close"
                onClick={dismissAwayBar}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="cite-away-controls">
              <input
                ref={awayInputRef}
                type="text"
                className="cite-away-note"
                maxLength={MAX_CITE_NOTE}
                value={awayCite.note ?? ""}
                placeholder="Add a short comment…"
                aria-label="Comment on cited passage"
                enterKeyHint="done"
                onChange={e => updateCiteNote(away.chat, awayCite.key, e.target.value)}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === "Enter" || e.key === "Escape") {
                    e.preventDefault()
                    e.stopPropagation()
                    e.currentTarget.blur()
                  }
                }}
              />
              <button
                type="button"
                className="cite-away-go"
                aria-label={`${goLabel} (${awayCites.length})`}
                onClick={() => {
                  const targetChat = away.chat
                  setEditingCiteKey(targetChat, undefined)
                  dismissAwayBar()
                  requestComposerFocus(targetChat)
                  go(`w/${targetChat}/chat`)
                }}
              >
                <span>{goLabel}</span>
                <span className="cite-away-count">{awayCites.length}</span>
              </button>
            </div>
          </aside>
        )
      })()}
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
const citeHandlers = new Set<CiteHandler>()
let citeOpenSeq = 0
let pendingCiteRequest: CiteOpenRequest | undefined

/** Pages that display citable content register a local handler so `openCite` jumps locally (preserving Back history). */
export function registerCiteHandler(handler: CiteHandler): () => void {
  citeHandlers.add(handler)
  if (pendingCiteRequest) {
    const pending = pendingCiteRequest
    if (handler(pending)) pendingCiteRequest = undefined
  }
  return () => { citeHandlers.delete(handler) }
}

/** Chooses where to go for a cited passage and hands it to the page that shows it. */
export function openCite(
  cite: CiteTarget,
  opts?: { viaKeyboard?: boolean; projectId?: string },
): Promise<CiteOpenResult> {
  const target: CiteTarget = {
    ...cite,
    ...(cite.project || opts?.projectId ? { project: cite.project ?? opts?.projectId } : {}),
  }
  return new Promise<CiteOpenResult>(resolve => {
    let settled = false
    const done = (res: CiteOpenResult) => {
      if (settled) return
      settled = true
      if (pendingCiteRequest?.seq === req.seq) pendingCiteRequest = undefined
      resolve(res)
    }
    const req: CiteOpenRequest = {
      seq: ++citeOpenSeq,
      cite: target,
      viaKeyboard: opts?.viaKeyboard,
      resolve: done,
    }
    for (const h of citeHandlers) {
      if (h(req)) return
    }
    // No mounted page claimed it locally -> navigate to the destination route.
    let dest: string | undefined
    const isQuestPageTarget = !!target.quest && (
      !!target.task || !!target.agent || !!target.change ||
      (!!target.part && target.part !== "plan" && target.part !== "built")
    )
    if (target.turn !== undefined) {
      if (target.project) dest = godTurnHref(target.project, target.turn).slice(1)
    } else if (target.message) {
      if (target.project) dest = `w/${target.project}/chat/${target.message}`
    } else if (target.quest) {
      if (target.agent) {
        if (target.project) dest = agentHref({ at: "w", id: target.project }, target.quest, target.agent).slice(1)
      } else if (target.change) {
        if (target.project) {
          dest = changesHref(
            { at: "w", id: target.project },
            target.quest,
            target.change.view || "quest",
            target.change.path,
            target.change.line,
          ).slice(1)
        }
      } else {
        const questSub = target.task
          ? `/task/${encodeURIComponent(target.task)}`
          : target.part
            ? `/${encodeURIComponent(target.part)}`
            : ""
        if (isQuestPageTarget || (!!target.project && activeChatScope?.chat === target.project)) {
          dest = target.project ? `w/${target.project}/quest/${target.quest}${questSub}` : undefined
        } else if (target.project) {
          dest = `w/${target.project}/chat`
        }
      }
    }
    if (!dest) {
      done("gone")
      return
    }
    pendingCiteRequest = req
    go(dest)
    // Safety timeout if target route never claims the pending request.
    setTimeout(() => {
      if (!settled && pendingCiteRequest?.seq === req.seq) done("gone")
    }, 10_000)
  })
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
  const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  anchorEl.scrollIntoView({ block: "center", behavior: reduced ? "instant" : "auto" })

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

// ==========================================================================
// 7. COMPOSER CHIPS, OUTBOX CITES & SENT MESSAGE CITES
// ==========================================================================

const GONE_LINE = "This place is gone. This is what was cited."
export const GONE_OR_CHANGED_LINE = "This place is gone or has changed. This is what was cited."

/** Banner shown at the nearest surviving place (e.g. quest page) when a cited task, finding or passage is gone or has changed. */
export function CiteGoneBanner({
  cite,
  onClose,
}: {
  cite: CiteTarget
  onClose: () => void
}) {
  return (
    <aside className="cite-gone-banner" role="status" aria-label="Cited passage is gone or has changed">
      <div className="cite-gone-banner-head">
        <CiteIcon size={14} />
        <span className="cite-gone-banner-line">{GONE_OR_CHANGED_LINE}</span>
        <button
          type="button"
          className="icon-button cite-gone-banner-close"
          aria-label="Close cited passage notice"
          onClick={onClose}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
      {cite.where && <p className="cite-gone-banner-where">{citeLabel(cite)}</p>}
      <blockquote className="cite-gone-banner-text">{cite.text}</blockquote>
      {cite.note && <p className="cite-gone-banner-note">{cite.note}</p>}
    </aside>
  )
}

/** Chips above the writing box: where, first words, `cut`, inline comment field (16px, <=500 chars), and >=44px cross. */
export function ComposerCites({
  chat,
  projectId,
  onReturnFocus,
}: {
  chat: string
  projectId?: string
  onReturnFocus?: () => void
}) {
  const cites = useDraftCites(chat)
  const editingKey = useEditingCiteKey(chat)
  const [goneKeys, setGoneKeys] = useState<ReadonlySet<string>>(() => new Set())
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // Auto-size active comment textarea up to 3 lines.
  const activeNote = cites.find(c => c.key === editingKey)?.note ?? ""
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, 84)}px`
  }, [editingKey, activeNote])

  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(el.value.length, el.value.length)

    // The keyboard can shrink the tray below the height of a single chip.
    const reveal = () => {
      if (document.activeElement === el) el.scrollIntoView({ block: "nearest", inline: "nearest" })
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(el)
    const tray = el.closest(".cite-tray")
    if (tray) observer.observe(tray)
    return () => observer.disconnect()
  }, [editingKey])

  if (!cites.length) return null

  const jumpChip = async (c: DraftCite, viaKeyboard: boolean) => {
    const res = await openCite(c, { viaKeyboard, projectId: c.project ?? projectId })
    if (res === "gone") {
      setGoneKeys(prev => {
        const next = new Set(prev)
        next.add(c.key)
        return next
      })
    } else {
      setGoneKeys(prev => {
        if (!prev.has(c.key)) return prev
        const next = new Set(prev)
        next.delete(c.key)
        return next
      })
    }
  }

  return (
    <ul className="cite-tray" aria-label="Cited passages">
      {cites.map(c => {
        const label = citeLabel(c)
        const isEditing = editingKey === c.key
        const isCut = c.of !== undefined && c.of > c.text.length
        const isGone = goneKeys.has(c.key)
        const preview = snippet(c.text, 96)
        return (
          <li key={c.key} className="cite-chip" data-editing={isEditing || undefined} data-gone={isGone || undefined}>
            <div className="cite-chip-top">
              <button
                type="button"
                className="cite-chip-jump"
                aria-label={`Jump to ${label || "cited passage"}`}
                onClick={e => void jumpChip(c, e.detail === 0)}
              >
                <CiteIcon size={13} />
                <span className="cite-chip-where">{label || "Cited passage"}</span>
                {isCut && <span className="cite-cut-tag">cut</span>}
              </button>
              <button
                type="button"
                className="icon-button cite-chip-remove"
                aria-label={`Remove citation from ${label || "passage"}`}
                title="Remove citation"
                onClick={() => removeCite(chat, c.key)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            {isGone ? (
              <div className="cite-gone-box" role="status">
                <p className="cite-gone-line">{GONE_LINE}</p>
                <p className="cite-gone-text">{c.text}</p>
              </div>
            ) : (
              <button
                type="button"
                className="cite-chip-body"
                aria-expanded={isEditing}
                aria-label={c.note ? `Edit comment for ${label || "citation"}` : `Add comment for ${label || "citation"}`}
                onClick={() => {
                  // One native activation (never a scroll). Mount and focus before the gesture ends.
                  flushSync(() => setEditingCiteKey(chat, isEditing ? undefined : c.key))
                }}
              >
                <span className="cite-chip-preview">{preview}</span>
                {!isEditing && c.note && <span className="cite-chip-note">{c.note}</span>}
              </button>
            )}

            {isEditing && (
              <div className="cite-note-wrap">
                <textarea
                  ref={inputRef}
                  className="cite-note-input"
                  rows={1}
                  maxLength={MAX_CITE_NOTE}
                  value={c.note ?? ""}
                  placeholder="Add a short comment…"
                  aria-label={`Comment on citation from ${label || "passage"}`}
                  enterKeyHint="done"
                  onChange={e => updateCiteNote(chat, c.key, e.target.value)}
                  onKeyDown={e => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault()
                      e.stopPropagation()
                      setEditingCiteKey(chat, undefined)
                      onReturnFocus?.()
                    } else if (e.key === "Escape") {
                      e.preventDefault()
                      e.stopPropagation()
                      setEditingCiteKey(chat, undefined)
                      onReturnFocus?.()
                    }
                  }}
                />
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** Compact cite lines shown inside a waiting or refused Outbox item. */
export function OutboxCites({ cites }: { cites: readonly DraftCite[] }) {
  if (!cites.length) return null
  return (
    <div className="outbox-cites" aria-label="Cited passages">
      {cites.map(c => (
        <div key={c.key} className="outbox-cite">
          <span className="outbox-cite-where">{citeLabel(c) || "Cited passage"}</span>
          <span className="outbox-cite-text">{snippet(c.text, 72)}</span>
          {c.note && <span className="outbox-cite-note">{c.note}</span>}
        </div>
      ))}
    </div>
  )
}

function SentCiteCard({
  cite,
  projectId,
}: {
  cite: Cite
  projectId?: string
}) {
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const [gone, setGone] = useState(false)
  const passageRef = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    if (expanded || gone) return
    const el = passageRef.current
    if (!el) return
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 2)
    check()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [cite.text, expanded, gone])

  const isCut = cite.of !== undefined && cite.of > cite.text.length
  const showFull = expanded || gone
  const label = citeLabel(cite)

  const onJump = useCallback(async (viaKeyboard: boolean) => {
    const res = await openCite(cite, { viaKeyboard, projectId })
    if (res === "gone") {
      setGone(true)
      setExpanded(true)
    } else if (res === "reached") {
      setGone(false)
    }
  }, [cite, projectId])

  return (
    <div className="cite-card" data-gone={gone || undefined}>
      <button
        type="button"
        className="cite-card-main"
        aria-label={`Jump to ${label}: ${snippet(cite.text, 80)}`}
        onClick={e => void onJump(e.detail === 0)}
      >
        <span className="cite-card-head">
          <CiteIcon size={13} />
          <span className="cite-card-where">{label}</span>
          {isCut && <span className="cite-cut-tag">cut</span>}
        </span>
        <span
          ref={passageRef}
          className="cite-card-passage"
          data-full={showFull || undefined}
        >
          {cite.text}
        </span>
        {cite.note && <span className="cite-card-note">{cite.note}</span>}
      </button>

      {gone && (
        <p className="cite-gone-line" role="status">
          {GONE_LINE}
        </p>
      )}

      {!gone && (overflows || expanded) && (
        <button
          type="button"
          className="cite-more"
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          {expanded ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  )
}

/** Cited passages displayed on a sent message above its text and under the reply line. */
export const MessageCites = memo(function MessageCites({
  cites,
  messages,
  projectId,
}: {
  cites: readonly Cite[]
  messages?: CiteMessages
  projectId?: string
}) {
  if (!cites.length) return null
  return (
    <div className="cite-list" aria-label="Cited passages">
      {cites.map((c, i) => {
        const sourceAt = messageSourceAt(c, messages)
        const cite = sourceAt === undefined ? c : { ...c, sourceAt }
        return <SentCiteCard key={`${citePointerKey(c)}-${i}`} cite={cite} projectId={projectId} />
      })}
    </div>
  )
})
