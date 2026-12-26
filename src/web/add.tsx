/** Add a workspace sheet (shared game kit Sheet, Tip, Button) and first-wish buttons for a new God's hello. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { Look, NewReply, Repo, ReposReply } from "../add.ts"
import { workerName, workerRole } from "../server-role.ts"
import type { Project } from "../types.ts"
import { useAddBranch } from "./add-branch.ts"
import { Button, Sheet, Tip } from "./game/kit.tsx"
import { notice, order, useOwner, useProjects, useServers } from "./live.ts"
import { enqueue, useOutbox, type Target } from "./outbox.ts"
import { cachedPlate, cacheKey, measureLogoPlate, resolveGround, useTheme, type PlateKind } from "./plate.ts"
import { go, Icon, short, Sigil, Tile, workspaceSigil } from "./ui.tsx"

import {
  clearDraft, closeAdd, draft, expectProject, isOpen, lookNowSeq, normRepoKey,
  parseRepoInput, setDraft, subscribeDraft, subscribeOpen,
} from "./add-state.ts"
import addCss from "./add.css" with { type: "text" }

const MAX_REPO_ROWS = 50
const DEBOUNCE_MS = 600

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
  const owner = useOwner()
  const projects = useProjects()
  const servers = useServers()
  const open = useSyncExternalStore(subscribeOpen, () => isOpen)
  const d = useSyncExternalStore(subscribeDraft, () => draft)

  const inputRef = useRef<HTMLInputElement>(null)
  const pastedRef = useRef(false)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lookAbortRef = useRef<AbortController | undefined>(undefined)
  const reposAbortRef = useRef<AbortController | undefined>(undefined)
  const lookSeqRef = useRef(0)
  const lastLookNowRef = useRef(0)

  const [reposState, setReposState] = useState<{ loading: boolean; data?: ReposReply; error?: string }>({ loading: false })
  const [lookup, setLookState] = useState<LookState>({ kind: "idle" })
  const lookState: LookState = lookup.kind !== "idle" && lookup.query === d.text.trim() ? lookup : { kind: "idle" }
  const [active, setActive] = useState(-1)
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState("")

  const inputId = useId()
  const branchMessageId = useId()
  const pushId = useId()
  const listboxId = useId()
  const baseOptId = useId()

  const handleClose = useCallback(() => {
    closeAdd({ restoreFocus: true })
  }, [])

  // Close immediately if a guest somehow reached open state.
  useEffect(() => {
    if (!owner && open) closeAdd({ restoreFocus: false })
  }, [owner, open])

  // Focus the repository field when the shared Sheet opens.
  useEffect(() => {
    if (!open || !owner) return
    inputRef.current?.focus({ preventScroll: true })
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(raf)
  }, [open, owner])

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

  // Look at a repository via POST /add/look.
  const runLook = useCallback(async (raw: string, fresh = false) => {
    const query = raw.trim()
    if (!isOpen || query !== draft.text.trim()) return
    clearTimeout(debounceRef.current)
    lookAbortRef.current?.abort()
    setAddError("")
    if (!query) {
      lookSeqRef.current++
      setLookState({ kind: "idle" })
      return
    }
    const seq = ++lookSeqRef.current
    const ac = new AbortController()
    lookAbortRef.current = ac
    setLookState({ kind: "looking", query })

    try {
      const res = await fetch("/add/look", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fresh ? { text: query, fresh: true } : { text: query }),
        signal: ac.signal,
      })
      if (seq !== lookSeqRef.current || ac.signal.aborted) return
      const body = await res.json().catch(() => null) as (Look & { wrong?: string }) | null
      if (ac.signal.aborted || seq !== lookSeqRef.current || query !== draft.text.trim() || !isOpen) return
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
      if (!draft.branchTouched) setDraft({ branch: body.branch ?? "main" })
    } catch (e) {
      if ((e as Error)?.name === "AbortError" || ac.signal.aborted || seq !== lookSeqRef.current) return
      setLookState({ kind: "fault", query, text: "No connection. Could not look at this repository right now." })
    }
  }, [])

  // On open: load repos, and auto-look if opened with text or a complete draft address.
  useEffect(() => {
    if (!open || !owner) {
      clearTimeout(debounceRef.current)
      lookAbortRef.current?.abort()
      reposAbortRef.current?.abort()
      lookSeqRef.current++
      setLookState(prev => (prev.kind === "looking" ? { kind: "idle" } : prev))
      return
    }
    setAddError("")
    setActive(-1)
    void loadRepos()
    const trimmed = draft.text.trim()
    const forced = lookNowSeq !== lastLookNowRef.current
    lastLookNowRef.current = lookNowSeq
    if (trimmed && (forced || (parseRepoInput(trimmed) && (lookState.kind === "idle" || lookState.kind === "looking" || lookState.query !== trimmed)))) {
      void runLook(trimmed)
    } else if (!trimmed) {
      setLookState({ kind: "idle" })
    }
  }, [open, owner, lookNowSeq, loadRepos, runLook])

  // Cleanup timers/requests on unmount.
  useEffect(() => () => {
    clearTimeout(debounceRef.current)
    lookAbortRef.current?.abort()
    reposAbortRef.current?.abort()
  }, [])

  // Map existing workspaces by normalized URL for live "Already here" labels.
  const projectByRepoKey = useMemo(() => {
    const m = new Map<string, Project>()
    for (const p of projects) {
      if (!p.url) continue
      const k = normRepoKey(p.url)
      if (k && (!m.has(k) || !p.archived)) m.set(k, p)
    }
    return m
  }, [projects])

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
    () => servers.filter(s => !s.rented && workerRole(s)).sort((a, b) => a.id.localeCompare(b.id)),
    [servers],
  )
  const existingWorkspaces = useMemo(
    () => [...projects].sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || a.name.localeCompare(b.name)),
    [projects],
  )

  const handleTextChange = (next: string) => {
    const trimmed = next.trim()
    if (trimmed === draft.text.trim()) {
      pastedRef.current = false
      setDraft({ text: next })
      return
    }
    clearTimeout(debounceRef.current)
    lookAbortRef.current?.abort()
    lookSeqRef.current++
    setLookState({ kind: "idle" })
    setDraft({
      text: next,
      ...(!draft.nameTouched ? { name: "" } : {}),
      ...(!draft.branchTouched ? { branch: "" } : {}),
    })
    setAddError("")
    setActive(-1)
    if (!trimmed) {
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
    }
  }

  // Resolve current existing workspace if `look.there` or live documents say it is already here.
  const foundLook = lookState.kind === "found" ? lookState.look : undefined
  const existingHit = useMemo(() => {
    const id = foundLook?.there?.id
    if (id) {
      const liveProj = projects.find(p => p.id === id)
      return liveProj ? { id: liveProj.id, name: liveProj.name, archived: !!liveProj.archived } : foundLook.there
    }
    if (foundLook?.url) {
      const hit = projectByRepoKey.get(normRepoKey(foundLook.url))
      if (hit) return { id: hit.id, name: hit.name, archived: !!hit.archived }
    }
    return undefined
  }, [foundLook, projects, projectByRepoKey])

  const effectiveName = d.nameTouched ? d.name : (foundLook?.name ?? d.name)
  const detectedBranch = foundLook?.branch ?? "main"
  const branchInput = d.branchTouched ? d.branch : (foundLook ? detectedBranch : d.branch)
  const effectiveBranch = branchInput.trim() || detectedBranch
  const check = useAddBranch(open && owner && !existingHit ? foundLook : undefined, effectiveBranch, DEBOUNCE_MS)
  const seeData = check.preview
  const warning = foundLook?.accessWarning
  const notes = foundLook?.notes?.filter(note => note !== warning)

  const modelsSource = existingWorkspaces.find(p => p.id === d.modelsFrom)
  const chosen = d.servers.filter(workerName)
  const serversSummary = d.rule === "any"
    ? "Any server"
    : d.rule === "only"
      ? (chosen.length ? `Only ${chosen.join(", ")}` : "Only chosen servers")
      : (chosen.length ? `Any but ${chosen.join(", ")}` : "Any server")
  const modelsSummary = modelsSource ? `Same as ${modelsSource.name}` : "Balanced"
  const pushSummary = d.push === "alone" ? "Goes live by itself" : "Ask me first"
  const moreSummary = [effectiveName || undefined, effectiveBranch, serversSummary, modelsSummary, pushSummary].filter(Boolean).join(" · ")

  const canAdd = open && !adding && !!foundLook?.url && !existingHit && check.ready

  const submitAdd = async () => {
    if (!canAdd || !foundLook?.url || !isOpen || draft !== d) return
    setAdding(true)
    setAddError("")
    const payload: Record<string, unknown> = {
      url: foundLook.url,
      ...(effectiveName.trim() ? { name: effectiveName.trim() } : {}),
      branch: effectiveBranch,
      rule: d.rule,
      ...(d.rule !== "any" ? { servers: chosen } : {}),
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
      if (draft !== d || !isOpen) { setAdding(false); return }
      if (!res.ok || !body?.id) {
        setAddError(body?.wrong ?? "Ichor could not add this workspace. Everything you typed is still here.")
        setAdding(false)
        return
      }
      clearDraft()
      setLookState({ kind: "idle" })
      setAdding(false)
      expectProject(body.id)
      closeAdd({ keepHistory: true, restoreFocus: false })
      go(`w/${body.id}/chat`, true)
    } catch {
      if (draft === d && isOpen) setAddError("No connection. Everything you typed is still here. Try again when Ichor reconnects.")
      setAdding(false)
    }
  }

  const openExisting = (id: string) => {
    clearDraft()
    setLookState({ kind: "idle" })
    closeAdd({ keepHistory: true, restoreFocus: false })
    go(`w/${id}/chat`, true)
  }

  const bringBackExisting = (id: string) => {
    if (!order("project", { id, archived: false })) {
      setAddError("No connection. Could not bring this workspace back right now.")
      return
    }
    clearDraft()
    setLookState({ kind: "idle" })
    closeAdd({ keepHistory: true, restoreFocus: false })
    go(`w/${id}/chat`, true)
  }

  if (!owner) return null

  const existingStatus = existingHit ? (existingHit.archived ? "Already in Ichor, archived." : "Already in Ichor.") : ""
  const accessStatus = warning ?? (existingHit ? "" : "Ichor can reach it.")
  const liveAnnouncement = lookState.kind === "looking"
    ? "Looking at the repository."
    : lookState.kind === "found"
      ? [`${lookState.look.name ?? "Repository"} found.`, existingStatus, accessStatus].filter(Boolean).join(" ")
      : lookState.kind === "fault"
        ? lookState.text
        : ""

  const sizeLabel = formatSizeKb(foundLook?.sizeKb)

  const sheetFooter = (
    <div className="add-foot-inner">
      {addError && <p className="add-error" role="alert">{addError}</p>}
      <div className="add-actions">
        <Button kind="quiet" className="add-cancel" onClick={handleClose}>Cancel</Button>
        {existingHit ? (
          existingHit.archived
            ? <Button kind="main" className="add-submit" onClick={() => bringBackExisting(existingHit.id)}>Bring it back</Button>
            : <Button kind="main" className="add-submit" onClick={() => openExisting(existingHit.id)}>Open {existingHit.name}</Button>
        ) : (
          <Button
            kind="main"
            className="add-submit"
            disabled={!canAdd}
            loading={adding}
            tip={!canAdd && !adding ? check.message || "Enter a repository first." : undefined}
            onClick={() => void submitAdd()}
          >
            {adding ? "Adding…" : "Add"}
          </Button>
        )}
      </div>
    </div>
  )

  return <Sheet
    open={open}
    onClose={handleClose}
    title="Add a workspace"
    tone={foundLook && !warning ? "done" : "calm"}
    footer={sheetFooter}
  >
    <style>{addCss}</style>
    <div className="add-field">
      <div className="add-field-head">
        <label htmlFor={inputId}>Repository</label>
        <Tip
          title="Repository address"
          text="Paste any GitHub or Git link, or type owner/name. Never put a key or password in the address."
        />
      </div>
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
      <div className="add-card add-card-found" data-warning={!!warning || undefined} data-state="found">
        <LookLogo look={foundLook} seeLogo={seeData?.logo} fallbackSeed={foundLook.url ?? foundLook.name ?? lookState.query} />
        <div className="add-card-main">
          <div className="add-card-top">
            <b>{effectiveName || foundLook.name || "Workspace"}</b>
            {(existingHit || !warning) && <span className="add-ok">{existingHit ? (existingHit.archived ? "Archived here" : "Already here") : "Ichor can reach it"}</span>}
          </div>
          <div className="add-facts">
            <span>Branch {effectiveBranch}</span>
            {sizeLabel && <span>{sizeLabel}</span>}
            {foundLook.private !== undefined && <span>{foundLook.private ? "Private" : "Public"}</span>}
            {seeData?.files !== undefined && <span>{seeData.files} {seeData.files === 1 ? "file" : "files"}</span>}
          </div>
          {warning && <p className="add-notes">{warning}</p>}
          {foundLook.about && <p className="add-about">{foundLook.about}</p>}
          {!!notes?.length && (
            <ul className="add-notes">
              {notes.map((n, i) => <li key={i}>{n}</li>)}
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
            <Button kind="quiet" size="sm" className="add-retry" onClick={() => void runLook(d.text, true)}>Look again</Button>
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
        <Button kind="quiet" size="sm" onClick={() => void loadRepos()}>Try again</Button>
      </div>
    )}

    {reposState.data?.key && reposState.data.why && !reposState.data.repos.length && (
      <div className="add-repos-err">
        <p className="add-hint">{reposState.data.why}</p>
        <Button kind="quiet" size="sm" onClick={() => void loadRepos()}>Try again</Button>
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

    {reposState.data && (!reposState.data.app || !!d.text.trim() && !visibleRepos.length) && (
      <div className="add-nokey">
        <p className="add-hint">{reposState.data.app ? "Is it not in the list? Let the Ichor app use it." : "The Ichor app at GitHub lists your repositories here."}</p>
        <Button kind="quiet" onClick={() => { closeAdd({ keepHistory: true, restoreFocus: false }); go("settings/github") }}>Open GitHub settings</Button>
      </div>
    )}

    <details className="add-more">
      <summary className="fold-sum">
        <Icon name="down" size={14} />
        <span className="add-more-title">More choices</span>
        <span className="add-more-summary">
          {check.invalid && <span className="add-branch-warning">{check.message}</span>}
          {moreSummary}
        </span>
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
            value={branchInput}
            aria-invalid={check.invalid || undefined}
            aria-describedby={check.message ? branchMessageId : undefined}
            onChange={e => {
              const value = e.target.value
              setAddError("")
              setDraft({ branch: value.trim() ? value : foundLook ? detectedBranch : "", branchTouched: !!value.trim() })
            }}
          />
          {check.message && <span id={branchMessageId} className={check.invalid ? "add-notes" : "add-hint"} role="status">{check.message}</span>}
        </label>
        {check.retry && <Button kind="quiet" onClick={check.retry}>Check branch again</Button>}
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
                  checked={chosen.includes(s.id)}
                  onChange={e => setDraft({
                    servers: e.target.checked
                      ? [...chosen, s.id]
                      : chosen.filter(x => x !== s.id),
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
        <div className="add-choice-field">
          <div className="add-field-head">
            <label htmlFor={pushId}>When a quest is done</label>
            <Tip
              title="When a quest is done"
              text="Ask me first waits for your approval before going live. Goes live by itself pushes to main once the Angel passes."
            />
          </div>
          <select
            id={pushId}
            value={d.push}
            onChange={e => setDraft({ push: e.target.value as Project["push"] })}
          >
            <option value="ask">Ask me first</option>
            <option value="alone">Goes live by itself</option>
          </select>
        </div>
      </div>
    </details>

    <p className="add-new-note">
      A project without a repository is not possible yet.{" "}
      <a href="https://github.com/new" target="_blank" rel="noreferrer">Make one with a README at GitHub</a>, then paste its address here.
    </p>
  </Sheet>
}

// --- First wishes under a new workspace's hello message ---

const WISH_COOLDOWN_MS = 1000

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
  const btnRefs = useRef<(HTMLButtonElement | null)[]>([])
  const cooldownUntilRef = useRef(0)
  const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [cooling, setCooling] = useState(false)

  useEffect(() => () => clearTimeout(cooldownTimerRef.current), [])

  const queuedTexts = useMemo(() => {
    const s = new Set<string>()
    for (const o of outbox) {
      if (o.chat === chat && (!person || o.person === person) && !o.wrong) s.add(o.text.trim())
    }
    return s
  }, [outbox, chat, person])

  const shown = wishes.slice(0, 3)

  const sendWish = (wish: string, index: number) => {
    const key = wish.trim()
    if (!key) return
    const now = Date.now()
    if (now < cooldownUntilRef.current) return
    if (sentTexts?.has(key) || queuedTexts.has(key) || tappedRef.current.has(key)) return
    tappedRef.current.add(key)
    const res = enqueue({ person, chat, target, text: wish, files: [] })
    if (!res.ok) {
      tappedRef.current.delete(key)
      notice(res.note)
      return
    }
    if (document.activeElement === btnRefs.current[index]) {
      for (let step = 1; step < shown.length; step++) {
        const j = (index + step) % shown.length
        const nextKey = shown[j]!.trim()
        if (!nextKey || sentTexts?.has(nextKey) || queuedTexts.has(nextKey) || tappedRef.current.has(nextKey)) continue
        const nextBtn = btnRefs.current[j]
        if (nextBtn && !nextBtn.disabled) {
          nextBtn.focus({ preventScroll: true })
          break
        }
      }
    }
    cooldownUntilRef.current = now + WISH_COOLDOWN_MS
    setCooling(true)
    clearTimeout(cooldownTimerRef.current)
    cooldownTimerRef.current = setTimeout(() => {
      cooldownUntilRef.current = 0
      setCooling(false)
    }, WISH_COOLDOWN_MS)
  }

  return <div className="first-wishes" role="group" aria-label="First wishes">
    {shown.map((wish, i) => {
      const key = wish.trim()
      const sent = Boolean(sentTexts?.has(key) || queuedTexts.has(key))
      const paused = !sent && cooling
      return <button
        ref={el => { btnRefs.current[i] = el }}
        key={`${i}:${key}`}
        type="button"
        className="wish-btn"
        disabled={sent}
        aria-disabled={paused || undefined}
        data-sent={sent || undefined}
        onClick={() => sendWish(wish, i)}
      >
        <span className="wish-text">{wish}</span>
        {sent && <span className="wish-sent">Sent</span>}
      </button>
    })}
  </div>
}
