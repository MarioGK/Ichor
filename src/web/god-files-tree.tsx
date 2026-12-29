import { memo, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { Button, Empty, Field } from "./game/kit.tsx"
import { Icon } from "./icons.tsx"
import { instructions, opened, type WorkspaceFiles } from "./god-files-model.ts"

type Branch = { files: { path: string; name: string }[]; folders: Map<string, Branch> }
function folders(paths: string[]) {
  const root: Branch = { files: [], folders: new Map() }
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

function matches(paths: string[], query: string) {
  const words = query.trim().toLowerCase().split(/\s+/)
  const score = (path: string) => {
    const key = path.toLowerCase(), name = key.slice(key.lastIndexOf("/") + 1)
    if (name === query.toLowerCase()) return 0
    if (words.every(word => name.includes(word))) return 1
    if (words.every(word => key.includes(word))) return 2
    let index = 0
    for (const ch of words.join("")) {
      index = key.indexOf(ch, index) + 1
      if (!index) return -1
    }
    return 3
  }
  return paths.map(path => ({ path, score: score(path) })).filter(item => item.score >= 0)
    .sort((a, b) => a.score - b.score || a.path.length - b.path.length).map(item => ({ path: item.path, name: item.path }))
}

type TreeProps = {
  cache: WorkspaceFiles
  choose: (path: string) => void
  tree: Branch
  prefix?: string
  toggle: (path: string) => void
}

const FileRow = memo(function FileRow({ path, name, active, draft, choose }: {
  path: string; name: string; active: boolean; draft: boolean; choose: (path: string) => void
}) {
  return <li><Button className="god-file-link" size="sm" full data-file={path} title={path}
    aria-current={active ? "true" : undefined} icon={<Icon name="file" size={16} />}
    onClick={() => choose(path)}>
    {name}{draft && <small>Draft</small>}
  </Button></li>
})

function FileTree({ cache, choose, tree, prefix = "", toggle }: TreeProps) {
  return <ul className="god-file-tree">
    {[...tree.folders].map(([name, node]) => {
      const path = prefix + name
      const expanded = cache.expanded.has(path)
      return <li key={path}><details open={expanded}>
        <summary onClick={e => { e.preventDefault(); toggle(path) }}>
          <Icon name="down" size={14} /><Icon name="folder" size={16} />
          <span>{name}</span> <small>{node.files.length + node.folders.size}</small>
        </summary>
        {expanded && <FileTree tree={node} cache={cache} choose={choose} prefix={path + "/"} toggle={toggle} />}
      </details></li>
    })}
    {tree.files.map(({ path, name }) => <FileRow key={path} path={path} name={name}
      active={cache.active === path} draft={cache.drafts.has(path)} choose={choose} />)}
  </ul>
}

function move(event: KeyboardEvent<HTMLDivElement>) {
  const el = event.target as HTMLElement
  const tree = event.currentTarget
  const entries = [...tree.querySelectorAll<HTMLElement>("summary, [data-file]")]
  const index = entries.indexOf(el)
  if (index < 0) return
  const folder = el.closest("details")
  const summary = el.tagName === "SUMMARY"
  let next: HTMLElement | null | undefined
  switch (event.key) {
    case "ArrowDown": next = entries[index + 1]; break
    case "ArrowUp": next = entries[index - 1] ?? tree.parentElement?.querySelector<HTMLInputElement>("input[type=search]"); break
    case "Home": next = entries[0]; break
    case "End": next = entries.at(-1); break
    case "ArrowRight":
      if (!summary) return
      if (!folder?.open) el.click()
      else next = entries[index + 1]
      break
    case "ArrowLeft":
      if (summary && folder?.open) el.click()
      else next = (summary ? folder?.parentElement?.closest("details") : folder)?.querySelector("summary")
      break
    default: return
  }
  event.preventDefault()
  next?.focus()
}

type BrowserProps = {
  cache: WorkspaceFiles
  paths: string[]
  active: string
  connected: boolean
  loadError: string
  retry: () => void
  choose: (path: string) => void
  filter: string
  setFilter: (value: string) => void
}

// Neither caret motion nor typing in an already dirty file needs to rebuild the explorer.
export const FileBrowser = memo(function FileBrowser({ cache, paths, connected, loadError, retry, choose, filter, setFilter }: BrowserProps) {
  const [create, setCreate] = useState(false)
  const [path, setPath] = useState("")
  const [pathError, setPathError] = useState("")
  const input = useRef<HTMLInputElement>(null)
  const treeBox = useRef<HTMLDivElement>(null)
  const [, render] = useState(0)
  const tree = useMemo(() => filter.trim() ? { files: matches(paths, filter), folders: new Map<string, Branch>() } : folders(paths), [paths, filter])

  function newFile(name: string) {
    if (!name || new TextEncoder().encode(name).length > 240 || /[\\:\x00-\x1f\x7f]/.test(name) ||
      name.split("/").some(part => !part || part !== part.trim() || part.endsWith(".") || /^(?:\.git(?:~\d+)?|\.gitmodules)$/i.test(part))) {
      setPathError("Use a relative path without empty folders, dots or reserved Git names.")
      return
    }
    if (!paths.includes(name)) cache.patch(name, opened("", ""))
    setPath("")
    setPathError("")
    setCreate(false)
    setFilter("")
    choose(name)
  }
  function toggle(path: string) {
    if (!cache.expanded.delete(path)) cache.expanded.add(path)
    render(n => n + 1)
  }

  return <aside className="god-files-browser" aria-label="Repository files">
    <div className="god-files-list-head">
      <h2 tabIndex={-1}>Files <small>{paths.length}</small></h2>
      <Button size="sm" icon={<Icon name={create ? "close" : "plus"} size={16} />} onClick={() => {
        setCreate(!create)
        if (!create) requestAnimationFrame(() => input.current?.focus())
      }} aria-expanded={create}>{create ? "Cancel" : "New file"}</Button>
    </div>
    {create && <form className="god-file-new" onSubmit={event => { event.preventDefault(); newFile(path.trim()) }}>
      <Field label="File path" hint="Use / for folders." error={pathError}><input value={path} ref={input} maxLength={240} required
        autoCorrect="off" autoCapitalize="off" spellCheck={false} placeholder="notes/plan.md"
        onKeyDown={event => {
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setCreate(false) }
        }}
        onChange={event => { setPath(event.currentTarget.value); setPathError("") }} /></Field>
      <Button size="sm" kind="main" type="submit">{paths.includes(path.trim()) ? "Open existing file" : "Create draft"}</Button>
    </form>}
    {!create && cache.loaded && !paths.includes(instructions) &&
      <Button size="sm" className="god-file-instructions" icon={<Icon name="file" size={16} />}
        onClick={() => newFile(instructions)}>Add God instructions</Button>}
    <div className="god-files-quick">
      <Icon name="search" size={16} />
      <input type="search" aria-label="Find a file" aria-keyshortcuts="Control+p Meta+p" value={filter}
        placeholder="Find a file" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} enterKeyHint="go"
        onChange={event => setFilter(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === "Enter" || event.key === "ArrowDown") {
            event.preventDefault()
            const first = treeBox.current?.querySelector<HTMLElement>(event.key === "Enter" ? "[data-file]" : "summary, [data-file]")
            if (event.key === "Enter") first?.click()
            else first?.focus()
          }
        }} />
      {!filter && <kbd aria-hidden="true">Ctrl P</kbd>}
    </div>
    {loadError && <div className="god-files-notice" role="alert">{loadError} <Button size="sm" disabled={!connected} onClick={retry}>Try again</Button></div>}
    {tree.files.length || tree.folders.size ? <div className="god-file-tree-scroll" ref={treeBox} onKeyDown={move}>
      <FileTree tree={tree} cache={cache} choose={choose} toggle={toggle} />
    </div> : cache.loaded ? <Empty title={filter.trim() ? "No matching files" : "No files yet"} /> :
      connected && !loadError ? <p role="status">Loading files…</p> : null}
  </aside>
})
