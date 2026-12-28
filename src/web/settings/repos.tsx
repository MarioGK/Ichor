/** Manage all repositories on a multi-repo workspace (primary overview, GitHub picker, add/edit/remove). */
import { useEffect, useMemo, useRef, useState } from "react"
import type { Project, ProjectRepo } from "../../types.ts"
import { MAX_EXTRA_REPOS, normalizeRepoUrl, primaryRepo, projectRepos, repoNameFromUrl } from "../../repos.ts"
import { Button, pushToast, Tag } from "../game/kit.tsx"
import { copyRepoText, repoBrowseUrl, safeLiveUrl, shortRepoUrl } from "../game/repo-ui.ts"
import { Icon } from "../icons.tsx"
import { change } from "../live.ts"
import { Own } from "./row.tsx"
import type { Named } from "./tab.ts"
import "./repos.css"

type PickRepo = {
  name: string
  url: string
  branch: string
  private?: boolean
  about?: string
}

type PickerState = {
  loading: boolean
  available: boolean
  repos: PickRepo[]
}

const MAX_PICK_ROWS = 8

export function ReposSection({ p, s }: { p: Project; s: Named }) {
  const repos = p.repos ?? []
  const allRepos = useMemo(() => projectRepos(p), [p.url, p.branch, p.live, p.name, p.repos])
  const mainRepo = useMemo(() => primaryRepo(p), [p.url, p.branch, p.live, p.name])
  const existingKeys = useMemo(
    () => new Set(allRepos.map(r => normalizeRepoUrl(r.url)).filter(Boolean)),
    [allRepos],
  )

  const [adding, setAdding] = useState(false)
  const [url, setUrl] = useState("")
  const [branch, setBranch] = useState("main")
  const [name, setName] = useState("")
  const [live, setLive] = useState("")
  const [looking, setLooking] = useState(false)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editUrl, setEditUrl] = useState("")
  const [editBranch, setEditBranch] = useState("main")
  const [editName, setEditName] = useState("")
  const [editLive, setEditLive] = useState("")

  const [pickQuery, setPickQuery] = useState("")
  const [picker, setPicker] = useState<PickerState>({ loading: false, available: false, repos: [] })
  const fetchedPickerRef = useRef(false)

  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const [removing, setRemoving] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
  }, [])

  // Lazily fetch GitHub App repositories only when the owner opens "Add repository".
  useEffect(() => {
    if (!adding || fetchedPickerRef.current) return
    fetchedPickerRef.current = true
    const ac = new AbortController()
    setPicker(prev => ({ ...prev, loading: true }))
    fetch("/add/repos", { signal: ac.signal })
      .then(async res => {
        if (ac.signal.aborted) return
        const body = await res.json().catch(() => null) as { key?: boolean; repos?: PickRepo[] } | null
        if (!res.ok || !body?.key || !Array.isArray(body.repos)) {
          setPicker({ loading: false, available: false, repos: [] })
          return
        }
        setPicker({ loading: false, available: true, repos: body.repos })
      })
      .catch(() => {
        if (!ac.signal.aborted) setPicker({ loading: false, available: false, repos: [] })
      })
    return () => ac.abort()
  }, [adding])

  const filteredPick = useMemo(() => {
    if (!picker.available || !picker.repos.length) return [] as PickRepo[]
    const q = pickQuery.trim().toLowerCase()
    const matches = !q
      ? picker.repos
      : picker.repos.filter(r =>
          r.name.toLowerCase().includes(q)
          || r.url.toLowerCase().includes(q)
          || (r.about?.toLowerCase().includes(q) ?? false),
        )
    return matches.slice(0, MAX_PICK_ROWS)
  }, [picker, pickQuery])

  async function saveList(next: ProjectRepo[]) {
    setBusy(true)
    setErr("")
    try {
      const res = await change("project", { id: p.id, repos: next })
      if (!res.ok) {
        setErr(res.why || "Could not save repositories.")
        return false
      }
      return true
    } finally {
      setBusy(false)
    }
  }

  async function onCopy(key: string, value: string, label: string) {
    const ok = await copyRepoText(value)
    if (!ok) return
    setCopiedKey(key)
    pushToast(`Copied ${label} URL`, { tone: "calm" })
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopiedKey(null), 1600)
  }

  async function onDetectBranch() {
    const cleanUrl = url.trim()
    if (!cleanUrl) return
    setLooking(true)
    setErr("")
    try {
      const res = await fetch("/add/look", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: cleanUrl }),
      })
      const body = await res.json().catch(() => null) as { ok?: boolean; url?: string; branch?: string; name?: string; fault?: { text?: string } } | null
      if (!res.ok || !body?.ok) {
        setErr(body?.fault?.text ?? "Could not inspect this repository right now.")
        return
      }
      if (body.url) setUrl(body.url)
      if (body.branch) setBranch(body.branch)
      if (!name.trim() && body.name) setName(body.name)
      pushToast(`Found branch ${body.branch ?? "main"}`, { tone: "calm" })
    } catch {
      setErr("Could not reach Ichor to inspect this repository.")
    } finally {
      setLooking(false)
    }
  }

  async function onAdd() {
    const cleanUrl = url.trim()
    if (!cleanUrl) { setErr("Give the address of a Git repository."); return }
    if (existingKeys.has(normalizeRepoUrl(cleanUrl))) {
      setErr("That repository is already attached to this workspace.")
      return
    }
    const cleanBranch = branch.trim() || "main"
    const cleanName = name.trim() || repoNameFromUrl(cleanUrl) || "repo"
    const cleanLive = live.trim()
    const next: ProjectRepo[] = [
      ...repos,
      {
        id: "",
        name: cleanName,
        url: cleanUrl,
        branch: cleanBranch,
        ...(cleanLive ? { live: cleanLive } : {}),
      },
    ]
    if (await saveList(next)) {
      setUrl("")
      setBranch("main")
      setName("")
      setLive("")
      setPickQuery("")
      setAdding(false)
      pushToast(`Added ${cleanName}`, { tone: "done" })
    }
  }

  function startEdit(r: ProjectRepo) {
    setRemoving(null)
    setAdding(false)
    setErr("")
    setEditingId(r.id)
    setEditUrl(r.url)
    setEditBranch(r.branch)
    setEditName(r.name)
    setEditLive(r.live ?? "")
  }

  async function onSaveEdit(id: string) {
    const cleanUrl = editUrl.trim()
    if (!cleanUrl) { setErr("Give the address of a Git repository."); return }
    const cleanBranch = editBranch.trim() || "main"
    const cleanName = editName.trim() || repoNameFromUrl(cleanUrl) || "repo"
    const cleanLive = editLive.trim()
    const next: ProjectRepo[] = repos.map(r => r.id !== id ? r : {
      id: r.id,
      name: cleanName,
      url: cleanUrl,
      branch: cleanBranch,
      ...(cleanLive ? { live: cleanLive } : {}),
    })
    if (await saveList(next)) {
      setEditingId(null)
      pushToast(`Saved ${cleanName}`, { tone: "done" })
    }
  }

  async function onRemove(id: string, label: string) {
    const next = repos.filter(r => r.id !== id)
    if (await saveList(next)) {
      setRemoving(null)
      if (editingId === id) setEditingId(null)
      pushToast(`Removed ${label}`, { tone: "calm" })
    }
  }

  const primaryBrowse = repoBrowseUrl(mainRepo.url)
  const primaryLive = safeLiveUrl(mainRepo.live)

  return (
    <Own s={s}>
      <div className="st-repos" data-repo-count={allRepos.length}>
        <div className="st-repos-summary">
          <span className="st-repos-count">
            <Icon name="repo" size={14} />
            <span>{allRepos.length} {allRepos.length === 1 ? "repository" : "repositories"} connected</span>
          </span>
          {allRepos.length > 1 && (
            <span className="st-repos-cap gk-num">{repos.length}/{MAX_EXTRA_REPOS} extra</span>
          )}
        </div>

        <div className="st-repo-list" role="list" aria-label="Workspace repositories">
          {mainRepo.url && (
            <div className="st-repo-item" data-primary="true" role="listitem">
              <div className="st-repo-head">
                <div className="st-repo-id">
                  <span className="st-repo-name">{mainRepo.name}</span>
                  <Tag tone="calm">Primary</Tag>
                  <Tag tone="calm"><Icon name="branch" size={11} /> {mainRepo.branch}</Tag>
                </div>
                <div className="st-repo-quick">
                  <Button
                    kind="quiet"
                    size="sm"
                    aria-label={`Copy ${mainRepo.name} URL`}
                    icon={<Icon name={copiedKey === "primary" ? "check" : "copy"} size={14} />}
                    onClick={() => void onCopy("primary", mainRepo.url, mainRepo.name)}
                  >
                    {copiedKey === "primary" ? "Copied" : "Copy"}
                  </Button>
                  {primaryBrowse && (
                    <a
                      className="st-repo-ext"
                      href={primaryBrowse}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`Open ${mainRepo.name} in a new tab`}
                    >
                      <Icon name="out" size={14} />
                      <span>Open</span>
                    </a>
                  )}
                </div>
              </div>
              <p className="st-repo-url">{shortRepoUrl(mainRepo.url)}</p>
              {primaryLive && (
                <p className="st-repo-live">
                  <span>Live:</span>{" "}
                  <a href={primaryLive} target="_blank" rel="noreferrer">{primaryLive.replace(/^https?:\/\//i, "")}</a>
                </p>
              )}
            </div>
          )}

          {repos.map(r => {
            const browse = repoBrowseUrl(r.url)
            const liveHref = safeLiveUrl(r.live)
            const isEditing = editingId === r.id
            const isRemoving = removing === r.id

            return (
              <div className="st-repo-item" data-repo-id={r.id} key={r.id} role="listitem">
                {isEditing ? (
                  <div className="st-repo-edit">
                    <div className="st-repo-field">
                      <label htmlFor={`repo-edit-name-${r.id}`}>Label</label>
                      <input
                        id={`repo-edit-name-${r.id}`}
                        type="text"
                        aria-label="Edit repository label"
                        placeholder="Label"
                        value={editName}
                        onChange={e => setEditName(e.target.value)}
                      />
                    </div>
                    <div className="st-repo-field">
                      <label htmlFor={`repo-edit-url-${r.id}`}>Repository URL</label>
                      <input
                        id={`repo-edit-url-${r.id}`}
                        type="text"
                        inputMode="url"
                        aria-label="Edit repository URL"
                        placeholder="https://github.com/owner/repo"
                        value={editUrl}
                        onChange={e => setEditUrl(e.target.value)}
                      />
                    </div>
                    <div className="st-repo-pair">
                      <div className="st-repo-field">
                        <label htmlFor={`repo-edit-branch-${r.id}`}>Main branch</label>
                        <input
                          id={`repo-edit-branch-${r.id}`}
                          type="text"
                          aria-label="Edit main branch"
                          placeholder="main"
                          value={editBranch}
                          onChange={e => setEditBranch(e.target.value)}
                        />
                      </div>
                      <div className="st-repo-field">
                        <label htmlFor={`repo-edit-live-${r.id}`}>Live address (optional)</label>
                        <input
                          id={`repo-edit-live-${r.id}`}
                          type="url"
                          aria-label="Edit live address (optional)"
                          placeholder="https://example.com"
                          value={editLive}
                          onChange={e => setEditLive(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="st-repo-actions">
                      <Button kind="main" size="sm" disabled={busy} onClick={() => void onSaveEdit(r.id)}>Save</Button>
                      <Button kind="quiet" size="sm" disabled={busy} onClick={() => { setEditingId(null); setErr("") }}>Cancel</Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="st-repo-head">
                      <div className="st-repo-id">
                        <span className="st-repo-name">{r.name}</span>
                        <Tag tone="calm"><Icon name="branch" size={11} /> {r.branch}</Tag>
                      </div>
                      <div className="st-repo-quick">
                        <Button
                          kind="quiet"
                          size="sm"
                          aria-label={`Copy ${r.name} URL`}
                          icon={<Icon name={copiedKey === r.id ? "check" : "copy"} size={14} />}
                          onClick={() => void onCopy(r.id, r.url, r.name)}
                        >
                          {copiedKey === r.id ? "Copied" : "Copy"}
                        </Button>
                        {browse && (
                          <a
                            className="st-repo-ext"
                            href={browse}
                            target="_blank"
                            rel="noreferrer"
                            aria-label={`Open ${r.name} in a new tab`}
                          >
                            <Icon name="out" size={14} />
                            <span>Open</span>
                          </a>
                        )}
                      </div>
                    </div>
                    <p className="st-repo-url">{shortRepoUrl(r.url)}</p>
                    {liveHref && (
                      <p className="st-repo-live">
                        <span>Live:</span>{" "}
                        <a href={liveHref} target="_blank" rel="noreferrer">{liveHref.replace(/^https?:\/\//i, "")}</a>
                      </p>
                    )}
                    {isRemoving ? (
                      <div className="st-note" data-bad="" role="alert">
                        <p>Remove {r.name} from {p.name}? Existing git history is untouched.</p>
                        <div className="st-repo-actions">
                          <Button kind="main" size="sm" disabled={busy} onClick={() => void onRemove(r.id, r.name)}>Remove</Button>
                          <Button size="sm" disabled={busy} onClick={() => setRemoving(null)}>Cancel</Button>
                        </div>
                      </div>
                    ) : (
                      <div className="st-repo-actions">
                        <Button kind="quiet" size="sm" disabled={busy} icon={<Icon name="edit" size={13} />} onClick={() => startEdit(r)}>Edit</Button>
                        <Button kind="quiet" size="sm" disabled={busy} onClick={() => { setEditingId(null); setRemoving(r.id) }}>Remove</Button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )
          })}
        </div>

        {adding ? (
          <div className="st-repo-form">
            {picker.loading && (
              <p className="st-repo-hint">Loading your GitHub repositories…</p>
            )}
            {picker.available && picker.repos.length > 0 && (
              <div className="st-repo-picker">
                <div className="st-repo-field">
                  <label htmlFor={`repo-pick-search-${p.id}`}>Choose from GitHub</label>
                  <input
                    id={`repo-pick-search-${p.id}`}
                    type="search"
                    aria-label="Search GitHub repositories"
                    placeholder="Filter your GitHub repositories…"
                    value={pickQuery}
                    onChange={e => setPickQuery(e.target.value)}
                  />
                </div>
                {filteredPick.length > 0 ? (
                  <div className="st-repo-pick-list" role="list" aria-label="GitHub repositories">
                    {filteredPick.map(item => {
                      const already = existingKeys.has(normalizeRepoUrl(item.url))
                      return (
                        <button
                          key={item.url}
                          type="button"
                          className="st-repo-pick-row"
                          disabled={already || busy}
                          onClick={() => {
                            setUrl(item.url)
                            setBranch(item.branch || "main")
                            setName(repoNameFromUrl(item.url) || item.name)
                            setErr("")
                          }}
                        >
                          <span className="st-repo-pick-main">
                            <span className="st-repo-pick-name">{item.name}</span>
                            {item.about && <span className="st-repo-pick-about">{item.about}</span>}
                          </span>
                          <span className="st-repo-pick-meta">
                            {already ? <Tag tone="done">Added</Tag> : <Tag tone="calm">{item.branch || "main"}</Tag>}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                ) : (
                  <p className="st-repo-hint">No GitHub repositories match “{pickQuery.trim()}”.</p>
                )}
              </div>
            )}

            <div className="st-repo-field">
              <label htmlFor={`repo-add-url-${p.id}`}>Repository URL</label>
              <input
                id={`repo-add-url-${p.id}`}
                type="text"
                inputMode="url"
                aria-label="Repository URL"
                placeholder="https://github.com/owner/repo"
                value={url}
                onChange={e => setUrl(e.target.value)}
              />
            </div>
            <div className="st-repo-pair">
              <div className="st-repo-field">
                <label htmlFor={`repo-add-branch-${p.id}`}>Main branch</label>
                <input
                  id={`repo-add-branch-${p.id}`}
                  type="text"
                  aria-label="Main branch"
                  placeholder="main"
                  value={branch}
                  onChange={e => setBranch(e.target.value)}
                />
              </div>
              <div className="st-repo-field">
                <label htmlFor={`repo-add-name-${p.id}`}>Label (optional)</label>
                <input
                  id={`repo-add-name-${p.id}`}
                  type="text"
                  aria-label="Repository label (optional)"
                  placeholder="Label (optional)"
                  value={name}
                  onChange={e => setName(e.target.value)}
                />
              </div>
            </div>
            <div className="st-repo-field">
              <label htmlFor={`repo-add-live-${p.id}`}>Live address (optional)</label>
              <input
                id={`repo-add-live-${p.id}`}
                type="url"
                aria-label="Live address (optional)"
                placeholder="https://example.com"
                value={live}
                onChange={e => setLive(e.target.value)}
              />
            </div>
            <div className="st-repo-actions">
              <Button kind="main" size="sm" disabled={busy} onClick={() => void onAdd()}>Add repository</Button>
              {url.trim() && (
                <Button kind="quiet" size="sm" disabled={busy || looking} onClick={() => void onDetectBranch()}>
                  {looking ? "Checking…" : "Detect branch"}
                </Button>
              )}
              <Button size="sm" disabled={busy} onClick={() => { setAdding(false); setErr("") }}>Cancel</Button>
            </div>
          </div>
        ) : (
          repos.length < MAX_EXTRA_REPOS && (
            <div className="st-repo-actions">
              <Button size="sm" disabled={busy} icon={<Icon name="plus" size={14} />} onClick={() => { setEditingId(null); setRemoving(null); setAdding(true); setErr("") }}>Add repository</Button>
            </div>
          )
        )}
        {err && <p className="st-note" data-bad="" role="alert">{err}</p>}
      </div>
    </Own>
  )
}
