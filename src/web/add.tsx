/** Add a workspace dialog (centered on desktop, bottom sheet on phone) and first-wish buttons for a new God's hello. */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { Look, NewReply, Repo, ReposReply, SeeReply } from "../add.ts"
import { hide } from "../secret.ts"
import type { Project } from "../types.ts"
import { holds, notice, order, useLive } from "./live.ts"
import { enqueue, useOutbox, type Target } from "./outbox.ts"
import { cachedPlate, cacheKey, measureLogoPlate, resolveGround, useTheme, type PlateKind } from "./plate.ts"
import { Icon, short, Sigil, Tile, workspaceSigil } from "./ui.tsx"

const DRAFT_KEY = "ichor.add.draft"
const MAX_REPO_ROWS = 50
const DEBOUNCE_MS = 600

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
function normRepoKey(raw?: string): string {
  if (!raw) return ""
  const s = raw.trim().replace(/\/+$/, "").replace(/\.git$/i, "")
  const parsed = parseRepoInput(raw)
  if (parsed && parsed.label.includes("/") && /github\.com/i.test(raw)) return `github.com/${parsed.label.toLowerCase()}`
  return s.replace(/^(?:https?:\/\/|ssh:\/\/)/i, "").replace(/^[^@]+@/, "").replace(":", "/").toLowerCase()
}

// --- Shared open/close & draft state outside React (as in search.tsx) ---

let isOpen = false
let draft: AddDraft = loadDraft()
let lookNowSeq = 0
let restoreEl: HTMLElement | null = null
let pushedHistory = false
let waitingProject: { id: string; until: number } | undefined

const openListeners = new Set<() => void>()
const draftListeners = new Set<() => void>()
const subscribeOpen = (f: () => void) => (openListeners.add(f), () => void openListeners.delete(f))
const subscribeDraft = (f: () => void) => (draftListeners.add(f), () => void draftListeners.delete(f))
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

function setDraft(patch: Partial<AddDraft>) {
  draft = { ...draft, ...patch }
  saveDraftStorage(draft)
  tellDraft()
}

function clearDraft() {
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
    isOpen = true
    tellOpen()
  } else if (trimmed) {
    tellOpen()
  }
}

function closeAdd(opts: { fromPopstate?: boolean; keepHistory?: boolean; restoreFocus?: boolean } = {}) {
  if (!isOpen) return
  const target = restoreEl
  restoreEl = null
  isOpen = false
  const shouldBack = pushedHistory && !opts.fromPopstate && !opts.keepHistory
  pushedHistory = false
  tellOpen()
  if (shouldBack) {
    try { history.back() } catch {}
  }
  if (opts.restoreFocus !== false && target && target.isConnected) {
    requestAnimationFrame(() => { if (target.isConnected) target.focus() })
  }
}

// --- Logo preview with contrast plate and zero layout shift ---

function LookLogo({ look, seeLogo, fallbackSeed }: { look?: Look; seeLogo?: string; fallbackSeed: string }) {
  const theme = useTheme()
  const ground = resolveGround(theme, "plate")
  const [failedSrc, setFailedSrc] = useState<string | undefined>()
  const [measured, setMeasured] = useState<{ key: string; kind: PlateKind } | undefined>()
  const imgRef = useRef<HTMLImageElement>(null)
  const logoId = seeLogo ? `add-see:${seeLogo.slice(-48)}` : ""
  const key = logoId ? cacheKey(logoId, ground) : ""
  const failed = !!seeLogo && failedSrc === seeLogo

  useEffect(() => {
    if (!logoId || !seeLogo || failed) return
    const img = imgRef.current
    if (!img || !img.complete) return
    if (img.naturalWidth === 0) { setFailedSrc(seeLogo); return }
    const kind = measureLogoPlate(logoId, img, ground)
    setMeasured(prev => (prev?.key === key && prev.kind === kind ? prev : { key, kind }))
  }, [logoId, seeLogo, failed, key, ground[0], ground[1], ground[2]])

  if (look?.there) {
    return <span className="add-logo-slot"><Tile kind="workspace" id={look.there.id} size={44} surface="plate" /></span>
  }
  if (!seeLogo || failed) {
    return <span className="add-logo-slot"><Sigil kind="workspace" src={workspaceSigil(fallbackSeed)} size={44} /></span>
  }
  const plate: PlateKind = cachedPlate(logoId, ground) ?? (measured?.key === key ? measured.kind : "none")
  return <span className="add-logo-slot">
    <span className="logo-tile" data-plate={plate !== "none" ? plate : undefined} style={{ width: 44, height: 44, ["--logo-s" as string]: "44px" }}>
      <img
        ref={imgRef}
        src={seeLogo}
        alt=""
        width={44}
        height={44}
        decoding="async"
        onLoad={e => {
          const kind = measureLogoPlate(logoId, e.currentTarget, ground)
          setMeasured(prev => (prev?.key === key && prev.kind === kind ? prev : { key, kind }))
        }}
        onError={() => setFailedSrc(seeLogo)}
      />
    </span>
  </span>
}

