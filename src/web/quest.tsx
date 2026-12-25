/** A quest as a card: who leads it, the way of its tasks, who does what and where, and what a person can do. */
import { useEffect, useRef, useState } from "react"
import type { Leader, Quest, Run, Task } from "../types.ts"
import { order, useLive } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { canOrderSmall, Model, Shots, StartAnyway, TaskCheck, taskModel, taskPartyRow, taskStatus, Wants } from "./promises.tsx"
import { busy, Face, go, Icon, needs, over, safeLink, span, State, Sure, useNow } from "./ui.tsx"

const roles = { scout: "Scout", builder: "Builder", tester: "Tester", repair: "Repair" }
const tasksOf = (all: Task[], q: Quest) => all.filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)

const Thread = ({ run }: { run: Run }) => safeLink(run.link)
  ? <a className="thread" href={safeLink(run.link)} target="_blank" rel="noreferrer" aria-label="Open the thread in T3 Code" title="Open the thread in T3 Code">Thread<Icon name="out" size={12} /></a> : null
function Since({ run }: { run: Run }) { const now = useNow(); return <>{span((run.ended ?? now) - run.started)}</> }
function Age({ q }: { q: Quest }) { const now = useNow(); return q.at ? <small className="age">{span((q.ended ?? now) - q.at)}</small> : null }

/** `full` is the card on the board. In the chat it is short and leads there. */
export function QuestCard({ q, full, open }: { q: Quest; full?: boolean; open?: boolean }) {
  const live = useLive()
  const owner = live.me?.role !== "guest"
  const locked = !!live.project.find(p => p.id === q.project)?.archived
  const tasks = tasksOf(live.task, q), hero = live.leader.find(l => l.id === q.hero)
  const summary = q.state === "delivered" ? q.built : q.plan?.summary
  const card = useRef<HTMLElement>(null)
  const [more, setMore] = useState(!!open)
  useEffect(() => { if (!open || !full) return; setMore(true); card.current?.scrollIntoView({ block: "nearest" }) }, [open, full])
  const board = `w/${q.project}/board/${q.id}`
  return <article ref={card} className="quest" data-state={q.state} data-needs={(owner && !locked && needs(q)) || undefined} data-full={full || undefined}>
    <header>
      {owner && <Face leader={hero} size={full ? 44 : 34} />}
      <div>
        <h3>{q.title}</h3>
        <small>{q.n !== undefined && `Quest ${q.n}`}{hero ? `, ${hero.name}, level ${hero.level}` : q.state === "posted" ? ", waits for a Leader" : ""}</small>
      </div>
    </header>
    <div className="line"><State q={q} guest={!owner} /><Age q={q} /></div>
    {q.why && !over(q) && <p className="why">{q.why}</p>}
    {full && summary && <Markdown text={summary} />}
    {tasks.length > 0 && <Way tasks={tasks} state={q.state} />}
    {full && <Party q={q} tasks={tasks} hero={hero} />}
    {full && q.state === "asking" && q.plan && <>
      <List title="Taken for granted" items={q.plan.assumed} />
      <List title="What can go wrong" items={q.plan.risks} />
    </>}
    {owner && !locked && <Wants q={q} />}
    {owner && !locked && <Orders q={q} full={full} />}
    {full ? owner && <Details q={q} tasks={tasks} open={more} set={setMore} />
      : owner && <button className="quiet open" onClick={() => go(board)}>Open on the quest board</button>}
  </article>
}

