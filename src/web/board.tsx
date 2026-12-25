/** The quest board, the Leaders of the workspace and their tavern. */
import { memo, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react"
import { levelOf } from "../level.ts"
import type { Leader, Project, Quest, Room, Tavern } from "../types.ts"
import { order, useLive } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { QuestCard } from "./quest.tsx"
import { useJumpSeq } from "./search.tsx"
import { busy, clock, day, Face, Field, go, Icon, mark, needs, over, Person, Sure } from "./ui.tsx"

const tabs = [["board", "Quests"], ["leaders", "Leaders"], ["tavern", "Tavern"]] as const

export function Board({ project, room, view, quest }: { project?: Project; room?: Room; view: string; quest: string }) {
  const live = useLive()
  const guest = live.me?.role === "guest"
  const tab = guest || room ? "board" : view === "leaders" || view === "tavern" ? view : "board"
  const base = room ? `r/${room.id}` : `w/${project!.id}`
  const keys = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
    const next = tabs[(tabs.findIndex(t => t[0] === tab) + (e.key === "ArrowRight" ? 1 : 2)) % 3]![0]
    go(`${base}/${next}`)
    ;(e.currentTarget.querySelector(`[data-tab=${next}]`) as HTMLElement).focus()
  }
  const roomId = room?.id
  const projectId = project?.id
  const boardQuests = useMemo(
    () => live.quest.filter(q => roomId ? q.room === roomId : q.project === projectId),
    [live.quest, roomId, projectId],
  )
  return <>
    <header className="bar-top">
      <button className="icon-button back" aria-label="Back to the chat" onClick={() => go(base)}><Icon name="back" /></button>
      {room || guest ? <h2>Quests</h2> : <nav className="tabs" role="tablist" onKeyDown={keys}>
        {tabs.map(([id, name]) => <button key={id} role="tab" data-tab={id} aria-selected={tab === id} tabIndex={tab === id ? 0 : -1} onClick={() => go(`${base}/${id}`)}>{name}</button>)}
      </nav>}
    </header>
    <div className="panel">
      {tab === "board" ? <Quests quests={boardQuests} chosen={quest} guest={guest} room={room} project={project} />
        : tab === "leaders" ? <Leaders project={project!} chosen={quest} /> : <TavernView project={project!} chosen={quest} />}
    </div>
  </>
}

/** All quest cards share one parent so changing state reorders a card without remounting it. */
const Quests = memo(function Quests({ quests, chosen, guest, room, project }: { quests: Quest[]; chosen: string; guest?: boolean; room?: Room; project?: Project }) {
  const [all, setAll] = useState(false)
  const historyTool = !guest && !room && project ? (
    <div className="board-tools">
      <button type="button" className="quiet board-history" onClick={() => go(`w/${project.id}/history`)}>History</button>
    </div>
  ) : null
  const { flat, hidden } = useMemo(() => {
    const latest = (a: Quest, b: Quest) => (b.n ?? 0) - (a.n ?? 0)
    const delivered = quests.filter(q => q.state === "delivered").sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0))
    const stopped = quests.filter(q => q.state === "stopped").sort(latest)
    const showDelivered = all || delivered.slice(4).some(q => q.id === chosen)
    const showStopped = all || stopped.slice(2).some(q => q.id === chosen)
    const needsTitle = guest ? "Waits for the owner" : "Needs you"
    const groups: [string, Quest[], number][] = [
      [needsTitle, quests.filter(needs).sort(latest), 0],
      ["Under way", quests.filter(q => !needs(q) && (busy(q) || q.state === "paused")).sort(latest), 0],
      ["Open notice", quests.filter(q => !needs(q) && q.state === "posted").sort(latest), 0],
      ["Delivered", showDelivered ? delivered : delivered.slice(0, 4), delivered.length],
      ["Stopped", showStopped ? stopped : stopped.slice(0, 2), stopped.length],
    ]
    const h = delivered.length + stopped.length - groups[3]![1].length - groups[4]![1].length
    const nodes: ReactNode[] = []
    for (const [title, list, total] of groups) {
      if (!list.length) continue
      nodes.push(<h2 key={`head:${title}`} className="group-head" data-needs={(!guest && title === needsTitle) || undefined}>{title}<span>{total || list.length}</span></h2>)
      for (const q of list) nodes.push(<QuestCard key={q.id} q={q} full chosen={q.id === chosen} room={room} />)
    }
    return { flat: nodes, hidden: h }
  }, [quests, chosen, guest, room, all])
  if (!quests.length) return <>{historyTool}<div className="nothing"><img src={mark} alt="" width={56} height={56} /><h3>The board is empty</h3><p>Write what you want in the chat. Each wish becomes a quest here.</p></div></>

  return <div className="board-quests">
    {historyTool}
    {flat}
    {!all && hidden > 0 && <button className="quiet show-older" onClick={() => setAll(true)}>Show {hidden} older</button>}
  </div>
})