function formatSizeKb(kb?: number): string | undefined {
  if (kb === undefined || !Number.isFinite(kb) || kb <= 0) return
  return kb < 1024 ? `${Math.round(kb)} KB` : `${(kb / 1024).toFixed(1)} MB`
}

// --- The dialog ---

type LookState =
  | { kind: "idle" }
  | { kind: "looking"; query: string }
  | { kind: "found"; query: string; look: Look }
  | { kind: "fault"; query: string; text: string; look?: Look }

export function AddWorkspace() {
  const live = useLive()
  const owner = live.me?.role !== "guest"
  const open = useSyncExternalStore(subscribeOpen, () => isOpen)
  const d = useSyncExternalStore(subscribeDraft, () => draft)

  const dialogRef = useRef<HTMLDialogElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const startedInsideRef = useRef(false)
  const pastedRef = useRef(false)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lookAbortRef = useRef<AbortController | undefined>(undefined)
  const seeAbortRef = useRef<AbortController | undefined>(undefined)
  const reposAbortRef = useRef<AbortController | undefined>(undefined)
  const lookSeqRef = useRef(0)
  const lastLookNowRef = useRef(0)

  const [reposState, setReposState] = useState<{ loading: boolean; data?: ReposReply; error?: string }>({ loading: false })
  const [lookState, setLookState] = useState<LookState>({ kind: "idle" })
  const [seeData, setSeeData] = useState<SeeReply | undefined>()
  const [active, setActive] = useState(-1)
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState("")
  const [vvStyle, setVvStyle] = useState<{ vh?: number; kb?: number }>({})

  const titleId = useId()
  const inputId = useId()
  const listboxId = useId()
  const baseOptId = useId()

  // Close immediately if a guest somehow reached open state.
  useEffect(() => {
    if (!owner && open) closeAdd({ restoreFocus: false })
  }, [owner, open])

  // Sync native <dialog> showModal / close.
  useLayoutEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (open && owner) {
      if (!el.open) {
        try { el.showModal() } catch {}
      }
      const raf = requestAnimationFrame(() => {
        inputRef.current?.focus()
      })
      return () => cancelAnimationFrame(raf)
    } else if (el.open) {
      el.close()
    }
  }, [open, owner])

  // Escape capture listener so Escape never leaks to app.tsx.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        closeAdd({ restoreFocus: true })
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [open])

  // Browser back button / gesture closes the dialog only and keeps the hash.
  useEffect(() => {
    if (!open) return
    const onPop = () => {
      if (isOpen) closeAdd({ fromPopstate: true, restoreFocus: true })
    }
    addEventListener("popstate", onPop)
    return () => removeEventListener("popstate", onPop)
  }, [open])

  // Follow visualViewport on mobile so the open keyboard covers neither the field nor the button.
  useEffect(() => {
    if (!open) { setVvStyle({}); return }
    const vv = window.visualViewport
    if (!vv) return
    const sync = () => {
      const vh = Math.round(vv.height)
      const kb = Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)))
      setVvStyle({ vh, kb })
    }
    sync()
    vv.addEventListener("resize", sync)
    vv.addEventListener("scroll", sync)
    return () => {
      vv.removeEventListener("resize", sync)
      vv.removeEventListener("scroll", sync)
    }
  }, [open])

  // Fetch /add/repos when opened.
  const loadRepos = useCallback(async () => {
    reposAbortRef.current?.abort()
    const ac = new AbortController()
    reposAbortRef.current = ac
    setReposState(prev => ({ ...prev, loading: true, error: undefined }))
    try {
      const res = await fetch("/add/repos", { signal: ac.signal })
      if (ac.signal.aborted) return
      const body = await res.json().catch(() => null) as (ReposReply & { wrong?: string }) | null
      if (!res.ok || !body || typeof body.key !== "boolean") {
        setReposState({ loading: false, error: body?.wrong ?? "Could not load your repositories right now." })
        return
      }
      setReposState({ loading: false, data: body })
    } catch (e) {
      if ((e as Error)?.name === "AbortError" || ac.signal.aborted) return
      setReposState({ loading: false, error: "Could not reach Ichor to load your repositories." })
    }
  }, [])

  // Look at a repository via POST /add/look, then POST /add/see.
  const runLook = useCallback(async (raw: string) => {
    const query = raw.trim()
    clearTimeout(debounceRef.current)
    lookAbortRef.current?.abort()
    seeAbortRef.current?.abort()
    setAddError("")
    if (!query) {
      lookSeqRef.current++
      setLookState({ kind: "idle" })
      setSeeData(undefined)
      return
    }
    const seq = ++lookSeqRef.current
    const ac = new AbortController()
    lookAbortRef.current = ac
    setLookState({ kind: "looking", query })
    setSeeData(undefined)

    try {
      const res = await fetch("/add/look", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: query }),
        signal: ac.signal,
      })
      if (seq !== lookSeqRef.current || ac.signal.aborted) return
      const body = await res.json().catch(() => null) as (Look & { wrong?: string }) | null
      if (!res.ok || !body) {
        setLookState({ kind: "fault", query, text: body?.wrong ?? "Ichor could not look at this repository right now." })
        return
      }
      if (!body.ok) {
        setLookState({
          kind: "fault",
          query,
          text: body.fault?.text ?? "Ichor could not look at this repository.",
          look: body,
        })
        return
      }
      setLookState({ kind: "found", query, look: body })
      if (!draft.nameTouched && body.name) setDraft({ name: body.name })
      if (!draft.branchTouched && body.branch) setDraft({ branch: body.branch })

      if (!body.there && body.url) {
        const seeAc = new AbortController()
        seeAbortRef.current = seeAc
        fetch("/add/see", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: body.url, branch: body.branch ?? "main" }),
          signal: seeAc.signal,
        })
          .then(async r => {
            if (!r.ok || seq !== lookSeqRef.current || seeAc.signal.aborted) return
            const see = await r.json().catch(() => null) as SeeReply | null
            if (!see || seq !== lookSeqRef.current || seeAc.signal.aborted) return
            setSeeData(see)
          })
          .catch(() => {})
      }
    } catch (e) {
      if ((e as Error)?.name === "AbortError" || seq !== lookSeqRef.current) return
      setLookState({ kind: "fault", query, text: "No connection. Could not look at this repository right now." })
    }
  }, [])

  // On open: load repos, and auto-look if opened with text or a complete draft address.
  useEffect(() => {
    if (!open || !owner) {
      clearTimeout(debounceRef.current)
      lookAbortRef.current?.abort()
      seeAbortRef.current?.abort()
      reposAbortRef.current?.abort()
      return
    }
    setAddError("")
    setActive(-1)
    void loadRepos()
    const trimmed = draft.text.trim()
    const forced = lookNowSeq !== lastLookNowRef.current
    lastLookNowRef.current = lookNowSeq
    if (trimmed && (forced || (parseRepoInput(trimmed) && (lookState.kind === "idle" || lookState.query !== trimmed)))) {
      void runLook(trimmed)
    } else if (!trimmed) {
      setLookState({ kind: "idle" })
      setSeeData(undefined)
    }
  }, [open, owner, lookNowSeq, loadRepos, runLook])

  // Cleanup timers/requests on unmount.
  useEffect(() => () => {
    clearTimeout(debounceRef.current)
    lookAbortRef.current?.abort()
    seeAbortRef.current?.abort()
    reposAbortRef.current?.abort()
  }, [])

  // Map existing workspaces by normalized URL for live "Already here" labels.
  const projectByRepoKey = useMemo(() => {
    const m = new Map<string, Project>()
    for (const p of live.project) {
      if (!p.url) continue
      const k = normRepoKey(p.url)
      if (k && (!m.has(k) || !p.archived)) m.set(k, p)
    }
    return m
  }, [live.project])

  // Filtered repository list (latest first, capped at MAX_REPO_ROWS).
  const { visibleRepos, extraCount } = useMemo(() => {
    const allRepos = reposState.data?.key ? reposState.data.repos : []
    if (!allRepos.length) return { visibleRepos: [] as Repo[], extraCount: 0 }
    const q = d.text.trim().toLowerCase()
    const parsed = parseRepoInput(d.text)
    const needle = parsed ? parsed.label.toLowerCase() : q
    const matched = !needle
      ? allRepos
      : allRepos.filter(r =>
          r.name.toLowerCase().includes(needle)
          || r.url.toLowerCase().includes(q)
          || (r.about?.toLowerCase().includes(needle) ?? false)
        )
    return {
      visibleRepos: matched.slice(0, MAX_REPO_ROWS),
      extraCount: Math.max(0, matched.length - MAX_REPO_ROWS),
    }
  }, [reposState.data, d.text])

  const safeActive = visibleRepos.length && active >= 0 ? Math.min(active, visibleRepos.length - 1) : -1
  const activeOptionId = safeActive >= 0 ? `${baseOptId}-${safeActive}` : undefined

  useEffect(() => {
    if (!open || !activeOptionId) return
    document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" })
  }, [open, activeOptionId])

  const ownServers = useMemo(
    () => live.server.filter(s => !s.rented).sort((a, b) => a.id.localeCompare(b.id)),
    [live.server],
  )
  const existingWorkspaces = useMemo(
    () => [...live.project].sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || a.name.localeCompare(b.name)),
    [live.project],
  )

  const handleTextChange = (next: string) => {
    setDraft({
      text: next,
      ...(!draft.nameTouched ? { name: "" } : {}),
      ...(!draft.branchTouched ? { branch: "" } : {}),
    })
    setAddError("")
    setActive(-1)
    clearTimeout(debounceRef.current)
    const trimmed = next.trim()
    if (!trimmed) {
      lookAbortRef.current?.abort()
      seeAbortRef.current?.abort()
      lookSeqRef.current++
      setLookState({ kind: "idle" })
      setSeeData(undefined)
      pastedRef.current = false
      return
    }
    if (pastedRef.current) {
      pastedRef.current = false
      void runLook(trimmed)
      return
    }
    if (parseRepoInput(trimmed)) {
      debounceRef.current = setTimeout(() => { void runLook(trimmed) }, DEBOUNCE_MS)
    } else if (lookState.kind !== "idle") {
      lookAbortRef.current?.abort()
      seeAbortRef.current?.abort()
      lookSeqRef.current++
      setLookState({ kind: "idle" })
      setSeeData(undefined)
    }
  }

  const pickRepo = (repo: Repo) => {
    clearTimeout(debounceRef.current)
    setActive(-1)
    setDraft({ text: repo.name, name: "", nameTouched: false, branch: "", branchTouched: false })
    void runLook(repo.name)
    inputRef.current?.focus()
  }

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      if (!visibleRepos.length) return
      e.preventDefault()
      setActive(i => (i < 0 ? 0 : (i + 1) % visibleRepos.length))
    } else if (e.key === "ArrowUp") {
      if (!visibleRepos.length) return
      e.preventDefault()
      setActive(i => (i <= 0 ? visibleRepos.length - 1 : i - 1))
    } else if (e.key === "Enter") {
      e.preventDefault()
      if (safeActive >= 0 && visibleRepos[safeActive]) {
        pickRepo(visibleRepos[safeActive]!)
      } else if (d.text.trim()) {
        void runLook(d.text)
      }
    } else if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      closeAdd({ restoreFocus: true })
    }
  }

  // Resolve current existing workspace if `look.there` or live documents say it is already here.
  const foundLook = lookState.kind === "found" ? lookState.look : undefined
  const existingHit = useMemo(() => {
    const id = foundLook?.there?.id
    if (id) {
      const liveProj = live.project.find(p => p.id === id)
      return liveProj ? { id: liveProj.id, name: liveProj.name, archived: !!liveProj.archived } : foundLook.there
    }
    if (foundLook?.url) {
      const hit = projectByRepoKey.get(normRepoKey(foundLook.url))
      if (hit) return { id: hit.id, name: hit.name, archived: !!hit.archived }
    }
    return undefined
  }, [foundLook, live.project, projectByRepoKey])

  const effectiveName = d.nameTouched ? d.name : (foundLook?.name ?? d.name)
  const effectiveBranch = d.branchTouched ? d.branch : (foundLook?.branch ?? d.branch ?? "main")
  const effectiveBranchLabel = effectiveBranch || "main"

  const modelsSource = existingWorkspaces.find(p => p.id === d.modelsFrom)
  const serversSummary = d.rule === "any"
    ? "Any server"
    : d.rule === "only"
      ? (d.servers.length ? `Only ${d.servers.join(", ")}` : "Only chosen servers")
      : (d.servers.length ? `Any but ${d.servers.join(", ")}` : "Any server")
  const modelsSummary = modelsSource ? `Same as ${modelsSource.name}` : "Balanced"
  const pushSummary = d.push === "alone" ? "Goes live by itself" : "Ask me first"
  const moreSummary = [effectiveName || undefined, effectiveBranchLabel, serversSummary, modelsSummary, pushSummary].filter(Boolean).join(" · ")

  const canAdd = !adding && lookState.kind === "found" && !existingHit

  const submitAdd = async () => {
    if (!canAdd || !foundLook?.url) return
    setAdding(true)
    setAddError("")
    const payload: Record<string, unknown> = {
      url: foundLook.url,
      ...(effectiveName.trim() ? { name: effectiveName.trim() } : {}),
      ...(effectiveBranch.trim() ? { branch: effectiveBranch.trim() } : {}),
      rule: d.rule,
      ...(d.rule !== "any" ? { servers: d.servers } : {}),
      push: d.push,
    }
    if (modelsSource) {
      payload.models = modelsSource.models
      if (modelsSource.allowed) payload.allowed = modelsSource.allowed
    }
    try {
      const res = await fetch("/add/new", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      const body = await res.json().catch(() => null) as (NewReply & { wrong?: string }) | null
      if (!res.ok || !body?.id) {
        setAddError(body?.wrong ?? "Ichor could not add this workspace. Everything you typed is still here.")
        setAdding(false)
        return
      }
      clearDraft()
      setLookState({ kind: "idle" })
      setSeeData(undefined)
      setAdding(false)
      expectProject(body.id)
      closeAdd({ keepHistory: true, restoreFocus: false })
      location.replace(`#w/${body.id}/chat`)
    } catch {
      setAddError("No connection. Everything you typed is still here. Try again when Ichor reconnects.")
      setAdding(false)
    }
  }

  const openExisting = (id: string) => {
    clearDraft()
    setLookState({ kind: "idle" })
    setSeeData(undefined)
    closeAdd({ keepHistory: true, restoreFocus: false })
    location.replace(`#w/${id}/chat`)
  }

  const bringBackExisting = (id: string) => {
    if (!order("project", { id, archived: false })) {
      setAddError("No connection. Could not bring this workspace back right now.")
      return
    }
    clearDraft()
    setLookState({ kind: "idle" })
    setSeeData(undefined)
    closeAdd({ keepHistory: true, restoreFocus: false })
    location.replace(`#w/${id}/chat`)
  }

  if (!owner) return null

  const liveAnnouncement = lookState.kind === "looking"
    ? "Looking at the repository."
    : lookState.kind === "found"
      ? `${lookState.look.name ?? "Repository"} found. ${existingHit ? (existingHit.archived ? "Already in Ichor, archived." : "Already in Ichor.") : "Ichor can reach it."}`
      : lookState.kind === "fault"
        ? lookState.text
        : ""

  const sizeLabel = formatSizeKb(foundLook?.sizeKb)

  return <dialog
    ref={dialogRef}
    className="add-dialog"
    aria-labelledby={titleId}
    style={vvStyle.vh ? { ["--add-vh" as string]: `${vvStyle.vh}px`, ["--add-kb" as string]: `${vvStyle.kb ?? 0}px` } : undefined}
    onCancel={e => {
      e.preventDefault()
      closeAdd({ restoreFocus: true })
    }}
    onPointerDown={e => {
      startedInsideRef.current = e.target !== dialogRef.current
    }}
    onClick={e => {
      const wasInside = startedInsideRef.current
      startedInsideRef.current = false
      if (e.target === dialogRef.current && !wasInside) {
        closeAdd({ restoreFocus: true })
      }
    }}
  >
    {open && <div className="add-sheet">
      <header className="add-head">
        <div className="add-head-text">
          <h2 id={titleId}>Add a workspace</h2>
        </div>
        <button type="button" className="icon-button add-close" aria-label="Close" onClick={() => closeAdd({ restoreFocus: true })}>
          <Icon name="close" size={18} />
        </button>
      </header>

      <div className="add-body">
        <div className="add-field">
          <label htmlFor={inputId}>Repository</label>
          <div className="add-input-wrap">
            <input
              ref={inputRef}
              id={inputId}
              className="add-input"
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={visibleRepos.length > 0}
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              placeholder="owner/name or paste a link"
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              maxLength={500}
              value={d.text}
              onPaste={e => {
                const pasted = e.clipboardData?.getData("text") ?? ""
                pastedRef.current = true
                if (pasted.trim()) {
                  setTimeout(() => {
                    if (pastedRef.current) {
                      pastedRef.current = false
                      const val = inputRef.current?.value ?? pasted
                      if (val.trim()) void runLook(val)
                    }
                  }, 0)
                }
              }}
              onChange={e => handleTextChange(e.target.value)}
              onKeyDown={onInputKey}
            />
            {d.text && <button
              type="button"
              className="icon-button add-clear"
              aria-label="Clear repository"
              onClick={() => { handleTextChange(""); inputRef.current?.focus() }}
            >
              <Icon name="close" size={15} />
            </button>}
          </div>
        </div>

        <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{liveAnnouncement}</div>

        {lookState.kind === "looking" && (
          <div className="add-card add-card-looking" data-state="looking">
            <span className="add-logo-slot"><Sigil kind="workspace" src={workspaceSigil(lookState.query)} size={44} /></span>
            <div className="add-card-main">
              <b>Looking at repository…</b>
              <small>Checking whether Ichor can reach it.</small>
            </div>
          </div>
        )}

        {lookState.kind === "found" && foundLook && (
          <div className="add-card add-card-found" data-state="found">
            <LookLogo look={foundLook} seeLogo={seeData?.logo} fallbackSeed={foundLook.url ?? foundLook.name ?? lookState.query} />
            <div className="add-card-main">
              <div className="add-card-top">
                <b>{effectiveName || foundLook.name || "Workspace"}</b>
                <span className="add-ok">{existingHit ? (existingHit.archived ? "Archived here" : "Already here") : "Ichor can reach it"}</span>
              </div>
              <div className="add-facts">
                <span>Branch {foundLook.branch ?? "main"}</span>
                {sizeLabel && <span>{sizeLabel}</span>}
                {foundLook.private !== undefined && <span>{foundLook.private ? "Private" : "Public"}</span>}
                {seeData?.files !== undefined && <span>{seeData.files} {seeData.files === 1 ? "file" : "files"}</span>}
              </div>
              {foundLook.about && <p className="add-about">{foundLook.about}</p>}
              {!!foundLook.notes?.length && (
                <ul className="add-notes">
                  {foundLook.notes.map((n, i) => <li key={i}>{n}</li>)}
                </ul>
              )}
            </div>
          </div>
        )}

        {lookState.kind === "fault" && (
          <div className="add-card add-card-fault" data-state="fault">
            <div className="add-card-main">
              <p className="add-fault-text">{lookState.text}</p>
              <div className="orders">
                <button type="button" className="add-retry" onClick={() => void runLook(d.text)}>Look again</button>
              </div>
            </div>
          </div>
        )}

        {reposState.loading && !reposState.data && (
          <p className="add-hint" role="status">Loading your repositories…</p>
        )}

        {reposState.error && !reposState.data && (
          <div className="add-repos-err">
            <p className="add-hint">{reposState.error}</p>
            <button type="button" className="quiet" onClick={() => void loadRepos()}>Try again</button>
          </div>
        )}

        {reposState.data?.key && reposState.data.why && !reposState.data.repos.length && (
          <div className="add-repos-err">
            <p className="add-hint">{reposState.data.why}</p>
            <button type="button" className="quiet" onClick={() => void loadRepos()}>Try again</button>
          </div>
        )}

        {reposState.data?.key && reposState.data.repos.length > 0 && (
          <div className="add-repos-wrap">
            {visibleRepos.length > 0 ? <>
              <div id={listboxId} className="add-repos" role="listbox" aria-label="Your repositories">
                {visibleRepos.map((repo, index) => {
                  const selected = index === safeActive
                  const thereId = projectByRepoKey.get(normRepoKey(repo.url))?.id ?? repo.there
                  return <div
                    key={repo.name}
                    id={`${baseOptId}-${index}`}
                    className="add-repo"
                    role="option"
                    aria-selected={selected}
                    data-active={selected || undefined}
                    onMouseMove={() => { if (active !== index) setActive(index) }}
                    onClick={() => pickRepo(repo)}
                  >
                    <span className="add-repo-main">
                      <b className="add-repo-name">{repo.name}</b>
                      {repo.private && <span className="add-tag">Private</span>}
                      {thereId && <span className="add-tag add-tag-there">Already here</span>}
                    </span>
                    {repo.pushed > 0 && <time className="add-repo-time">{short(repo.pushed)}</time>}
                  </div>
                })}
              </div>
              {extraCount > 0 && <p className="add-more-count">{extraCount} more match — keep typing to narrow it down.</p>}
            </> : d.text.trim() ? (
              <p className="add-hint">No matching repository in your GitHub list. You can still paste any address above.</p>
            ) : null}
          </div>
        )}

        {reposState.data && !reposState.data.key && (
          <div className="add-nokey">
            <p className="add-hint">A GitHub key in Ichor lists your repositories here.</p>
            <details className="add-key-fold">
              <summary>How to add a GitHub key</summary>
              <ol>
                <li>Create a key at GitHub that may read and write the contents of your repositories.</li>
                <li>Put it in the file <code>github</code> in Ichor’s secrets folder (or set <code>GITHUB_TOKEN</code>).</li>
                <li>Start Ichor again.</li>
              </ol>
            </details>
          </div>
        )}

        <details className="add-more">
          <summary>
            <span className="add-more-title">More choices</span>
            <span className="add-more-summary">{moreSummary}</span>
          </summary>
          <div className="add-more-body">
            <label>
              Name
              <input
                type="text"
                maxLength={80}
                placeholder="From the repository"
                value={effectiveName}
                onChange={e => setDraft({ name: e.target.value, nameTouched: e.target.value.trim().length > 0 })}
              />
            </label>
            <label>
              Main branch
              <input
                type="text"
                maxLength={200}
                placeholder="main"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={effectiveBranch}
                onChange={e => setDraft({ branch: e.target.value, branchTouched: e.target.value.trim().length > 0 })}
              />
            </label>
            <label>
              Servers
              <select
                value={d.rule}
                onChange={e => setDraft({ rule: e.target.value as Project["rule"] })}
              >
                <option value="any">Any</option>
                <option value="only">Only</option>
                <option value="but">Any but</option>
              </select>
            </label>
            {d.rule !== "any" && (
              <fieldset className="add-servers">
                <legend>{d.rule === "only" ? "Only these servers" : "Not these servers"}</legend>
                {ownServers.length > 0 ? ownServers.map(s => (
                  <label key={s.id} className="check">
                    <input
                      type="checkbox"
                      checked={d.servers.includes(s.id)}
                      onChange={e => setDraft({
                        servers: e.target.checked
                          ? [...d.servers, s.id]
                          : d.servers.filter(x => x !== s.id),
                      })}
                    />
                    <span>{s.id}</span>
                  </label>
                )) : <p className="add-hint">No own servers set up yet.</p>}
              </fieldset>
            )}
            <label>
              Models
              <select
                value={d.modelsFrom}
                onChange={e => setDraft({ modelsFrom: e.target.value })}
              >
                <option value="">Balanced</option>
                {existingWorkspaces.map(p => (
                  <option key={p.id} value={p.id}>Same as {p.name}</option>
                ))}
              </select>
            </label>
            <label>
              When a quest is done
              <select
                value={d.push}
                onChange={e => setDraft({ push: e.target.value as Project["push"] })}
              >
                <option value="ask">Ask me first</option>
                <option value="alone">Goes live by itself</option>
              </select>
            </label>
          </div>
        </details>

        <p className="add-new-note">
          A project without a repository is not possible yet.{" "}
          <a href="https://github.com/new" target="_blank" rel="noreferrer">Make one with a README at GitHub</a>, then paste its address here.
        </p>
      </div>

      <footer className="add-foot">
        {addError && <p className="add-error" role="alert">{addError}</p>}
        <div className="add-actions">
          <button type="button" className="quiet add-cancel" onClick={() => closeAdd({ restoreFocus: true })}>Cancel</button>
          {existingHit ? (
            existingHit.archived
              ? <button type="button" className="go add-submit" onClick={() => bringBackExisting(existingHit.id)}>Bring it back</button>
              : <button type="button" className="go add-submit" onClick={() => openExisting(existingHit.id)}>Open {existingHit.name}</button>
          ) : (
            <button type="button" className="go add-submit" disabled={!canAdd} onClick={() => void submitAdd()}>
              {adding ? "Adding…" : "Add"}
            </button>
          )}
        </div>
      </footer>
    </div>}
  </dialog>
}

