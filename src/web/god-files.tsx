import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { isOwner } from "../rights.ts"
import type { Project } from "../types.ts"
import { Button, Empty, Field, Plate } from "./game/kit.tsx"
import { later } from "./game/later.tsx"
import { Icon } from "./icons.tsx"
import { useMe } from "./live.ts"
import { requestLocal } from "./local-files.ts"
import { CodeEditor } from "./god-files-editor.tsx"
import { dirty, errorText, gitText, instructions, opened, stateFor, tooLong, type Edit, type WorkspaceFiles } from "./god-files-model.ts"
import { language } from "./god-files-syntax.tsx"
import { FileBrowser } from "./god-files-tree.tsx"
import { FileHistory, SaveIssue } from "./god-files-versions.tsx"
import css from "./god-files.css" with { type: "text" }

const Preview = later(async () => (await import("./markdown.tsx")).Markdown, "div")
type Props = { project: Project; projects: Project[]; onProject: (id: string) => void; connected: boolean; fullHref?: string }

export function GodFiles(props: Props) {
  const me = useMe()
  if (!isOwner(me) || props.project.archived) return null
  return <Repository key={JSON.stringify([me?.id, props.project.id])} cache={stateFor(me?.id, props.project.id)} {...props} />
}

type TabProps = { cache: WorkspaceFiles; panel: string; choose: (path: string) => void; close: (path: string) => void }
const leaf = (path: string) => path.slice(path.lastIndexOf("/") + 1)

