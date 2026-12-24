import { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import type { Project, Quest, Run, Server, Task } from "../types.ts"
import icon from "./brand/icon.svg"
import { order, useLive } from "./live.ts"

const words: Record<Quest["state"], string> = { planning: "Planning", asking: "Waits for your Go", working: "At work", judging: "Being judged", pushing: "Going live", "push?": "Ready, waits for you", delivered: "Delivered", stopped: "Stopped", stuck: "Stuck" }
const needs = (q: Quest) => q.state === "asking" || q.state === "push?" || q.state === "stuck"
const over = (q: Quest) => q.state === "delivered" || q.state === "stopped"
const span = (ms: number) => ms < 60e3 ? `${Math.round(ms / 1e3)} s` : ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : `${(ms / 3600e3).toFixed(1)} h`

function useClock() { const [, set] = useState(0); useEffect(() => { const t = setInterval(() => set(Date.now()), 1000); return () => clearInterval(t) }, []) }

function App() {
  const live = useLive()
  const [chosen, choose] = useState(() => localStorage.getItem("project") ?? "")
  const [view, setView] = useState<"chat" | "board" | "pool">("chat")
  const project = live.project.find(p => p.id === chosen) ?? live.project[0]
  if (live.state === "locked") return <div className="empty"><img src={icon} alt="" width={72} /><h1>Ichor</h1><p>Open it once with your personal link.</p></div>
  const quests = live.quest.filter(q => q.project === project?.id).sort((a, b) => Number(over(a)) - Number(over(b)) || Number(needs(b)) - Number(needs(a)) || b.n - a.n)
  return <div className="app" data-view={view}>
    <nav>
      <div className="brand"><img src={icon} alt="" width={26} /><b>Ichor</b>{live.state !== "open" && <i>connecting</i>}</div>
      {[...live.project].sort((a, b) => a.name.localeCompare(b.name)).map(p => {
        const open = live.quest.filter(q => q.project === p.id && !over(q))
        return <button key={p.id} className="project" aria-current={p === project} onClick={() => { choose(p.id); localStorage.setItem("project", p.id); setView("chat") }}>
          <b>{p.name}</b><small className={open.some(needs) ? "ask" : ""}>{open.some(needs) ? "Needs you" : open.length ? `${open.length} at work` : "Nothing is open"}</small></button>
      })}
      <NewProject />
      <Pool servers={live.server} tasks={live.task} quests={live.quest} />
    </nav>
    {project ? <Chat key={project.id} project={project} /> : <div className="empty"><img src={icon} alt="" width={72} /><h1>No project yet</h1><p>Add the address of a Git repository on the left.</p></div>}
    <aside>{project && <><Rules p={project} servers={live.server} /><h2>Quests</h2>{!quests.length && <p className="dim">Write what you want. Each wish becomes a quest here.</p>}{quests.map(q => <Card key={q.id} q={q} tasks={live.task.filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)} />)}</>}</aside>
    <footer>{(["chat", "board", "pool"] as const).map(v => <button key={v} aria-current={v === view} onClick={() => setView(v)}>{{ chat: "Chat", board: "Quests", pool: "Projects" }[v]}</button>)}</footer>
    {live.wrong && <div className="wrong" role="alert">{live.wrong}</div>}
  </div>
}

function NewProject() {
  const [open, set] = useState(false)
  if (!open) return <button className="quiet" onClick={() => set(true)}>Add a project</button>
  return <form className="stack" onSubmit={e => { e.preventDefault(); order("project", { url: String(new FormData(e.currentTarget).get("url")).trim() }); set(false) }}>
    <input name="url" autoFocus placeholder="https://github.com/you/app" aria-label="Address of the repository" /><div className="row"><button className="go">Add</button><button type="button" onClick={() => set(false)}>Cancel</button></div></form>
}

function Pool({ servers, tasks, quests }: { servers: Server[]; tasks: Task[]; quests: Quest[] }) {
  const [open, set] = useState(false)
  const count = (id: string) => tasks.filter(t => t.state === "running" && t.run?.server === id).length + quests.filter(q => (q.state === "planning" && q.leader?.server === id) || (q.state === "judging" && q.judge?.server === id)).length
  return <section className="pool"><h2>Servers</h2>
    {[...servers].sort((a, b) => a.id.localeCompare(b.id)).map(s => { const l = s.load, cpu = l?.online ? Math.min(1, l.load1 / l.cores) : 0, mem = l?.online ? 1 - l.freeGb / l.totalGb : 0
      return <div key={s.id} className="server" data-off={!s.on || !l?.online || undefined} title={l?.error}>
        <div className="row"><b>{s.id}</b><small>{!s.on ? "off" : !l ? "measuring" : !l.online ? "away" : count(s.id) ? `${count(s.id)} at work` : "free"}</small><button className="quiet" onClick={() => order("server", { id: s.id, on: !s.on })}>{s.on ? "Pause" : "Use"}</button></div>
        <Bar label="Processors" part={cpu} text={l?.online ? `${l.load1.toFixed(0)} of ${l.cores}` : ""} /><Bar label="Memory" part={mem} text={l?.online ? `${l.freeGb.toFixed(0)} GB free` : ""} /></div> })}
    {open ? <form className="stack" onSubmit={e => { e.preventDefault(); order("server", { id: String(new FormData(e.currentTarget).get("id")).trim() }); set(false) }}><input name="id" autoFocus placeholder="Its SSH name, for example delta" aria-label="SSH name" /><div className="row"><button className="go">Add</button><button type="button" onClick={() => set(false)}>Cancel</button></div></form>
      : <button className="quiet" onClick={() => set(true)}>Add a server</button>}
  </section>
}
const Bar = ({ label, part, text }: { label: string; part: number; text: string }) => <div className="bar"><span>{label}</span><i><i style={{ width: `${part * 100}%` }} data-hot={part > 0.85 || undefined} /></i><span>{text}</span></div>

