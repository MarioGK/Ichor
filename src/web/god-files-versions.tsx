import { useEffect, useRef, useState } from "react"
import type { LocalResult } from "../local-files.ts"
import { Button } from "./game/kit.tsx"
import { Icon } from "./icons.tsx"
import { dirty, editorText, errorText, savedVersion, written, type Edit } from "./god-files-model.ts"
import { requestLocal } from "./local-files.ts"

type Props = {
  project: string
  path: string
  connected: boolean
  edit: Edit
  update: (next: Edit) => void
}

function replaceText(edit: Edit, text: string) {
  return { ...written(edit, text, { start: 0, end: 0 }), scroll: 0 }
}

export function SaveIssue({ project, path, connected, edit, update }: Props) {
  const [current, setCurrent] = useState<ReturnType<typeof savedVersion>>()
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  async function compare() {
    setLoading(true)
    setError("")
    try {
      const result = await requestLocal(project, { op: "read", path })
      if (result.text === undefined || !result.base) throw new Error("Git did not confirm this version.")
      setCurrent(savedVersion(result.text, result.base))
    } catch (error) { setError(errorText(error)) }
    finally { setLoading(false) }
  }
  return <div className="god-file-conflict" data-conflict={edit.conflict || undefined}>
    <p role="alert">{edit.conflict ? "This file changed in Git. Your draft is safe. Compare both versions before saving." : edit.issue}</p>
    {!current && (edit.base || edit.conflict) && <Button size="sm" className="god-file-compare" disabled={!connected} loading={loading}
      onClick={() => void compare()}>Show saved version</Button>}
    {error && <p role="alert">{error}</p>}
    {current && <div className="god-file-version">
      <strong>Current saved version</strong><pre>{current.saved}</pre>
      <div className="god-file-actions">
        <Button size="sm" kind="danger" confirmLabel="Use draft on next save?" onClick={() => {
          update({ ...edit, ...current, issue: undefined, conflict: false,
            status: "Draft kept. Review it before saving over the current version." })
        }}>Keep draft for next save</Button>
        <Button size="sm" asksFirst confirmLabel="Replace your draft?" onClick={() => {
          update({ ...replaceText(edit, current.saved), ...current, issue: undefined, conflict: false })
        }}>Use saved version</Button>
      </div>
    </div>}
  </div>
}

type History = NonNullable<LocalResult["history"]>
export function FileHistory({ project, path, connected, edit, update, open, toggle }: Props & {
  open: boolean; toggle: (open: boolean) => void
}) {
  const [history, setHistory] = useState<History>()
  const [old, setOld] = useState<{ commit: string; text: string }>()
  const [pending, setPending] = useState("")
  const [error, setError] = useState("")
  const [refresh, setRefresh] = useState(0)
  const block = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (!open || !connected) return
    let current = true
    setError("")
    void requestLocal(project, { op: "history", path }).then(response => {
      if (current) setHistory(response.history ?? [])
    }, error => { if (current) setError(errorText(error)) })
    return () => { current = false }
  }, [project, path, connected, open, refresh])

  useEffect(() => {
    if (!pending || !connected) return
    let current = true
    setError("")
    void requestLocal(project, { op: "read", path, commit: pending }).then(result => {
      if (current) setOld({ commit: pending, text: editorText(result.text ?? "") })
    }, error => { if (current) setError(errorText(error)) }).finally(() => { if (current) setPending("") })
    return () => { current = false }
  }, [project, path, pending, connected])

  useEffect(() => {
    if (open) block.current?.scrollIntoView({ block: "nearest" })
  }, [open, history, old])

  return <details className="god-file-history" ref={block} open={open}
    onToggle={event => toggle(event.currentTarget.open)}>
    <summary className="fold-sum"><Icon name="down" size={14} />Git history</summary>
    {open && <>
      {error && <p role="alert">{error} <Button size="sm" disabled={!connected} onClick={() => setRefresh(n => n + 1)}>Try again</Button></p>}
      {!connected && <p>Reconnect to load history.</p>}
      {history === undefined ? connected && !error && <p>Loading history…</p> : !history.length ? <p>No commits for this file.</p> :
        <ul>{history.map(entry => <li key={entry.commit}>
          <Button size="sm" disabled={!connected} loading={pending === entry.commit} title={entry.commit}
            aria-pressed={old?.commit === entry.commit} onClick={() => { setOld(undefined); setPending(entry.commit) }}>
            {entry.commit.slice(0, 7)}
          </Button>
          <span>{entry.message}<small>{new Date(entry.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</small></span>
        </li>)}</ul>}
      {old && <div className="god-file-version">
        <strong>Version {old.commit.slice(0, 7)}</strong><pre>{old.text}</pre>
        <Button size="sm" disabled={edit.text === old.text || edit.saving} asksFirst={dirty(edit)}
          confirmLabel="Replace your draft?" onClick={() => {
            update(replaceText(edit, old.text))
            toggle(false)
          }}>Use as draft</Button>
      </div>}
    </>}
  </details>
}
