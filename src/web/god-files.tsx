import { useEffect, useRef, useState } from "react"
import type { LocalResult } from "../local-files.ts"
import type { Project } from "../types.ts"
import { Button, Empty, Field, Plate } from "./game/kit.tsx"
import { Icon } from "./icons.tsx"
import { holds } from "./live.ts"
import { requestLocal } from "./local-files.ts"
import css from "./god-files.css" with { type: "text" }

type Edit = { text: string; saved: string; base: string }
type History = NonNullable<LocalResult["history"]>
type WorkspaceFiles = { files: string[]; loaded: boolean; edits: Map<string, Edit>; active: string }
const caches = new Map<string, WorkspaceFiles>()
const instructions = "INSTRUCTIONS.md"

// Do not let a live update reload the page with a draft in this or another God.
holds.add(() => {
  for (const cache of caches.values()) {
    for (const edit of cache.edits.values()) if (!edit.base || edit.saved !== edit.text) return true
  }
  return false
})

function stateFor(id: string): WorkspaceFiles {
  let state = caches.get(id)
  if (!state) {
    state = { files: [], loaded: false, edits: new Map(), active: "" }
    caches.set(id, state)
  }
  return state
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "The repository could not be reached."
}

type Tree = { files: { path: string; name: string }[]; folders: Map<string, Tree> }
function folders(paths: string[]): Tree {
  const root: Tree = { files: [], folders: new Map() }
  for (const path of paths) {
    let branch = root
    const parts = path.split("/")
    const depth = Math.min(parts.length - 1, 6)
    for (const segment of parts.slice(0, depth)) {
      if (!branch.folders.has(segment)) branch.folders.set(segment, { files: [], folders: new Map() })
      branch = branch.folders.get(segment)!
    }
    branch.files.push({ path, name: parts.slice(depth).join("/") })
  }
  // Show delivered quests in descending number order, including across 9/10 and 99/100.
  root.folders.get("plans")?.files.sort((a, b) => (parseInt(b.name, 10) || 0) - (parseInt(a.name, 10) || 0))
  return root
}

function FileTree({ tree, active, select, edits, filtering, prefix = "" }: {
  tree: Tree; active: string; select: (path: string) => void; edits: Map<string, Edit>; filtering: boolean; prefix?: string
}) {
  return <ul className="god-file-tree">
    {tree.files.map(({ path, name }) => {
      const edit = edits.get(path)
      const changed = edit && (!edit.base || edit.saved !== edit.text)
      return <li key={path}><Button className="god-file-link" size="sm" full data-file={path}
        aria-current={active === path ? "true" : undefined} icon={<Icon name="file" size={16} />}
        onClick={() => select(path)}>
        {name}{changed && <small>Draft</small>}
      </Button></li>
    })}
    {[...tree.folders].map(([name, node]) => <li key={name}><details open={(!prefix && name === "plans") || filtering || active.startsWith(prefix + name + "/") || undefined}>
      <summary><Icon name="down" size={14} /><span>{name} <small>({node.files.length + node.folders.size})</small></span></summary>
      <FileTree tree={node} active={active} select={select} edits={edits} filtering={filtering} prefix={prefix + name + "/"} />
    </details></li>)}
  </ul>
}

type Props = { project: Project; projects: Project[]; onProject: (id: string) => void; connected: boolean }
export function GodFiles(props: Props) {
  return <Repository key={props.project.id} {...props} />
}