function Rules({ p, servers }: { p: Project; servers: Server[] }) {
  return <details className="rules"><summary>Settings of {p.name}</summary>
    <label>Servers<select value={p.rule} onChange={e => order("project", { id: p.id, rule: e.target.value })}><option value="any">Any server</option><option value="only">Only these</option><option value="but">Any but these</option></select></label>
    {p.rule !== "any" && <div className="row wrap">{servers.map(s => <label key={s.id} className="check"><input type="checkbox" checked={p.servers.includes(s.id)} onChange={e => order("project", { id: p.id, servers: e.target.checked ? [...p.servers, s.id] : p.servers.filter(x => x !== s.id) })} />{s.id}</label>)}</div>}
    <label>When a quest passes<select value={p.push} onChange={e => order("project", { id: p.id, push: e.target.value })}><option value="alone">Push to {p.branch}</option><option value="ask">Ask me first</option></select></label>
    {(["god", "leader", "party", "judge"] as const).map(t => <label key={t}>{{ god: "God", leader: "Leader", party: "Party", judge: "Judge" }[t]}<input key={p.models[t]} defaultValue={p.models[t]} spellCheck={false} onBlur={e => e.target.value !== p.models[t] && order("project", { id: p.id, models: { [t]: e.target.value.trim() } })} /></label>)}
  </details>
}

function Chat({ project }: { project: Project }) {
  const live = useLive(), end = useRef<HTMLDivElement>(null)
  const [text, setText] = useState(() => localStorage.getItem(`draft ${project.id}`) ?? "")
  const chat = live.message.filter(m => m.project === project.id).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  const waits = chat.some(m => m.state === "waiting")
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [chat.length, waits])
  const write = (t: string) => { setText(t); localStorage.setItem(`draft ${project.id}`, t) }
  const send = () => { if (text.trim() && live.state === "open") { order("say", { project: project.id, text }); write("") } }
  return <main>
    <header><b>{project.name}</b><small>{project.url.replace(/^https:\/\//, "")}</small></header>
    <div className="chat">
      {!chat.length && <div className="empty"><img src={icon} alt="" width={64} /><h1>{project.name}</h1><p>I am the God of this project. Tell me what you need, and I make quests of it.</p></div>}
      {chat.map(m => <div key={m.id} className="msg" data-from={m.from}><p>{m.text}</p>{m.state === "failed" && <small className="ask">Not answered</small>}</div>)}
      {waits && <div className="msg thinking" data-from="god"><p>{project.god && !project.god.ended ? `Thinks about it on ${project.god.server}` : "Looks for a server"}</p></div>}
      <div ref={end} />
    </div>
    <form className="say" onSubmit={e => { e.preventDefault(); send() }}>
      <textarea value={text} rows={Math.min(8, Math.max(2, text.split("\n").length))} placeholder={`Write to ${project.name}`} aria-label="Message" onChange={e => write(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() } }} />
      <button className="go" disabled={!text.trim()}>Send</button>
    </form>
  </main>
}

const Where = ({ run, children }: { run?: Run; children: string }) => run ? <a href={run.link || undefined} target="_blank" rel="noreferrer">{children} on {run.server}, {span((run.ended ?? Date.now()) - run.started)}</a> : null