function Orders({ q, full }: { q: Quest; full?: boolean }) {
  const [write, setWrite] = useState<"change" | "add">()
  const tell = (what: string, text?: string) => order("quest", { id: q.id, what, text })
  if (q.state === "delivered" || (!full && !canOrderSmall(q))) return null
  const changes = q.state === "asking" || q.state === "push?" || q.state === "stuck"
  const adds = full && (busy(q) || q.state === "posted" || q.state === "paused")
  return <>
    <div className="orders">
      {q.state === "asking" && <button className="go" onClick={() => tell("go")}>Go</button>}
      <StartAnyway q={q} />
      {q.state === "push?" && <button className="go" onClick={() => tell("push")}>Push it</button>}
      {q.state === "paused" && <button className="go" onClick={() => tell("resume")}>Go on</button>}
      {(q.state === "stuck" || q.state === "stopped") && <button className="go" onClick={() => tell("again")}>Try again</button>}
      {changes && <button aria-expanded={write === "change"} onClick={() => setWrite(write === "change" ? undefined : "change")}>Change something</button>}
      {adds && <button aria-expanded={write === "add"} onClick={() => setWrite(write === "add" ? undefined : "add")}>Add something</button>}
      {full && ["posted", "planning", "working", "judging"].includes(q.state) && <button onClick={() => tell("pause")}>Pause</button>}
      {full && q.state !== "stopped" && <Sure className="quiet" ask="Stop it?" onYes={() => tell("stop")}>Stop</Sure>}
    </div>
    {write && <form className="stack" onSubmit={e => {
      e.preventDefault()
      const text = String(new FormData(e.currentTarget).get("text")).trim()
      // Only a plan that waits for a Go can be changed; everywhere else the words are added to the quest.
      if (text && tell(write === "change" && q.state === "asking" ? "change" : "say", text)) setWrite(undefined)
    }}>
      <textarea name="text" rows={3} autoFocus maxLength={8000} aria-label={write === "change" ? "What to change" : "What to add"} placeholder={write === "change" ? "What should be different?" : "What else should the Leader know or do?"}
        onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form!.requestSubmit() } if (e.key === "Escape") { e.stopPropagation(); setWrite(undefined) } }} />
      <div className="orders"><button className="go">Send</button><button type="button" onClick={() => setWrite(undefined)}>Cancel</button></div>
    </form>}
  </>
}

/** Everybody who works on it now, what each does, and on which server. */
function Party({ q, tasks, hero }: { q: Quest; tasks: Task[]; hero?: Leader }) {
  if (over(q)) return null
  const rows: { key: string; role: string; what: string; run: Run }[] = []
  if (q.leader && !q.leader.ended) rows.push({ key: "leader", role: hero?.name ?? "Leader", what: q.state === "planning" ? "Plans the way" : "Leads the party", run: q.leader })
  for (const t of tasks) { const row = taskPartyRow(t, roles[t.role ?? "builder"]); if (row) rows.push(row) }
  if (q.judge && !q.judge.ended) rows.push({ key: "judge", role: "Judge", what: `Tries to break it, round ${q.round}`, run: q.judge })
  if (!rows.length) return null
  return <ul className="party" aria-label="The party">
    {rows.map(r => <li key={r.key}>
      <b>{r.role}</b><span>{r.what}</span>
      <small>on {r.run.server}, <Since run={r.run} />{r.run.model && <> · <Model model={r.run.model} /></>}</small><Thread run={r.run} />
    </li>)}
  </ul>
}