function Repository({ project, projects, onProject, connected }: Props) {
  const cache = stateFor(project.id)
  const [files, setFiles] = useState(cache.files)
  const [active, setActive] = useState(cache.active)
  const [editor, setEditor] = useState(!!cache.active)
  const [filter, setFilter] = useState("")
  const [create, setCreate] = useState(false)
  const [path, setPath] = useState("")
  const [, setRevision] = useState(0)
  const [loadError, setLoadError] = useState("")
  const [issue, setIssue] = useState("")
  const [status, setStatus] = useState("")
  const [saving, setSaving] = useState(false)
  const [history, setHistory] = useState<History | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [old, setOld] = useState<{ commit: string; text: string } | null>(null)
  const [compare, setCompare] = useState<{ text: string; base: string } | null>(null)
  const [refresh, setRefresh] = useState(0)
  const request = useRef(0)
  const headline = useRef<HTMLHeadingElement>(null)
  const browserHeading = useRef<HTMLHeadingElement>(null)
  const edit = cache.edits.get(active)
  const dirty = edit && (!edit.base || edit.saved !== edit.text)
  const max = active === instructions ? 1500 : undefined
  const tooLong = !!edit && max !== undefined && edit.text.length > max

  useEffect(() => {
    if (!connected) return
    let current = true
    setLoadError("")
    void requestLocal(project.id, { op: "list" }).then(result => {
      if (!current) return
      cache.files = result.files ?? []
      cache.loaded = true
      setFiles(cache.files)
    }, error => { if (current) setLoadError(errorText(error)) })
    return () => { current = false }
  }, [cache, connected, project.id, refresh])

  function patch(file: string, next: Edit) {
    cache.edits.set(file, next)
    setRevision(value => value + 1)
  }

  function choose(file: string) {
    request.current++
    setActive(file)
    cache.active = file
    setEditor(true)
    setHistory(null)
    setHistoryOpen(false)
    setOld(null)
    setCompare(null)
    setIssue("")
    setStatus("")
    setCreate(false)
    requestAnimationFrame(() => headline.current?.focus({ preventScroll: true }))
  }

  useEffect(() => {
    const previous = cache.edits.get(active)
    if (!active || !connected || (previous && (!previous.base || previous.saved !== previous.text))) return
    let current = true
    setIssue("")
    void requestLocal(project.id, { op: "read", path: active }).then(result => {
      if (!current || previous !== cache.edits.get(active)) return
      const text = result.text ?? ""
      cache.edits.set(active, { text, saved: text, base: result.base ?? "" })
      setRevision(value => value + 1)
    }, error => { if (current) setIssue(errorText(error)) })
    return () => { current = false }
  }, [active, cache, connected, project.id, refresh])

  function newFile(name: string) {
    if (!files.includes(name) && !cache.edits.has(name)) patch(name, { text: "", saved: "", base: "" })
    setPath("")
    choose(name)
  }

  function discard() {
    cache.edits.delete(active)
    cache.active = ""
    request.current++
    setActive("")
    setEditor(false)
    setStatus("")
    setIssue("")
    setCompare(null)
    requestAnimationFrame(() => browserHeading.current?.focus({ preventScroll: true }))
  }

  async function save() {
    if (!connected || !edit || !dirty || tooLong || saving) return
    const serial = request.current
    setSaving(true)
    setIssue("")
    setStatus("")
    setCompare(null)
    try {
      const result = await requestLocal(project.id, { op: "save", path: active, text: edit.text, base: edit.base })
      if (!result.base) throw new Error("Git did not confirm the saved version. Check the current version before you retry.")
      patch(active, { text: cache.edits.get(active)?.text ?? edit.text, saved: edit.text, base: result.base })
      if (!cache.files.includes(active)) {
        cache.files = [...cache.files, active].sort()
        setFiles(cache.files)
      }
      if (serial === request.current) {
        setHistory(null)
        setHistoryOpen(false)
        setStatus(result.commit ? "Saved in " + result.commit.slice(0, 7) : "Saved")
      }
    } catch (error) {
      if (serial === request.current) setIssue(errorText(error))
    } finally { setSaving(false) }
  }

  async function savedVersion() {
    const serial = request.current
    try {
      const result = await requestLocal(project.id, { op: "read", path: active })
      if (serial === request.current) setCompare({ text: result.text ?? "", base: result.base ?? "" })
    } catch (error) {
      if (serial === request.current) setIssue(errorText(error))
    }
  }

  async function readHistory() {
    if (!connected || history) return
    const serial = request.current
    try {
      const result = await requestLocal(project.id, { op: "history", path: active })
      if (serial === request.current) setHistory(result.history ?? [])
    } catch (error) {
      if (serial === request.current) setIssue(errorText(error))
    }
  }

  async function viewVersion(commit: string) {
    const serial = ++request.current
    try {
      const result = await requestLocal(project.id, { op: "read", path: active, commit })
      if (serial === request.current) setOld({ commit, text: result.text ?? "" })
    } catch (error) {
      if (serial === request.current) setIssue(errorText(error))
    }
  }

  const visible = [...new Set([...files, ...cache.edits.keys()])].sort().filter(file => file.toLowerCase().includes(filter.trim().toLowerCase()))

  return <section className="god-files" aria-label="God files" data-editor={editor || undefined}>
    <style>{css}</style>
    <header className="god-files-head">
      <Field label="God"><select value={project.id} onChange={event => onProject(event.currentTarget.value)}>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></Field>
      <small><Icon name="file" size={16} /> Local Git repository</small>
    </header>
    {!connected && <p className="god-files-notice" role="status">Offline. Reconnect to load files or save your draft.</p>}
    <div className="god-files-grid">
      <aside className="god-files-browser" aria-label="Repository files">
        <div className="god-files-list-head">
          <h2 ref={browserHeading} tabIndex={-1}>Files</h2>
          <Button size="sm" icon={<Icon name="plus" size={16} />} onClick={() => setCreate(value => !value)} aria-expanded={create}>New file</Button>
        </div>
        {create && <form className="god-file-new" onSubmit={event => {
          event.preventDefault()
          const name = path.trim()
          if (!name) return
          newFile(name)
        }}>
          <Field label="File path" hint="Use / for folders or INSTRUCTIONS.md for this God’s instructions."><input value={path} maxLength={240} required
            placeholder="INSTRUCTIONS.md" onChange={event => setPath(event.currentTarget.value)} /></Field>
          <Button size="sm" kind="main" type="submit">Create draft</Button>
        </form>}
        {!create && cache.loaded && !files.includes(instructions) && !cache.edits.has(instructions) &&
          <Button size="sm" className="god-file-instructions" icon={<Icon name="file" size={16} />}
            onClick={() => newFile(instructions)}>Add God instructions</Button>}
        <Field label="Find a file"><input type="search" value={filter} onChange={event => setFilter(event.currentTarget.value)} /></Field>
        {loadError ? <div className="god-files-notice" role="alert">{loadError} <Button size="sm" onClick={() => setRefresh(n => n + 1)}>Try again</Button></div> : null}
        {visible.length ? <div className="god-file-tree-scroll"><FileTree tree={folders(visible)} active={active} select={choose} edits={cache.edits} filtering={!!filter.trim()} /></div> :
          cache.loaded ? <Empty title={filter.trim() ? "No matching files" : "No files yet"} /> :
            connected && !loadError ? <p role="status">Loading files…</p> : null}
      </aside>
      <Plate className="god-files-work" tone="calm">
        {!active ? <Empty title="Open a file to edit it" /> : <>
          <div className="god-file-editor-head">
            <Button className="god-file-back" size="sm" icon={<Icon name="back" size={16} />} onClick={() => {
              setEditor(false)
              requestAnimationFrame(() => browserHeading.current?.focus({ preventScroll: true }))
            }}>Files</Button>
            <h2 ref={headline} tabIndex={-1}>{active}</h2>
            {dirty && <span className="god-file-dirty">Unsaved</span>}
            <Button className="god-file-save" size="sm" kind="main" loading={saving}
              disabled={!dirty || !connected || tooLong} onClick={() => void save()}>Save to Git</Button>
          </div>
          {active === instructions && <p className="god-files-instruction">Applies to your messages to this God. {edit && <span>{edit.text.length}/1500 characters</span>}</p>}
          {issue && <p className="god-files-notice" role="alert">{issue}</p>}
          {status && <p className="god-file-saved" role="status">{status}</p>}
          {edit ? <>
            <Field label="File contents"><textarea rows={14} value={edit.text} spellCheck={false} readOnly={saving}
              onChange={event => {
                patch(active, { ...edit, text: event.currentTarget.value })
                setStatus("")
              }}
              onKeyDown={event => {
                if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                  event.preventDefault()
                  void save()
                }
              }} /></Field>
            {dirty && issue && <Button size="sm" disabled={!connected} onClick={() => void savedVersion()}>Show saved version</Button>}
            {dirty && <Button size="sm" className="god-file-discard" disabled={saving} asksFirst={!!edit.text || !!edit.base}
              confirmLabel="Discard this draft?" onClick={discard}>Discard draft</Button>}
            {compare && <div className="god-file-version">
              <strong>Current saved version</strong>
              <pre>{compare.text}</pre>
              <Button size="sm" kind="danger" confirmLabel="Use draft on next save?"
                onClick={() => {
                  patch(active, { ...edit, base: compare.base, saved: compare.text })
                  setCompare(null)
                  setIssue("")
                  setStatus("Draft kept. Review it before saving over the current version.")
                }}>Keep draft for next save</Button>
            </div>}
          </> : issue ? <Button size="sm" disabled={!connected} onClick={() => setRefresh(n => n + 1)}>Try again</Button>
            : connected ? <p role="status">Loading file…</p> : null}
          {edit?.base && <details className="god-file-history" open={historyOpen}
            onToggle={event => { setHistoryOpen(event.currentTarget.open); if (event.currentTarget.open) void readHistory() }}>
            <summary className="fold-sum"><Icon name="down" size={14} />Git history</summary>
            {history === null ? <p>{connected ? "Loading history…" : "Reconnect to load history."}</p> : history.length === 0 ? <p>No commits for this file.</p> :
              <ul>{history.map(entry => <li key={entry.commit}>
                <Button size="sm" disabled={!connected} onClick={() => void viewVersion(entry.commit)} title={entry.commit}>{entry.commit.slice(0, 7)}</Button>
                <span>{entry.message}<small>{new Date(entry.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</small></span>
              </li>)}</ul>}
            {old && <div className="god-file-version"><strong>Version {old.commit.slice(0, 7)}</strong><pre>{old.text}</pre></div>}
          </details>}
        </>}
      </Plate>
    </div>
  </section>
}
