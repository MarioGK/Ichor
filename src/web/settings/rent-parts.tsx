/** Agent 37 usage and the owner’s private workspace credentials, shown on Servers. */
import { useState, type FormEvent } from "react"
import type { Project, Server } from "../../types.ts"
import { Button } from "../game/kit.tsx"
import { change, useLiveStore, useShallow } from "../live.ts"

/** Small amounts need a third digit: a small machine costs $0.014 an hour. */
export const price = (n: number) => `$${n.toFixed(n < 0.1 ? 3 : 2)}`

/** How full it was while it was awake, and what each test cost. */
export function Usage({ r }: { r: NonNullable<Server["rented"]> }) {
  const u = r.used
  if (!u) return null
  const part = (n: number) => `${Math.round(n * 100)} %`
  return <>{u.now !== undefined && `${part(u.now)} of its processors at work now · `}{part(u.today)} today while awake{u.tests > 0 && ` · ${u.tests} ${u.tests === 1 ? "test" : "tests"} today, $${(u.usd / u.tests).toFixed(3)} each`}</>
}

/** Keep a credential form bound to the selected workspace until the owner closes it. */
export function WorkspaceKeys({ projects }: { projects: Project[] }) {
  const [id, choose] = useState("")
  const [editing, setEditing] = useState(false)
  const selected = projects.find(p => p.id === id)
  if (!projects.length) return null
  return <div className="srp-keys">
    <label>Agent 37 key by workspace
      <select value={selected?.id ?? ""} disabled={!!selected && editing} onChange={e => { choose(e.target.value); setEditing(false) }}>
        <option value="">Choose a workspace</option>
        {projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
      </select>
    </label>
    {selected && <OwnKey key={selected.id} p={selected} onEdit={setEditing} />}
  </div>
}

/** The Agent 37 key of one workspace. Its value goes out once and is never shown, kept in the page or written anywhere. */
function OwnKey({ p, onEdit }: { p: Project; onEdit: (open: boolean) => void }) {
  const k = useLiveStore(s => s.settings.find(x => x.id === "main")?.rents?.[p.id]?.key), own = !!k?.own
  /** Machines that Ichor cannot end itself, because their key is refused. */
  const stuck = useLiveStore(useShallow(s => k?.why?.includes("cannot end") ? s.server.filter(m => m.rented?.project === p.id && k.why!.includes(m.rented.instance || m.id)) : []))
  const [open, setOpen] = useState(false), [text, setText] = useState(""), [state, setState] = useState<{ busy?: string; bad?: string; good?: string }>({})
  const old = k?.old ? `${k.old === 1 ? "One machine still runs" : `${k.old} machines still run`} with an older key. It is erased when ${k.old === 1 ? "that one has" : "those have"} ended.` : undefined
  const send = async (order: "rent.key" | "rent.key.gone" | "server.gone", x: object, busy: string, good: string) => {
    setState({ busy })
    const a = await change(order, { project: p.id, ...x }, 25_000)
    if (a.ok) { setText(""); setOpen(false); onEdit(false); setState({ good }) }
    else setState({ bad: a.offline ? `${a.why} ${text ? "What you wrote is still here." : "Try it again."}` : a.why })
  }
  const enter = (e: FormEvent) => { e.preventDefault(); if (text.trim() && !state.busy) void send("rent.key", { key: text.trim() }, "Trying the key…", "The key works and is used from now on.") }
  return <>
    <p className="st-key"><b>{own ? "This God uses its own key." : "This God uses the shared key."}</b></p>
    {old && <p className="st-note">{old}</p>}
    {k?.why && <div className="st-note" data-bad="" role="alert"><p>{stuck.length ? "Agent 37 refused the older key. Confirm only machines you ended there." : "Check the Agent 37 key for this workspace."}</p>
      {stuck.map(m => <div key={m.id}><Button size="sm" asksFirst confirmLabel="Yes, it is ended at Agent 37" disabled={!!state.busy} onClick={() => void send("server.gone", { id: m.id }, "Removing it…", "It is gone from Ichor.")}>I ended {m.rented!.instance || m.id} there</Button></div>)}</div>}
    {state.good && <p className="st-note" role="status">{state.good}</p>}
    {open ? <form className="st-keyform" onSubmit={enter}>
      <input type="password" disabled={!!state.busy} aria-label={own ? "The new key of Agent 37" : "The key of Agent 37"} placeholder="Paste the key here" value={text} onChange={e => { setText(e.target.value); if (state.bad) setState({}) }} autoFocus autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} data-1p-ignore="" data-lpignore="true" enterKeyHint="done" maxLength={500} />
      {state.bad && <p className="st-note" data-bad="" role="alert">{state.bad}</p>}
      <div className="orders"><Button kind="main" type="submit" disabled={!text.trim() || !!state.busy}>{state.busy ?? "Try and use it"}</Button><Button disabled={!!state.busy} onClick={() => { setOpen(false); onEdit(false); setText(""); setState({}) }}>Cancel</Button></div>
    </form> : <div className="orders">
      <Button size="sm" onClick={() => { setOpen(true); onEdit(true); setState({}) }}>{own ? "Replace the key" : "Use a key of its own"}</Button>
      {own && <Button size="sm" kind="danger" asksFirst confirmLabel={old ? "Yes, go back to the shared key when its machines have ended" : "Yes, erase it and use the shared key"} disabled={!!state.busy} onClick={() => void send("rent.key.gone", {}, "Removing it…", "It uses the shared key again.")}>Remove</Button>}
      {state.bad && <p className="st-note" data-bad="" role="alert">{state.bad}</p>}
    </div>}
  </>
}