function Details({ q, tasks, open, set }: { q: Quest; tasks: Task[]; open: boolean; set: (v: boolean) => void }) {
  const done = tasks.filter(t => t.state === "done").length
  return <div className="details">
    <button className="quiet fold" aria-expanded={open} onClick={() => set(!open)}><Icon name="down" size={14} />Details{tasks.length ? `, ${done} of ${tasks.length} tasks done` : ""}{q.round > 1 ? `, judge round ${q.round}` : ""}</button>
    {open && <div>
      <h4>Goal</h4><Markdown text={q.goal} />
      {q.state === "delivered" && q.plan?.summary && <><h4>Plan</h4><Markdown text={q.plan.summary} /></>}
      {!!q.words?.length && <><h4>Your words</h4>{q.words.map((w, i) => <blockquote key={i}>{w}</blockquote>)}</>}
      {tasks.length > 0 && <><h4>Tasks</h4><ol className="tasks">{tasks.map(t => <li key={t.id} data-task={t.state}>
        <b>{t.n}. {t.title}</b>
        <small>{roles[t.role ?? "builder"]}, {taskStatus(t)}{t.run && <> on {t.run.server}, <Since run={t.run} /></>}{taskModel(t) && <> · <Model model={taskModel(t)} /></>}{t.tries > 1 && `, try ${t.tries}`} {t.run && <Thread run={t.run} />}</small>
        {t.done_means && <small>Done means: {t.done_means}</small>}
        <TaskCheck t={t} />
        {t.why && <p className="why">{t.why}</p>}
        {t.summary && <Markdown text={t.summary} />}
      </li>)}</ol></>}
      {(q.leader || q.judge) && <><h4>Threads</h4><ul className="threads">
        {q.leader && <li>Leader on {q.leader.server}, <Since run={q.leader} />{q.leader.model && <> · <Model model={q.leader.model} /></>} <Thread run={q.leader} /></li>}
        {q.judge && <li>Judge, round {q.round}, on {q.judge.server}, <Since run={q.judge} />{q.judge.model && <> · <Model model={q.judge.model} /></>} <Thread run={q.judge} /></li>}
      </ul></>}
      <List title="Tests" items={q.plan?.tests} />
      <List title="What the Judge saw" items={q.evidence} />
      <Shots shots={q.shots} />
      {q.why && over(q) && <p className="why">{q.why}</p>}
      {q.commit && <p><small>Commit <code>{q.commit.slice(0, 9)}</code></small></p>}
    </div>}
  </div>
}
const List = ({ title, items }: { title: string; items?: string[] }) => items?.length ? <><h4>{title}</h4><ul>{items.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul></> : null

/**
 * The tasks as a way from the start to the delivery, which fills with ichor as they get done.
 * What stands above each other runs at the same time.
 */
export function Way({ tasks, state }: { tasks: Task[]; state: Quest["state"] }) {
  const deep = new Map<number, number>()
  const depth = (t: Task, seen: number[] = []): number => {
    const old = deep.get(t.n)
    if (old !== undefined) return old
    const d = Math.max(0, ...t.after.filter(n => !seen.includes(n)).map(n => { const x = tasks.find(y => y.n === n); return x ? depth(x, [...seen, t.n]) + 1 : 0 }))
    deep.set(t.n, d)
    return d
  }
  const columns: Task[][] = []
  for (const t of tasks) (columns[depth(t)] ??= []).push(t)
  const way = columns.filter(Boolean)
  const rows = Math.max(...way.map(c => c.length)), end = way.length + 1
  const W = 320, H = rows * 30 + 8, step = Math.min(72, (W - 28) / end)
  const x = (d: number) => 14 + d * step, y = (c: Task[], i: number) => H / 2 + (i - (c.length - 1) / 2) * 30
  const spot = new Map(way.flatMap((c, d) => c.map((t, i) => [t.n, { x: x(d + 1), y: y(c, i) }] as const)))
  const start = { x: x(0), y: H / 2 }, goal = { x: x(end), y: H / 2 }
  const curve = (a: { x: number; y: number }, b: { x: number; y: number }) => `M${a.x} ${a.y}C${(a.x + b.x) / 2} ${a.y} ${(a.x + b.x) / 2} ${b.y} ${b.x} ${b.y}`
  const last = tasks.filter(t => !tasks.some(o => o.after.includes(t.n)))
  const delivered = state === "delivered"
  const flow = (to: Task) => delivered || to.state === "done" ? "done" : to.state === "running" ? "running" : undefined
  return <svg className="way" viewBox={`0 0 ${W} ${H}`} style={{ maxHeight: H * 1.15 }} preserveAspectRatio="xMinYMid meet" role="img" aria-label={`The way: ${tasks.map(t => `${t.n}. ${t.title}, ${t.state}`).join("; ")}`}>
    {tasks.filter(t => !t.after.some(n => spot.has(n))).map(t => <path key={`s-${t.n}`} d={curve(start, spot.get(t.n)!)} data-flow={flow(t)} />)}
    {tasks.flatMap(t => t.after.map(n => { const a = spot.get(n), b = spot.get(t.n); return a && b && <path key={`${n}-${t.n}`} d={curve(a, b)} data-flow={flow(t)} /> }))}
    {last.map(t => <path key={`e-${t.n}`} d={curve(spot.get(t.n)!, goal)} data-flow={delivered ? "done" : state === "judging" || state === "pushing" || state === "push?" || state === "going" ? "running" : undefined} />)}
    <path className="start" d={`M${start.x - 5} ${start.y - 6}l9 6-9 6z`} />
    {tasks.map(t => { const s = spot.get(t.n)!; return <g key={t.id} data-task={delivered ? "done" : t.state}><title>{`${t.title}: ${t.state}`}</title><circle cx={s.x} cy={s.y} r={10} /><text x={s.x} y={s.y + 3.8}>{t.n}</text></g> })}
    <g className="goal" data-task={delivered ? "done" : state === "judging" || state === "pushing" || state === "going" ? "running" : "waiting"}><title>Delivered</title>
      <path className="gem" d={`M${goal.x} ${goal.y - 12}l12 12-12 12-12-12z`} /><path className="tick" d={`M${goal.x - 4.5} ${goal.y}l3.2 3.4 6-6.6`} /></g>
  </svg>
}
