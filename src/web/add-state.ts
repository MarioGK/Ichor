/** Add-workspace draft and history state shared before the sheet is loaded. */
import { hide } from "../secret.ts"
import type { Project } from "../types.ts"
import { holds } from "./live.ts"

const DRAFT_KEY = "ichor.add.draft"

export type AddDraft = {
  text: string
  name: string
  nameTouched: boolean
  branch: string
  branchTouched: boolean
  rule: Project["rule"]
  servers: string[]
  modelsFrom: string
  push: Project["push"]
}

const emptyDraft = (): AddDraft => ({
  text: "",
  name: "",
  nameTouched: false,
  branch: "",
  branchTouched: false,
  rule: "any",
  servers: [],
  modelsFrom: "",
  push: "ask",
})

function loadDraft(): AddDraft {
  const base = emptyDraft()
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    if (!raw) return base
    const parsed = JSON.parse(raw) as Partial<AddDraft> | null
    if (!parsed || typeof parsed !== "object") return base
    return {
      text: typeof parsed.text === "string" ? parsed.text.slice(0, 500) : "",
      name: typeof parsed.name === "string" ? parsed.name.slice(0, 80) : "",
      nameTouched: Boolean(parsed.nameTouched),
      branch: typeof parsed.branch === "string" ? parsed.branch.slice(0, 200) : "",
      branchTouched: Boolean(parsed.branchTouched),
      rule: parsed.rule === "only" || parsed.rule === "but" ? parsed.rule : "any",
      servers: Array.isArray(parsed.servers) ? parsed.servers.filter((s): s is string => typeof s === "string") : [],
      modelsFrom: typeof parsed.modelsFrom === "string" ? parsed.modelsFrom : "",
      push: parsed.push === "alone" ? "alone" : "ask",
    }
  } catch {
    return base
  }
}

function saveDraftStorage(d: AddDraft) {
  try {
    const safe: AddDraft = {
      ...d,
      text: hide(d.text),
      branch: d.branch.trim(),
      name: hide(d.name),
    }
    const blank = !safe.text && !safe.name && !safe.nameTouched && !safe.branchTouched && safe.rule === "any" && !safe.servers.length && !safe.modelsFrom && safe.push === "ask"
    if (blank) localStorage.removeItem(DRAFT_KEY)
    else localStorage.setItem(DRAFT_KEY, JSON.stringify(safe))
  } catch {}
}

// --- Client-side address helpers (shared with search.tsx) ---

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/