function OpenFiles({ cache, panel, choose, close }: TabProps) {
  const bar = useRef<HTMLDivElement>(null)
  const labels = useMemo(() => {
    const names = new Map<string, number>()
    for (const path of cache.tabs) names.set(leaf(path), (names.get(leaf(path)) ?? 0) + 1)
    return names
  }, [cache.tabs])
  useLayoutEffect(() => {
    const active = bar.current?.querySelector<HTMLElement>('[aria-selected="true"]')
    active?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [cache.active, cache.tabs])
  return <div className="gk-tabs god-file-tabs" ref={bar} role="tablist" aria-label="Open files">
    {cache.tabs.map((path, index) => {
      const edit = cache.edits.get(path), unsaved = dirty(edit)
      const selected = cache.active === path
      const label = labels.get(leaf(path)) === 1 ? leaf(path) : path
      const detail = edit?.conflict ? "Conflict" : edit?.saving ? "Saving" : unsaved ? "Unsaved" : ""
      return <div className="god-file-tab" key={path} data-selected={selected || undefined}>
        <Button role="tab" className="gk-tab" size="sm" aria-selected={selected} aria-controls={panel} tabIndex={selected ? 0 : -1}
          aria-label={detail ? `${path}, ${detail}` : path} title={path} data-path={path} data-dirty={unsaved || undefined}
          data-conflict={edit?.conflict || undefined} icon={<Icon name="file" size={16} />}
          onClick={() => choose(path)} onKeyDown={event => {
            let next: number
            switch (event.key) {
              case "Home": next = 0; break
              case "End": next = cache.tabs.length - 1; break
              case "ArrowLeft": next = (index + cache.tabs.length - 1) % cache.tabs.length; break
              case "ArrowRight": next = (index + 1) % cache.tabs.length; break
              case "Delete": event.preventDefault(); close(path); return
              default: return
            }
            event.preventDefault()
            choose(cache.tabs[next]!)
            bar.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
          }}>{label}</Button>
        <Button aria-label={`Close ${path}${unsaved ? " and keep draft" : ""}`} disabled={edit?.saving}
          title={unsaved ? "Close tab and keep draft in Files" : "Close tab"} icon={<Icon name="close" size={14} />}
          onClick={() => close(path)}>{null}</Button>
      </div>
    })}
  </div>
}

function Repository({ project, projects, onProject, connected, fullHref, cache }: Props & { cache: WorkspaceFiles }) {
  useSyncExternalStore(cache.subscribe, cache.snapshot)
  const { files, active, drafts } = cache
  const [editor, setEditor] = useState(!!active)
  const [filter, setFilter] = useState("")
  const [loadError, setLoadError] = useState("")
  const [readError, setReadError] = useState("")
  const [historyOpen, setHistoryOpen] = useState(false)
  const [mode, setMode] = useState<"edit" | "find" | "preview">("edit")
  const [refresh, setRefresh] = useState(0)
  const root = useRef<HTMLElement>(null)
  const panel = useId()
  const retry = useCallback(() => setRefresh(n => n + 1), [])
  const edit = cache.edits.get(active)
  const lang = language(active)
  const draft = dirty(edit)
  const long = !!edit && tooLong(active, edit)
  const paths = useMemo(() => [...new Set([...files, ...drafts])].sort(), [files, drafts])

  useEffect(() => {
    if (!connected) return
    let current = true
    setLoadError("")
    const existing = cache.files
    void requestLocal(project.id, { op: "list" }).then(result => {
      if (!current) return
      // A save may have created another path while this list was travelling.
      const additions = existing === cache.files ? [] : cache.files.filter(path => !existing.includes(path))
      cache.files = [...new Set([...(result.files ?? []), ...additions])]
      cache.loaded = true
      cache.notify()
    }, error => { if (current) setLoadError(errorText(error)) })
    return () => { current = false }
  }, [cache, connected, project.id, refresh])

  useEffect(() => {
    const previous = cache.edits.get(active)
    if (!active || !connected || dirty(previous) || previous?.saving) return
    let current = true
    setReadError("")
    void requestLocal(project.id, { op: "read", path: active }).then(result => {
      if (!current || previous !== cache.edits.get(active)) return
      if (result.text === undefined || !result.base) return setReadError("Git did not confirm this version.")
      if (previous?.base === result.base) return
      cache.patch(active, opened(result.text, result.base))
    }, error => { if (current) setReadError(errorText(error)) })
    return () => { current = false }
  }, [active, cache, connected, project.id, refresh])

  useLayoutEffect(() => {
    const box = root.current
    // Only transfer keyboard focus after a slow read if the owner has not moved on.
    if (edit && !navigator.maxTouchPoints && box?.querySelector(".god-file-editor-head h2:focus")) {
      box.querySelector("textarea")?.focus({ preventScroll: true })
    }
  }, [active, !!edit])

  // A file switch may finish after a second click or Tab. Never take focus back from that control.
  const focusRequest = useRef(0)
  const afterLayout = useCallback((focus: (box: HTMLElement) => void) => {
    const previous = document.activeElement
    const request = ++focusRequest.current
    requestAnimationFrame(() => {
      const box = root.current
      if (!box || request !== focusRequest.current) return
      if (document.activeElement !== previous && document.activeElement !== document.body) return
      focus(box)
    })
  }, [])

  const choose = useCallback((path: string) => {
    cache.choose(path)
    setEditor(true)
    setHistoryOpen(false)
    setReadError("")
    setMode("edit")
    setFilter("")
    afterLayout(box => {
      if (cache.active !== path || box.querySelector(".god-file-tabs:focus-within")) return
      const head = box.querySelector<HTMLElement>(".god-file-editor-head h2")
      head?.scrollIntoView({ block: "nearest" })
      if (!navigator.maxTouchPoints && box.querySelector("textarea")) box.querySelector("textarea")?.focus({ preventScroll: true })
      else head?.focus({ preventScroll: true })
    })
  }, [cache, afterLayout])

  function showFiles(quick = false) {
    setEditor(false)
    setHistoryOpen(false)
    setMode("edit")
    if (quick) setFilter("")
    afterLayout(box => {
      const search = box.querySelector<HTMLInputElement>(".god-files-quick input")
      const row = box.querySelector<HTMLElement>('[data-file][aria-current="true"]')
      const target = quick ? search : row ?? search
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: "nearest" })
    })
  }
  function close(path: string, discard = false) {
    if (cache.edits.get(path)?.saving) return
    cache.close(path, discard)
    if (path !== active) return
    if (cache.active) choose(cache.active)
    else {
      setMode("edit")
      setFilter("")
      showFiles()
    }
  }
  function resume() {
    setMode("edit")
    afterLayout(box => box.querySelector("textarea")?.focus({ preventScroll: true }))
  }
  function find() {
    setEditor(true)
    setMode("find")
    if (mode === "find") root.current?.querySelector<HTMLInputElement>(".god-file-find input")?.select()
  }
  function save() {
    if (connected && active) void cache.save(active)
  }
  useEffect(() => {
    function keys(event: KeyboardEvent) {
      const box = root.current
      if (!box || event.defaultPrevented || event.isComposing || event.altKey || document.querySelector("dialog[open]")) return
      if (event.target !== document.body && !box.contains(event.target as Node)) return
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
        switch (event.key.toLowerCase()) {
          case "p": event.preventDefault(); showFiles(true); break
          case "f": if (edit) { event.preventDefault(); find() } break
          case "s": if (active) { event.preventDefault(); save() } break
        }
      } else if (event.key === "Escape") {
        if (mode !== "edit") resume()
        else if (historyOpen) setHistoryOpen(false)
        else if (filter) setFilter("")
        else if (active && !editor) { setEditor(true); resume() }
        else if (active && box.querySelector<HTMLElement>(".god-file-back")?.offsetHeight) showFiles()
        else return
        event.preventDefault()
      }
    }
    document.addEventListener("keydown", keys)
    return () => document.removeEventListener("keydown", keys)
  })

  const update = (next: Edit) => cache.patch(active, next)
  const versions = edit && { edit, project: project.id, path: active, connected, update }
  return <section ref={root} className="god-files" aria-label="God files" data-editor={editor || undefined}
    onMouseDown={event => {
      // Blurring a field brings the phone bar back and moves controls between press and release.
      if (matchMedia("(max-width: 759px)").matches && (event.target as Element).closest("button, summary")
        && event.currentTarget.querySelector("textarea:focus, input:focus")) event.preventDefault()
    }}>
    <style>{css}</style>
    <header className="god-files-head">
      <Field label="God"><select value={project.id} onChange={event => onProject(event.currentTarget.value)}>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></Field>
      <small><Icon name="repo" size={16} /> Local Git</small>
      {fullHref && <a className="button" href={fullHref} title="Open full page" aria-label="Open files in full page"><Icon name="expand" size={16} /> <span>Full page</span></a>}
    </header>
    {!connected && <p className="god-files-notice" role="status">Offline. Reconnect to load files or save your draft.</p>}
    <div className="god-files-grid">
      <FileBrowser cache={cache} paths={paths} active={active} connected={connected} loadError={loadError}
        retry={retry} choose={choose} filter={filter} setFilter={setFilter} />
      <Plate className="god-files-work" tone="calm" flush>
        {!active ? <div className="god-files-start">
          <Empty title="Open a file to edit it" />
          <Button size="sm" shortcut="Ctrl P" icon={<Icon name="find-file" size={16} />} onClick={() => showFiles(true)}>Find a file</Button>
        </div> : <>
          <OpenFiles cache={cache} panel={panel} choose={choose} close={close} />
          <div className="god-file-pane" id={panel} role="tabpanel" key={active} aria-label={active}>
            <div className="god-file-editor-head">
              <Button className="god-file-back" size="sm" icon={<Icon name="back" size={16} />} onClick={() => showFiles()}>Files</Button>
              <h2 tabIndex={-1} title={active}>{active}</h2>
              {draft && <span className="god-file-dirty" title="Save before reloading or closing this browser tab.">Unsaved</span>}
              {edit && <div className="god-file-actions">
                <Button size="sm" aria-label="Find in file" aria-keyshortcuts="Control+f Meta+f" title="Find in file (Ctrl / Cmd + F)"
                  icon={<Icon name="search" size={16} />} aria-pressed={mode === "find"} onClick={() => mode === "find" ? resume() : find()}>{null}</Button>
                {lang === "Markdown" && <Button size="sm" className="god-file-preview-toggle" aria-pressed={mode === "preview"}
                  onClick={() => mode === "preview" ? resume() : setMode("preview")}>{mode === "preview" ? "Edit" : "Preview"}</Button>}
                <Button className="god-file-save" size="sm" kind="main" loading={edit.saving} aria-keyshortcuts="Control+s Meta+s"
                  title="Save to Git (Ctrl / Cmd + S)" icon={<Icon name="save" size={16} />}
                  disabled={!draft || !connected || long || edit.conflict} onClick={save}>Save</Button>
              </div>}
            </div>
            {active === instructions && <p className="god-files-instruction" role={long ? "alert" : undefined}>
              Applies to your messages to this God. {edit && <span>{gitText(edit).length}/1500 characters</span>}
            </p>}
            {readError && <p className="god-files-notice" role="alert">{readError} <Button size="sm" disabled={!connected} onClick={retry}>Try again</Button></p>}
            {edit && versions ? <>
              {edit.issue && <SaveIssue {...versions} />}
              {edit.status && <p className="god-file-saved" role="status">{edit.status}</p>}
              {mode === "preview" ? <article className="god-file-preview" aria-label="Markdown preview"><Preview text={edit.text} /></article> :
                <CodeEditor edit={edit} lang={lang} update={update} finding={mode === "find"} closeFind={resume} />}
              <div className="god-file-foot">
                {edit.base && <FileHistory key={edit.base} {...versions} open={historyOpen} toggle={setHistoryOpen} />}
                {draft && <Button size="sm" className="god-file-discard" disabled={edit.saving} asksFirst={!!edit.text || !!edit.base}
                  confirmLabel="Discard this draft?" onClick={() => close(active, true)}>Discard draft</Button>}
              </div>
            </> : !readError && connected ? <p role="status">Loading file…</p> : null}
          </div>
        </>}
      </Plate>
    </div>
  </section>
}
