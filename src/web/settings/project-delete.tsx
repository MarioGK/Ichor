/** The archive of the owner: read, bring back or delete a project, and put a deleted one back. */
import { useCallback, useEffect, useRef, useState } from "react"
import type { Impact, InTrash } from "../../project-delete.ts"
import type { Project } from "../../types.ts"
import { Button, Dialog, Field } from "../game/kit.tsx"
import { change, order, type Answer } from "../live.ts"
import { injectStyleOnce } from "../style-once.ts"
import { short, Tile } from "../ui.tsx"
import css from "./project-delete.css" with { type: "text" }

injectStyleOnce("project-delete", css)

// Storage may take five seconds to confirm.
const ask = (x: object) => change("project.delete", x, 15_000)
const read = <T,>(a: Answer): T | undefined => {
  if (!a.ok || a.output === undefined) return
  try { return JSON.parse(a.output) as T } catch { return }
}
const why = (a: Answer) => a.ok ? "Ichor gave no usable answer. Try again." : a.why
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function DeleteDialog({ project, onClose, onDone }: { project: { id: string; name: string }; onClose: () => void; onDone: (left: InTrash[]) => void }) {
  const [impact, setImpact] = useState<Impact>()
  const [typed, setTyped] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  /** The answer got lost, so it may be deleted already. The same request again is safe. */
  const [unsure, setUnsure] = useState(false)
  const gone = useRef(false)
  useEffect(() => { gone.current = false; return () => { gone.current = true } }, [])

  const look = useCallback(async () => {
    setBusy(true); setError("")
    const a = await ask({ what: "look", id: project.id }), next = read<Impact>(a)
    if (gone.current) return
    setBusy(false)
    if (next) setImpact(next)
    else { setImpact(undefined); setError(why(a)) }
  }, [project.id])
  useEffect(() => { void look() }, [look])

  const named = !!impact && typed.trim() === impact.name.trim()
  const ready = named && !impact.blockers.length && !busy
  const remove = async () => {
    if (!ready) return
    setBusy(true); setError("")
    const a = await ask({ what: "delete", id: project.id, name: typed, version: impact.version }), left = read<InTrash[]>(a)
    if (gone.current) return
    setBusy(false)
    if (left) return onDone(left)
    if (!a.ok && a.offline) { setUnsure(true); return setError(`${a.why} It may be deleted already. Trying again is safe.`) }
    setUnsure(false)
    // Changed since: the new facts are shown before another try, and the name is typed again.
    setTyped("")
    await look()
    if (!gone.current) setError(why(a))
  }

  return <Dialog open onClose={onClose} title={`Delete ${project.name}?`} footer={<div className="pd-actions">
    <Button type="button" onClick={onClose}>{unsure ? "Close" : "Cancel"}</Button>
    {impact
      ? <Button type="button" kind="danger" asksFirst={false} disabled={!ready} loading={busy} onClick={() => void remove()}>{unsure ? "Try again" : "Delete project"}</Button>
      : <Button type="button" loading={busy} disabled={busy} onClick={() => void look()}>Check again</Button>}
  </div>}>
    <div className="pd-body" data-project-delete={project.id}>
      {!impact && !error && <p role="status">Looking at what belongs to it…</p>}
      {impact && <>
        <p><b>It is hidden, not erased.</b> The project and all below leave every page, search and the API. You can put it back under Deleted projects.</p>
        <ul>
          <li>{count(impact.quests, "quest")}{impact.unfinishedCount > 0 && <>, <b>{impact.unfinishedCount} not finished</b>: {impact.unfinished.map(q => `Q${q.n} ${q.title}`).join("; ")}{impact.unfinishedCount > impact.unfinished.length && " and more"}</>}</li>
          <li>{count(impact.messages, "message")}, {count(impact.leaders, "Leader")}, {count(impact.routines, "recurring wish", "recurring wishes")}</li>
          {impact.people > 0 && <li>{count(impact.people, "person has", "people have")} access again only after you bring it back to work.</li>}
        </ul>
        <p>Not touched: the repository and its branches, keys and logins, servers, and your other projects. Stored data keeps its space.</p>
        {impact.blockers.length > 0
          ? <div className="pd-stop" role="alert"><b>It cannot be deleted yet.</b>{impact.blockers.map(b => <p key={b}>{b}</p>)}</div>
          : <Field label={`Type ${impact.name} to confirm`}>
            <input value={typed} onChange={e => setTyped(e.target.value)} onKeyDown={e => { if (e.key === "Enter") void remove() }} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          </Field>}
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
  </Dialog>
}

/** What is deleted never comes with the documents of the page, so it is asked for here. */
export function useTrash() {
  const [list, setList] = useState<InTrash[]>(), [error, setError] = useState("")
  const load = useCallback(async () => {
    const a = await ask({ what: "list" }), next = read<InTrash[]>(a)
    if (next) { setList(next); setError("") } else setError(why(a))
  }, [])
  return { list, setList, error, setError, load }
}
export type Trash = ReturnType<typeof useTrash>

export function ArchiveList({ projects, trash }: { projects: Project[]; trash: Trash }) {
  const [asked, setAsked] = useState<{ id: string; name: string }>()
  // Another page may have deleted or put back one.
  const ids = projects.map(p => p.id).join()
  const { load } = trash
  useEffect(() => { void load() }, [ids, load])
  return <>
    {!projects.length && <p>Nothing is archived.</p>}
    <ul className="st-list">{projects.map(x => <li key={x.id} data-archived={x.id}>
      <Tile kind="workspace" id={x.id} size={32} /><span className="st-grow"><b>{x.name}</b><small>Since {short(x.archived!)}</small></span>
      <div className="orders">
        <a className="button" href={`#w/${x.id}`}>Read</a>
        <Button feelKind={false} onClick={() => order("project", { id: x.id, archived: false })}>Bring back</Button>
        <Button kind="danger" asksFirst={false} onClick={() => setAsked({ id: x.id, name: x.name })}>Delete…</Button>
      </div>
    </li>)}</ul>
    {asked && <DeleteDialog key={asked.id} project={asked} onClose={() => { setAsked(undefined); void load() }} onDone={left => { setAsked(undefined); trash.setList(left) }} />}
  </>
}

export function TrashList({ trash }: { trash: Trash }) {
  const [busy, setBusy] = useState("")
  const { list, error } = trash
  const back = async (id: string) => {
    setBusy(id)
    const a = await ask({ what: "restore", id }), left = read<InTrash[]>(a)
    setBusy("")
    if (left) { trash.setList(left); trash.setError("") } else trash.setError(why(a))
  }
  return <>
    {error && <p role="alert">{error} <Button size="sm" onClick={() => void trash.load()}>Try again</Button></p>}
    {list && !list.length && <p>Nothing is deleted.</p>}
    {!!list?.length && <ul className="st-list">{list.map(x => <li key={x.id} data-deleted={x.id}>
      <span className="st-grow"><b>{x.name}</b><small>Hidden since {short(x.at)}. All data is kept.</small></span>
      <div className="orders"><Button disabled={!!busy} loading={busy === x.id} onClick={() => void back(x.id)}>Put back in archive</Button></div>
    </li>)}</ul>}
  </>
}