// --- First wishes under a new workspace's hello message ---

export function FirstWishes({
  wishes,
  chat,
  target,
  person,
  sentTexts,
}: {
  wishes: readonly string[]
  chat: string
  target: (text: string) => Target
  person?: string
  sentTexts?: ReadonlySet<string>
}) {
  const outbox = useOutbox()
  const tappedRef = useRef(new Set<string>())
  const queuedTexts = useMemo(() => {
    const s = new Set<string>()
    for (const o of outbox) {
      if (o.chat === chat && (!person || o.person === person) && !o.wrong) s.add(o.text.trim())
    }
    return s
  }, [outbox, chat, person])

  const sendWish = (wish: string) => {
    const key = wish.trim()
    if (!key) return
    if (sentTexts?.has(key) || queuedTexts.has(key) || tappedRef.current.has(key)) return
    tappedRef.current.add(key)
    const res = enqueue({ person, chat, target, text: wish, files: [] })
    if (!res.ok) {
      tappedRef.current.delete(key)
      notice(res.note)
    }
  }

  return <div className="first-wishes" role="group" aria-label="First wishes">
    {wishes.slice(0, 3).map((wish, i) => {
      const key = wish.trim()
      const sent = Boolean(sentTexts?.has(key) || queuedTexts.has(key))
      return <button
        key={`${i}:${key}`}
        type="button"
        className="wish-btn"
        disabled={sent}
        data-sent={sent || undefined}
        onClick={() => sendWish(wish)}
      >
        <span className="wish-text">{wish}</span>
        {sent && <span className="wish-sent">Sent</span>}
      </button>
    })}
  </div>
}