/** Recognizes a complete repository address or owner/name and returns a short display label. */
export function parseRepoInput(raw: string): { text: string; label: string } | undefined {
  const s = raw.trim()
  if (!s || s.length > 500 || /[\x00-\x1f\x7f\s'"]/.test(s) || s.startsWith("-")) return
  // Short form: owner/name
  if (!s.includes("://") && !s.includes("@") && !s.includes(":")) {
    const clean = s.replace(/\/+$/, "")
    const parts = clean.split("/")
    if (parts.length === 2 && !parts[0]!.includes(".")) {
      const owner = parts[0]!, repo = parts[1]!.replace(/\.git$/i, "")
      if (OWNER_RE.test(owner) && REPO_RE.test(repo) && !repo.includes("..")) {
        return { text: s, label: `${owner}/${repo}` }
      }
      return
    }
    if (/^(?:www\.)?github\.com\//i.test(s)) {
      return parseRepoInput(`https://${s}`)
    }
    return
  }
  // SCP-style SSH: git@host:path
  if (!s.includes("://") && s.includes("@")) {
    const m = /^[^/@:\s]+@([A-Za-z0-9.-]+):([^\s'"]+)$/.exec(s)
    if (!m) return
    const host = m[1]!.toLowerCase(), path = m[2]!.replace(/^\/+/, "").replace(/\/+$/, "")
    if (!host.includes(".") || host.startsWith("-") || !path || path.includes("..")) return
    if (host === "github.com" || host === "www.github.com") {
      const segs = path.split("/")
      if (segs.length < 2) return
      const owner = segs[0]!, repo = segs[1]!.replace(/\.git$/i, "")
      if (!OWNER_RE.test(owner) || !REPO_RE.test(repo)) return
      return { text: s, label: `${owner}/${repo}` }
    }
    return { text: s, label: path.replace(/\.git$/i, "") }
  }
  // URL form: https://... or ssh://...
  let u: URL
  try { u = new URL(s) } catch { return }
  const proto = u.protocol.toLowerCase()
  if (proto !== "https:" && proto !== "ssh:") return
  const host = u.hostname.toLowerCase()
  if (!host || host.startsWith("-") || (!host.includes(".") && host !== "localhost")) return
  const parts = u.pathname.replace(/^\/+/, "").replace(/\/+$/, "").split("/").filter(Boolean)
  if (!parts.length || parts.some(seg => seg === "." || seg === ".." || seg.includes(".."))) return
  if (host === "github.com" || host === "www.github.com") {
    if (parts.length < 2) return
    const owner = parts[0]!, repo = parts[1]!.replace(/\.git$/i, "")
    if (!OWNER_RE.test(owner) || !REPO_RE.test(repo)) return
    return { text: s, label: `${owner}/${repo}` }
  }
  const cleanPath = parts.join("/").replace(/\.git$/i, "")
  return { text: s, label: cleanPath || host }
}

/** Normalizes a repo URL to match existing workspaces client-side. */
export function normRepoKey(raw?: string): string {
  if (!raw) return ""
  const s = raw.trim().replace(/\/+$/, "").replace(/\.git$/i, "")
  const parsed = parseRepoInput(raw)
  if (parsed && parsed.label.includes("/") && /github\.com/i.test(raw)) return `github.com/${parsed.label.toLowerCase()}`
  return s.replace(/^(?:https?:\/\/|ssh:\/\/)/i, "").replace(/^[^@]+@/, "").replace(":", "/").toLowerCase()
}

// --- Shared open/close & draft state outside React (as in search.tsx) ---

export let isOpen = false
export let draft: AddDraft = loadDraft()
export let lookNowSeq = 0
let restoreEl: HTMLElement | null = null
let pushedHistory = false
let waitingProject: { id: string; until: number } | undefined

const openListeners = new Set<() => void>()
const draftListeners = new Set<() => void>()
export const subscribeOpen = (f: () => void) => (openListeners.add(f), () => void openListeners.delete(f))
export const subscribeDraft = (f: () => void) => (draftListeners.add(f), () => void draftListeners.delete(f))
const tellOpen = () => { for (const f of openListeners) f() }
const tellDraft = () => { for (const f of draftListeners) f() }

holds.add(() => isOpen)

export const addIsOpen = () => isOpen

export function expectProject(id: string) {
  waitingProject = { id, until: Date.now() + 15_000 }
}

export function isWaitingProject(id: string): boolean {
  if (!waitingProject || waitingProject.id !== id) return false
  if (Date.now() > waitingProject.until) {
    waitingProject = undefined
    return false
  }
  return true
}

export function clearWaitingProject(id?: string) {
  if (!id || waitingProject?.id === id) waitingProject = undefined
}

export function setDraft(patch: Partial<AddDraft>) {
  draft = { ...draft, ...patch }
  saveDraftStorage(draft)
  tellDraft()
}

export function clearDraft() {
  draft = emptyDraft()
  try { localStorage.removeItem(DRAFT_KEY) } catch {}
  tellDraft()
}

export function openAdd(text?: string) {
  const trimmed = typeof text === "string" ? text.trim() : ""
  if (trimmed) {
    const changed = trimmed !== draft.text.trim()
    setDraft({
      text: trimmed,
      ...(changed ? { name: "", nameTouched: false, branch: "", branchTouched: false } : {}),
    })
    lookNowSeq++
  }
  if (!isOpen) {
    restoreEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
    try {
      const base = history.state && typeof history.state === "object" ? history.state : {}
      history.pushState({ ...base, ichorAdd: true }, "", location.href)
      pushedHistory = true
    } catch {
      pushedHistory = false
    }
    addEventListener("popstate", onAddBack)
    isOpen = true
    tellOpen()
  } else if (trimmed) {
    tellOpen()
  }
}

export function closeAdd(opts: { fromPopstate?: boolean; keepHistory?: boolean; restoreFocus?: boolean } = {}) {
  if (!isOpen) return
  const target = restoreEl
  restoreEl = null
  removeEventListener("popstate", onAddBack)
  isOpen = false
  const ownEntry = pushedHistory && !opts.fromPopstate
  const shouldBack = ownEntry && !opts.keepHistory
  if (ownEntry && opts.keepHistory) {
    // A replacement navigation preserves unrelated history state. Retire
    // only this sheet's marker, including when opening the current workspace.
    try {
      if (history.state?.ichorAdd) {
        const state = { ...history.state }
        delete state.ichorAdd
        history.replaceState(state, "")
      }
    } catch {}
  }
  pushedHistory = false
  tellOpen()
  if (shouldBack) {
    try { history.back() } catch {}
  }
  if (opts.restoreFocus !== false && target && target.isConnected) {
    requestAnimationFrame(() => { if (target.isConnected) target.focus() })
  }
}

// Browser Back closes the sheet even if its module is still loading.
const onAddBack = () => closeAdd({ fromPopstate: true })