function Card({ q, tasks }: { q: Quest; tasks: Task[] }) {
  useClock()
  const [change, setChange] = useState(false)
  const done = tasks.filter(t => t.state === "done").length
  return <article data-state={q.state} data-needs={needs(q) || undefined}>
    <div className="row"><small className="state">{words[q.state]}</small><small>{span((q.ended ?? Date.now()) - q.at)}</small></div>
    <h3>{q.title}</h3>
    {q.plan && <p>{q.plan.summary}</p>}
    {q.why && <p className="ask">{q.why}</p>}
    {tasks.length > 0 && <Way tasks={tasks} state={q.state} />}
    {q.state === "asking" && q.plan && <>{q.plan.assumed.length > 0 && <List title="Taken for granted" items={q.plan.assumed} />}{q.plan.risks.length > 0 && <List title="What can go wrong" items={q.plan.risks} />}</>}
    <div className="row wrap">
      {q.state === "asking" && <><button className="go" onClick={() => order("quest", { id: q.id, what: "go" })}>Go</button><button onClick={() => setChange(!change)}>Change something</button></>}
      {q.state === "push?" && <button className="go" onClick={() => order("quest", { id: q.id, what: "push" })}>Push it</button>}
      {(q.state === "stuck" || q.state === "stopped") && <button onClick={() => order("quest", { id: q.id, what: "again" })}>Try again</button>}
      {!over(q) && <button className="quiet" onClick={() => order("quest", { id: q.id, what: "stop" })}>Stop</button>}
    </div>
    {change && <form className="stack" onSubmit={e => { e.preventDefault(); order("quest", { id: q.id, what: "change", text: String(new FormData(e.currentTarget).get("text")) }); setChange(false) }}><textarea name="text" rows={3} autoFocus aria-label="What to change" /><button className="go">Send to the Leader</button></form>}
    <details><summary>Details{tasks.length ? `, ${done} of ${tasks.length} tasks` : ""}</summary>
      <p className="goal">{q.goal}</p>
      <ul className="runs"><li><Where run={q.leader}>Leader</Where></li>{tasks.map(t => <li key={t.id}><b>{t.n}. {t.title}</b> {t.run ? <Where run={t.run}>{t.state === "done" ? "Done" : "At work"}</Where> : <small>{t.state}</small>}{t.why && <p className="ask">{t.why}</p>}{t.summary && <p>{t.summary}</p>}</li>)}<li><Where run={q.judge}>Judge</Where></li></ul>
      {q.evidence && q.evidence.length > 0 && <List title="What the judge saw" items={q.evidence} />}
      {q.commit && <small>Commit {q.commit.slice(0, 9)}</small>}
    </details>
  </article>
}
const List = ({ title, items }: { title: string; items: string[] }) => <><h4>{title}</h4><ul>{items.map((x, i) => <li key={i}>{x}</li>)}</ul></>

/** The tasks as a way: what stands above each other runs at the same time. */
function Way({ tasks, state }: { tasks: Task[]; state: Quest["state"] }) {
  const deep = new Map<number, number>()
  const depth = (t: Task, seen: number[] = []): number => { const old = deep.get(t.n); if (old !== undefined) return old; const d = Math.max(0, ...t.after.filter(n => !seen.includes(n)).map(n => { const x = tasks.find(y => y.n === n); return x ? depth(x, [...seen, t.n]) + 1 : 0 })); deep.set(t.n, d); return d }
  const columns: Task[][] = []
  for (const t of tasks) (columns[depth(t)] ??= []).push(t)
  const rows = Math.max(...columns.map(c => c.length)), W = 300, H = rows * 34 + 6, end = columns.length
  const x = (d: number) => 16 + d * (W - 32) / Math.max(1, end), y = (c: Task[], i: number) => H / 2 + (i - (c.length - 1) / 2) * 34
  const spot = new Map(columns.flatMap((c, d) => c.map((t, i) => [t.n, { x: x(d), y: y(c, i) }] as const)))
  const last = tasks.filter(t => !tasks.some(o => o.after.includes(t.n)))
  const curve = (a: { x: number; y: number }, b: { x: number; y: number }) => `M${a.x} ${a.y}C${(a.x + b.x) / 2} ${a.y} ${(a.x + b.x) / 2} ${b.y} ${b.x} ${b.y}`
  const goal = { x: x(end), y: H / 2 }
  return <svg className="way" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={tasks.map(t => `${t.n}. ${t.title}: ${t.state}`).join(", ")}>
    {tasks.flatMap(t => t.after.map(n => { const a = spot.get(n), b = spot.get(t.n); return a && b && <path key={`${n}-${t.n}`} d={curve(a, b)} data-done={tasks.find(o => o.n === n)?.state === "done" || undefined} /> }))}
    {last.map(t => <path key={t.n} d={curve(spot.get(t.n)!, goal)} data-done={t.state === "done" || undefined} />)}
    {tasks.map(t => { const s = spot.get(t.n)!; return <g key={t.id} data-task={t.state}><title>{t.title}</title><circle cx={s.x} cy={s.y} r={11} /><text x={s.x} y={s.y + 4}>{t.n}</text></g> })}
    <g data-task={state === "delivered" ? "goal" : "end"}><title>Delivered</title><circle cx={goal.x} cy={goal.y} r={11} /><path className="tick" d={`M${goal.x - 4.5} ${goal.y}l3.2 3.4 6-6.6`} /></g>
  </svg>
}

createRoot(document.getElementById("app")!).render(<App />)
