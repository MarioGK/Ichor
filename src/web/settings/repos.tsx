/** Manage additional repositories on a multi-repo workspace. */
import { useState } from "react"
import type { Project, ProjectRepo } from "../../types.ts"
import { MAX_EXTRA_REPOS, repoNameFromUrl } from "../../repos.ts"
import { Button, Tag } from "../game/kit.tsx"
import { change } from "../live.ts"
import { Own } from "./row.tsx"
import type { Named } from "./tab.ts"
import "./repos.css"

const shortUrl = (url: string) => url.replace(/^(https:\/\/|ssh:\/\/|git@)/, "").replace(/\.git$/, "")

export function ReposSection({ p, s }: { p: Project; s: Named }) {
  const repos = p.repos ?? []
  const [adding, setAdding] = useState(false)
  const [url, setUrl] = useState("")
  const [branch, setBranch] = useState("main")
  const [name, setName] = useState("")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const [removing, setRemoving] = useState<string | null>(null)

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

  async function onAdd() {
    const cleanUrl = url.trim()
    if (!cleanUrl) { setErr("Give the address of a Git repository."); return }
    const cleanBranch = branch.trim() || "main"
    const cleanName = name.trim() || repoNameFromUrl(cleanUrl) || "repo"
    const next: ProjectRepo[] = [...repos, { id: "", name: cleanName, url: cleanUrl, branch: cleanBranch }]
    if (await saveList(next)) {
      setUrl("")
      setBranch("main")
      setName("")
      setAdding(false)
    }
  }

  async function onRemove(id: string) {
    const next = repos.filter(r => r.id !== id)
    if (await saveList(next)) setRemoving(null)
  }

  return (
    <Own s={s}>
      <div className="st-repos">
        {repos.length > 0 && (
          <div className="st-repo-list">
            {repos.map(r => (
              <div className="st-repo-item" key={r.id}>
                <div className="st-repo-head">
                  <span className="st-repo-name">{r.name}</span>
                  <Tag>{r.branch}</Tag>
                </div>
                <p className="st-repo-url">{shortUrl(r.url)}</p>
                {removing === r.id ? (
                  <div className="st-note" data-bad="" role="alert">
                    <p>Remove {r.name} from {p.name}? Existing git history is untouched.</p>
                    <div className="st-repo-actions">
                      <Button kind="main" size="sm" disabled={busy} onClick={() => void onRemove(r.id)}>Remove</Button>
                      <Button size="sm" disabled={busy} onClick={() => setRemoving(null)}>Cancel</Button>
                    </div>
                  </div>
                ) : (
                  <div className="st-repo-actions">
                    <Button size="sm" disabled={busy} onClick={() => setRemoving(r.id)}>Remove</Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        {adding ? (
          <div className="st-repo-form">
            <input
              type="url"
              aria-label="Repository URL"
              placeholder="https://github.com/owner/repo"
              value={url}
              onChange={e => setUrl(e.target.value)}
            />
            <input
              type="text"
              aria-label="Main branch"
              placeholder="main"
              value={branch}
              onChange={e => setBranch(e.target.value)}
            />
            <input
              type="text"
              aria-label="Repository label (optional)"
              placeholder="Label (optional)"
              value={name}
              onChange={e => setName(e.target.value)}
            />
            <div className="st-repo-actions">
              <Button kind="main" size="sm" disabled={busy} onClick={() => void onAdd()}>Add repository</Button>
              <Button size="sm" disabled={busy} onClick={() => { setAdding(false); setErr("") }}>Cancel</Button>
            </div>
          </div>
        ) : (
          repos.length < MAX_EXTRA_REPOS && (
            <div className="st-repo-actions">
              <Button size="sm" disabled={busy} onClick={() => { setAdding(true); setErr("") }}>Add repository</Button>
            </div>
          )
        )}
        {err && <p className="st-note" data-bad="" role="alert">{err}</p>}
      </div>
    </Own>
  )
}