function Leaders({ project, chosen }: { project: Project; chosen?: string }) {
  const live = useLive()
  const jumpSeq = useJumpSeq()
  const [flashed, setFlashed] = useState<string>()
  const team = live.leader.filter(l => l.project === project.id).sort((a, b) => b.level - a.level || b.xp - a.xp)
  useEffect(() => {
    if (!chosen) return
    const el = document.querySelector<HTMLElement>(`.leader[data-leader="${CSS.escape(chosen)}"]`)
    if (!el) return
    el.scrollIntoView({ block: "center" })
    setFlashed(undefined)
    let t: ReturnType<typeof setTimeout> | undefined
    const raf = requestAnimationFrame(() => {
      setFlashed(chosen)
      t = setTimeout(() => setFlashed(prev => prev === chosen ? undefined : prev), 2500)
    })
    return () => { cancelAnimationFrame(raf); clearTimeout(t) }
  }, [chosen, jumpSeq, team.length])
  if (!team.length) return <div className="nothing"><span className="face"><Face size={56} /></span><h3>No Leader yet</h3><p>The first quest of this workspace calls one. They stay, learn and grow.</p></div>
  return <>{team.map(l => <LeaderCard key={l.id} l={l} quest={live.quest.find(q => q.id === l.quest && !over(q))} chosen={l.id === chosen} flash={flashed === l.id} />)}</>
}

function LeaderCard({ l, quest, chosen, flash }: { l: Leader; quest?: Quest; chosen?: boolean; flash?: boolean }) {
  const { level, have, need } = levelOf(l.xp)
  return <article className="leader" data-leader={l.id} data-flash={flash || undefined}>
    <header>
      <span className="face"><Face leader={l} size={56} /></span>
      <div>
        <Field value={l.name} save={name => name && order("leader", { id: l.id, name })} aria-label="Name" maxLength={40} />
        <Field value={l.field} save={field => field && order("leader", { id: l.id, field })} aria-label="Field" maxLength={40} />
      </div>
      <p className="level" aria-label={`Level ${level}`}><b>{level}</b><small>level</small></p>
    </header>
    <div className="xp" role="progressbar" aria-label="To the next level" aria-valuenow={have} aria-valuemin={0} aria-valuemax={need}><i style={{ width: `${(have / need) * 100}%` }} /></div>
    <small>{need - have} points to level {level + 1}. A delivered quest gives 10, a hard one 16, a skill that works 5 and a memory that helps 3.</small>
    <small>{l.delivered === 1 ? "1 quest delivered." : `${l.delivered} quests delivered.`} {quest ? <a href={`#w/${quest.project}/quest/${quest.id}`}>Now on quest {quest.n}: {quest.title}</a> : "Free for the next one."}</small>
    <Known title="Memory" empty="Nothing learned yet." items={l.memory.map(m => ({ id: m.id, text: m.text, note: m.from }))} forget={id => order("leader.forget", { id: l.id, memory: id })} open={chosen} />
    <Known title="Skills" empty="No skill yet." items={l.skills.map(s => ({ id: s.id, name: s.name, text: s.text, note: s.tried ? `worked ${s.tried} ${s.tried === 1 ? "time" : "times"}` : "not tried yet" }))} forget={id => order("leader.forget", { id: l.id, skill: id })} open={chosen} />
  </article>
}

function Known({ title, empty, items, forget, open }: { title: string; empty: string; items: { id: string; name?: string; text: string; note?: string }[]; forget: (id: string) => void; open?: boolean }) {
  return <details className="known" open={open || undefined}>
    <summary>{title} <span>{items.length}</span></summary>
    {!items.length && <p><small>{empty}</small></p>}
    <ul>{items.map(x => <li key={x.id}>
      <div>{x.name && <b>{x.name}</b>}<Markdown text={x.text} />{x.note && <small>{x.note}</small>}</div>
      <Sure className="quiet" ask="Forget it?" onYes={() => forget(x.id)}>Forget</Sure>
    </li>)}</ul>
  </details>
}

function TavernView({ project, chosen }: { project: Project; chosen?: string }) {
  const live = useLive()
  const jumpSeq = useJumpSeq()
  const [flashed, setFlashed] = useState<string>()
  const allSaid = useMemo(
    () => live.tavern.filter(t => t.project === project.id).sort((a, b) => a.at - b.at),
    [live.tavern, project.id],
  )
  const said = useMemo(() => {
    const start = Math.max(0, allSaid.length - 100)
    if (!chosen) return allSaid.slice(start)
    const idx = allSaid.findIndex(t => t.id === chosen)
    return idx >= 0 && idx < start ? allSaid.slice(Math.max(0, idx - 10)) : allSaid.slice(start)
  }, [allSaid, chosen])
  const end = useRef<HTMLDivElement>(null)
  const [text, write] = useState("")
  useEffect(() => { if (!chosen) end.current?.scrollIntoView({ block: "nearest" }) }, [said.length, chosen])
  useEffect(() => {
    if (!chosen) return
    const el = document.querySelector<HTMLElement>(`.tavern li[data-tavern="${CSS.escape(chosen)}"]`)
    if (!el) return
    el.scrollIntoView({ block: "center" })
    setFlashed(undefined)
    let t: ReturnType<typeof setTimeout> | undefined
    const raf = requestAnimationFrame(() => {
      setFlashed(chosen)
      t = setTimeout(() => setFlashed(prev => prev === chosen ? undefined : prev), 2500)
    })
    return () => { cancelAnimationFrame(raf); clearTimeout(t) }
  }, [chosen, jumpSeq, said.length])
  const who = (t: Tavern) => t.kind === "leader" ? live.leader.find(l => l.id === t.from || l.name === t.from) : undefined
  const name = (t: Tavern) => t.kind === "ichor" ? "Ichor" : t.kind === "you" ? "You" : t.kind === "god" ? "God" : who(t)?.name ?? t.from
  const send = (e: FormEvent) => { e.preventDefault(); if (text.trim() && order("tavern", { project: project.id, text: text.trim() })) write("") }
  return <div className="tavern">
    {!said.length && <div className="nothing"><img src={mark} alt="" width={56} height={56} /><h3>The tavern is quiet</h3><p>Leaders write here what the others should know. You can write too.</p></div>}
    <ol aria-label="Tavern">
      {said.map((t, i) => { const q = live.quest.find(q => q.id === t.quest); return <li key={t.id} data-kind={t.kind} data-tavern={t.id} data-flash={flashed === t.id || undefined}>
        {(!said[i - 1] || new Date(said[i - 1]!.at).toDateString() !== new Date(t.at).toDateString()) && <p className="day"><span>{day(t.at)}</span></p>}
        <div className="said">
          {t.kind === "leader" ? <span className="face"><Face leader={who(t)} size={30} /></span>
            : t.kind === "you" ? <Person id={live.me?.id ?? t.from} size={30} />
            : <img className="sigil" src={mark} alt="" width={30} height={30} />}
          <div><p className="author"><b>{name(t)}</b>{q && <a href={`#w/${q.project}/quest/${q.id}`}>quest {q.n}</a>}<time>{clock(t.at)}</time></p><Markdown text={t.text} /></div>
        </div>
      </li> })}
    </ol>
    <div ref={end} />
    <form className="stack" onSubmit={send}>
      <textarea value={text} rows={2} maxLength={1000} placeholder="Write to the Leaders" aria-label="Write into the tavern" onChange={e => write(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) send(e) }} />
      <button className="go" disabled={!text.trim()}>Write</button>
    </form>
  </div>
}
