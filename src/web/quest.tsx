/** A quest as a card: state first, the way of its tasks, the party, the Judge's rounds, and what a person can do. */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import type { Leader, Quest, Role, Room, Run, Task } from "../types.ts"
import { order, useLeader, useProjectArchived, useRole, useTasks } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { canOrderSmall, isBehind, StartAnyway, Wants } from "./promises.tsx"
import { busy, Face, Icon, isShortCheck, needs, over, safeLink, span, State, StateIcon, Sure, useNow } from "./ui.tsx"
import { formatModel, RoleIcon, roleNames, Way } from "./way.tsx"

export const questPath = (q: Quest, room?: Room) => room ? `r/${room.id}/quest/${q.id}` : `w/${q.project}/quest/${q.id}`

export const Thread = ({ run }: { run: Run }) => safeLink(run.link)
  ? <a className="thread" href={safeLink(run.link)} target="_blank" rel="noreferrer" aria-label="Open the thread in T3 Code" title="Open the thread in T3 Code">Thread<Icon name="out" size={12} /></a> : null
export function Since({ run }: { run: Run }) { const now = useNow(); return <>{span((run.ended ?? now) - run.started)}</> }
export function Age({ q }: { q: Quest }) { const now = useNow(); return q.at ? <small className="age">{span((q.ended ?? now) - q.at)}</small> : null }

export function StateBand({ q, owner, locked, tell, large }: { q: Quest; owner: boolean; locked?: boolean; tell: (what: string, text?: string) => boolean; large?: boolean }) {
  const showCta = owner && !locked && needs(q) && !q.wants
  return <div className="quest-band" data-large={large || undefined}>
    <State q={q} guest={!owner} large />
    <div className="quest-band-side">
      <Age q={q} />
      {showCta && q.state === "asking" && <button className="go quest-cta" onClick={() => tell("go")}>Go</button>}
      {showCta && q.state === "push?" && <button className="go quest-cta" onClick={() => tell("push")}>Push it</button>}
      {showCta && q.state === "stuck" && <button className="go quest-cta" onClick={() => tell("again")}>Try again</button>}
    </div>
  </div>
}

const leaderActivity: Record<Quest["state"], string> = {
  posted: "Ready to claim",
  planning: "Plans the way",
  asking: "Waits for your Go",
  working: "Leads the party",
  judging: "Stands before the Judge",
  "push?": "Ready to push to main",
  pushing: "Pushes to main",
  going: "Watches it go live",
  delivered: "Delivered",
  stuck: "Blocked, waits for you",
  paused: "Paused",
  stopped: "Stopped",
}

/** `full` is the card on the board. In the chat it is smaller and leads to the quest page. */
export const QuestCard = memo(function QuestCard({ q, full, chosen, room, hideBuilt, guest }: { q: Quest; full?: boolean; chosen?: boolean; room?: Room; hideBuilt?: boolean; guest?: boolean }) {
  const role = useRole()
  const owner = guest !== undefined ? !guest : role !== "guest"
  const locked = useProjectArchived(q.project)
  const canAct = owner && !locked
  const tasks = useTasks(q.id)
  const hero = useLeader(q.hero)
  const card = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!chosen || !full) return
    card.current?.scrollIntoView({ block: "nearest" })
  }, [chosen, full])

  const tell = useCallback((what: string, text?: string) => order("quest", { id: q.id, what, text }), [q.id])
  const href = `#${questPath(q, room)}`
  const showCta = canAct && needs(q)
  const summary = q.state === "delivered" ? (hideBuilt ? undefined : q.built) : q.plan?.summary

  return <article
    ref={card}
    className="quest"
    data-quest={q.id}
    data-state={q.state}
    data-needs={showCta || undefined}
    data-full={full || undefined}
    data-chosen={chosen || undefined}
    data-guest={!owner || undefined}
  >
    <StateBand q={q} owner={owner} locked={locked} tell={tell} />

    <header className="quest-head">
      {owner && <span className="face"><Face leader={hero} size={full ? 42 : 34} /></span>}
      <div className="quest-id">
        <h3>{owner ? <a className="quest-title-link" href={href} aria-current={chosen ? "page" : undefined}>{q.title}</a> : q.title}</h3>
        <small className="quest-sub">
          {q.n !== undefined && <span>Quest {q.n}</span>}
          {owner && (hero
            ? <span>{hero.name}, Lv {hero.level}</span>
            : q.state === "posted" ? <span>Waits for a Leader</span> : null)}
          {q.commit && q.state === "delivered" && <code>{q.commit.slice(0, 7)}</code>}
        </small>
      </div>
    </header>

    {q.why && !over(q) && <Clamp text={q.why} className="why" limit={full ? 320 : 180} plain />}

    {summary && (full || q.state === "asking" || q.state === "delivered" || !owner) &&
      <Clamp text={summary} className="quest-summary" limit={full ? 360 : 180} />}

    <Way tasks={tasks} state={q.state} compact={!full} guest={!owner} />

    {q.state === "asking" && q.plan && (q.plan.assumed.length > 0 || q.plan.risks.length > 0) && <div className="quest-decide">
      <ClampList title="Taken for granted" items={q.plan.assumed} max={full ? 6 : 2} limitChars={full ? 180 : 120} />
      <ClampList title="What can go wrong" items={q.plan.risks} max={full ? 6 : 2} limitChars={full ? 180 : 120} />
    </div>}

    {q.state === "push?" && !!q.evidence?.length && <div className="quest-decide">
      <ClampList title="What the Judge saw" items={q.evidence} max={full ? 3 : 1} limitChars={full ? 200 : 140} />
    </div>}

    {full && owner && <Party q={q} tasks={tasks} hero={hero} />}
    {full && owner && <JudgeRounds q={q} />}

    {canAct && <Wants q={q} />}
    {canAct && <Orders q={q} full={full} tell={tell} />}

    {owner && <a className="button quiet open" href={href} aria-current={chosen ? "page" : undefined}>Open the quest</a>}
  </article>
})

function Clamp({ text, limit, className, plain }: { text: string; limit: number; className?: string; plain?: boolean }) {
  const [open, setOpen] = useState(false)
  const long = text.length > limit || text.split("\n").length > (limit > 240 ? 6 : 4)
  const shown = long && !open ? `${text.slice(0, limit - 10).trimEnd()}…` : text
  return <div className={`clamp ${className ?? ""}`}>
    {plain ? <p>{shown}</p> : <Markdown text={shown} />}
    {long && <button type="button" className="quiet more-btn" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? "Show less" : "Show all"}</button>}
  </div>
}

function ClampList({ title, items, max, limitChars = 150 }: { title: string; items?: string[]; max: number; limitChars?: number }) {
  const [open, setOpen] = useState(false)
  if (!items?.length) return null
  const hasLong = items.slice(0, max).some(x => x.length > limitChars)
  const clipped = items.length > max || hasLong
  const shown = open ? items : items.slice(0, max).map(x => x.length > limitChars ? `${x.slice(0, limitChars - 1).trimEnd()}…` : x)
  return <div className="quest-list">
    <h4>{title}</h4>
    <ul>{shown.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul>
    {clipped && <button type="button" className="quiet more-btn" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      {open ? "Show less" : items.length > max ? `Show all (${items.length})` : "Show all"}
    </button>}
  </div>
}

export function Orders({ q, full, tell }: { q: Quest; full?: boolean; tell: (what: string, text?: string) => boolean }) {
  const [write, setWrite] = useState<"change" | "add">()
  const [draft, setDraft] = useState("")
  if (q.state === "delivered" || (!full && !canOrderSmall(q))) return null
  const changes = q.state === "asking" || q.state === "push?" || q.state === "stuck"
  const adds = full && (busy(q) || q.state === "posted" || q.state === "paused")
  const hasRow = isBehind(q)
    || (full && (q.state === "paused" || q.state === "stopped"))
    || changes || adds
    || (full && ["posted", "planning", "working", "judging"].includes(q.state))
    || (full && q.state !== "stopped")
  if (!hasRow && !write) return null

  return <>
    <div className="orders">
      <StartAnyway q={q} />
      {q.state === "paused" && <button className="go" onClick={() => tell("resume")}>Go on</button>}
      {q.state === "stopped" && <button className="go" onClick={() => tell("again")}>Try again</button>}
      {changes && <button aria-expanded={write === "change"} onClick={() => setWrite(write === "change" ? undefined : "change")}>Change something</button>}
      {adds && <button aria-expanded={write === "add"} onClick={() => setWrite(write === "add" ? undefined : "add")}>Add something</button>}
      {full && ["posted", "planning", "working", "judging"].includes(q.state) && <button onClick={() => tell("pause")}>Pause</button>}
      {full && q.state !== "stopped" && <Sure className="quiet" ask="Stop it?" onYes={() => tell("stop")}>Stop</Sure>}
    </div>
    {write && <form className="stack" onSubmit={e => {
      e.preventDefault()
      const text = draft.trim()
      // Only a plan that waits for a Go can be changed; everywhere else the words are added to the quest.
      if (text && tell(write === "change" && q.state === "asking" ? "change" : "say", text)) {
        setDraft("")
        setWrite(undefined)
      }
    }}>
      <textarea
        name="text"
        rows={3}
        autoFocus
        maxLength={8000}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        aria-label={write === "change" ? "What to change" : "What to add"}
        placeholder={write === "change" ? "What should be different?" : "What else should the Leader know or do?"}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form!.requestSubmit() }
          if (e.key === "Escape") { e.stopPropagation(); setWrite(undefined) }
        }}
      />
      <div className="orders"><button className="go" disabled={!draft.trim()}>Send</button><button type="button" onClick={() => setWrite(undefined)}>Cancel</button></div>
    </form>}
  </>
}

/** Everybody who stands in the party now: Leader with picture, running tasks, and active Judge. */
export const Party = memo(function Party({ q, tasks, hero, large }: { q: Quest; tasks: Task[]; hero?: Leader; large?: boolean }) {
  if (over(q)) return null
  type Row = { key: string; kind: "leader" | "task" | "helper" | "judge"; role?: Role; name: string; what: string; run?: Run; active?: boolean }
  const rows: Row[] = []

  const short = isShortCheck(q)
  if (hero || (q.leader && !q.leader.ended)) {
    rows.push({
      key: "leader",
      kind: "leader",
      name: hero ? `${hero.name}` : "Leader",
      what: short ? "Waits for the short check" : leaderActivity[q.state],
      run: q.leader,
      active: !!q.leader && !q.leader.ended,
    })
  }
  for (const t of tasks) {
    if (t.check && !t.check.ended) {
      rows.push({
        key: `${t.id}-check`,
        kind: "helper",
        role: "tester",
        name: "Helper",
        what: `Work of task ${t.n} is being checked`,
        run: t.check,
        active: true,
      })
    } else if (t.state === "running") {
      rows.push({
        key: t.id,
        kind: "task",
        role: t.role ?? "builder",
        name: `${roleNames[t.role ?? "builder"]} #${t.n}`,
        what: t.title,
        run: t.run,
        active: true,
      })
    }
  }
  if (short) {
    rows.push({
      key: "short-check",
      kind: "helper",
      role: "tester",
      name: "Helper",
      what: "Checks what came together",
      run: q.judge,
      active: true,
    })
  } else if ((q.judge && !q.judge.ended) || q.state === "judging") {
    rows.push({
      key: "judge",
      kind: "judge",
      name: "Judge",
      what: `Tries to break it, round ${q.round}`,
      run: q.judge,
      active: true,
    })
  }
  if (!rows.length) return null

  const activeCount = rows.filter(r => r.active).length
  return <section className="party-box" data-large={large || undefined} aria-label="The party">
    <header className="section-label"><span>Party</span>{activeCount > 0 && <small>{activeCount} active</small>}</header>
    <ul className="party">
      {rows.map(r => <li key={r.key} data-kind={r.kind} data-active={r.active || undefined}>
        <div className="party-who">
          {r.kind === "leader" ? <span className="face"><Face leader={hero} size={large ? 36 : 28} /></span>
            : r.kind === "judge" ? <span className="party-emblem" data-kind="judge"><StateIcon state="judging" size={large ? 18 : 15} /></span>
            : <span className="party-emblem" data-kind={r.kind}><RoleIcon role={r.role ?? "builder"} size={large ? 16 : 14} /></span>}
        </div>
        <div className="party-body">
          <p className="party-top">
            <b>{r.name}</b>
            {r.active && <i className="party-live" aria-label="active" />}
            {r.run && <Thread run={r.run} />}
          </p>
          <p className="party-what">{r.what}</p>
          {r.run && <small className="party-meta">
            <span>on {r.run.server}</span>
            <span><Since run={r.run} /></span>
            {r.run.model && <code title={r.run.model}>{formatModel(r.run.model)}</code>}
          </small>}
        </div>
      </li>)}
    </ul>
  </section>
})

type RoundMark = { key: string; n: number; verdict: "passed" | "back" | "running"; why?: string; server?: string; evidence?: string[]; run?: Run }

export function extractRounds(q: Quest): RoundMark[] {
  const fromEvents: RoundMark[] = []
  const events = q.events ?? []

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (e.what === "judge") {
      fromEvents.push({ key: `e-${i}`, n: e.n ?? 1, verdict: "running", server: e.server })
    } else if (e.what === "lost" && e.who === "judge") {
      const idx = fromEvents.findLastIndex(r => r.verdict === "running")
      if (idx >= 0) fromEvents.splice(idx, 1)
    } else if (e.what === "back" || e.what === "passed") {
      const n = e.n ?? 1
      const open = [...fromEvents].reverse().find(r => r.n === n && r.verdict === "running")
      if (open) {
        open.verdict = e.what
        if (e.why) open.why = e.why
        if (e.server) open.server = e.server
      } else {
        fromEvents.push({ key: `e-${i}`, n, verdict: e.what, why: e.why, server: e.server })
      }
    }
  }

  const inJudgeTrial = q.state === "judging" && !isShortCheck(q)

  if (fromEvents.length) {
    const lastPassed = [...fromEvents].reverse().find(r => r.verdict === "passed")
    if (lastPassed && q.evidence?.length) lastPassed.evidence = q.evidence
    if (inJudgeTrial) {
      const running = [...fromEvents].reverse().find(r => r.verdict === "running")
      if (running && q.judge && !q.judge.ended) running.run = q.judge
    }
    // Drop running marks when not in a Judge trial (including during a short check).
    return inJudgeTrial ? fromEvents : fromEvents.filter(r => r.verdict !== "running")
  }

  // Fallback for older quests without q.events judge entries.
  const legacy: RoundMark[] = []
  for (let i = 0; i < (q.found?.length ?? 0); i++) {
    const raw = q.found![i]!
    const m = /^Round\s+(\d+)\s*:\s*(.*)$/is.exec(raw)
    legacy.push({ key: `f-${i}`, n: m ? Number(m[1]) : i + 1, verdict: "back", why: (m ? m[2] : raw)!.trim() })
  }
  if (inJudgeTrial) {
    legacy.push({ key: `j-${q.round}`, n: q.round || legacy.length + 1, verdict: "running", server: q.judge?.server, run: q.judge })
  } else if (q.evidence?.length || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered") {
    const n = Math.max(q.round || 1, legacy.length + 1)
    legacy.push({ key: `p-${n}`, n, verdict: "passed", server: (isShortCheck(q) ? q.short?.by?.server : undefined) ?? q.judge?.server, evidence: q.evidence })
  }
  return legacy
}

export const JudgeRounds = memo(function JudgeRounds({ q, large, showReasons }: { q: Quest; large?: boolean; showReasons?: boolean }) {
  const rounds = useMemo(() => extractRounds(q), [q])
  const [pinnedKey, setPinnedKey] = useState<string | null>(null)
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  const refs = useRef(new Map<string, HTMLButtonElement>())
  const panelId = useId()

  useEffect(() => {
    if (pinnedKey && !rounds.some(r => r.key === pinnedKey)) setPinnedKey(null)
    if (focusedKey && !rounds.some(r => r.key === focusedKey)) setFocusedKey(null)
  }, [rounds, pinnedKey, focusedKey])

  if (!rounds.length) return null
  const activeKey = pinnedKey ?? (focusedKey && focusedKey !== dismissedKey ? focusedKey : null)
  const active = activeKey ? rounds.find(r => r.key === activeKey) : undefined
  const inlineReasons = showReasons ? rounds.filter(r => r.why && r.key !== active?.key) : []

  const close = (key?: string) => {
    setPinnedKey(null)
    if (key ?? focusedKey) setDismissedKey(key ?? focusedKey)
  }

  const move = (idx: number, delta: number) => {
    const next = rounds[(idx + delta + rounds.length) % rounds.length]!
    setDismissedKey(null)
    if (pinnedKey !== null) setPinnedKey(next.key)
    setFocusedKey(next.key)
    refs.current.get(next.key)?.focus()
  }

  return <section className="rounds" data-large={large || undefined} aria-label="Judge rounds">
    <div className="rounds-row">
      <span className="rounds-label">Judge</span>
      <div className="rounds-marks">
        {rounds.map((r, i) => {
          const isOpen = active?.key === r.key
          const text = r.verdict === "passed" ? "Passed" : r.verdict === "back" ? "Sent back" : "In trial"
          return <button
            key={r.key}
            ref={el => { if (el) refs.current.set(r.key, el); else refs.current.delete(r.key) }}
            type="button"
            className="round-mark"
            data-verdict={r.verdict}
            aria-expanded={isOpen}
            aria-controls={isOpen ? panelId : undefined}
            aria-label={`Judge round ${r.n}: ${text}${r.why ? `, ${r.why}` : ""}`}
            onClick={() => {
              if (pinnedKey === r.key) { setPinnedKey(null); setDismissedKey(r.key) }
              else { setDismissedKey(null); setPinnedKey(r.key) }
            }}
            onFocus={() => { setFocusedKey(r.key); if (dismissedKey !== r.key) setDismissedKey(null) }}
            onBlur={e => {
              if (!e.currentTarget.closest(".rounds")?.contains(e.relatedTarget as Node | null)) {
                setFocusedKey(null)
                setDismissedKey(null)
              }
            }}
            onKeyDown={e => {
              if (e.key === "ArrowRight") { e.preventDefault(); move(i, 1) }
              else if (e.key === "ArrowLeft") { e.preventDefault(); move(i, -1) }
              else if (e.key === "Escape" && active) { e.preventDefault(); e.stopPropagation(); close(r.key) }
            }}
          >
            <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
              {r.verdict === "passed" ? <path d="M2 6.3l2.7 2.7 5.3-5.6" />
                : r.verdict === "back" ? <path d="M9.5 3.5L6 6l3.5 2.5 M5.5 3.5L2 6l3.5 2.5" />
                : <path d="M6 1.5L10.5 6 6 10.5 1.5 6z" />}
            </svg>
            <span>R{r.n} {text}</span>
          </button>
        })}
      </div>
    </div>
    {active && <div id={panelId} className="round-detail" role="region" aria-label={`Judge round ${active.n} verdict`} data-verdict={active.verdict}>
      <header>
        <b>Round {active.n} — {active.verdict === "passed" ? "Passed" : active.verdict === "back" ? "Sent back" : "Trial in progress"}</b>
        {active.server && <small>on {active.server}</small>}
        {active.run && <small><Since run={active.run} /></small>}
        {active.run && <Thread run={active.run} />}
        <button type="button" className="icon-button way-close" aria-label="Close round details" onClick={() => close(active.key)}><Icon name="close" size={14} /></button>
      </header>
      {active.why && <div className="why"><Markdown text={active.why} /></div>}
      {active.verdict === "passed" && !!active.evidence?.length && <ul>
        {active.evidence.slice(0, 4).map((ev, i) => <li key={i}><Markdown text={ev} /></li>)}
      </ul>}
      {active.verdict === "passed" && !active.evidence?.length && <p className="dim">Passed the Judge.</p>}
    </div>}
    {inlineReasons.length > 0 && <ul className="round-reasons">
      {inlineReasons.map(r => <li key={r.key} data-verdict={r.verdict}>
        <b>Round {r.n} — {r.verdict === "back" ? "Sent back" : r.verdict === "passed" ? "Passed" : "In trial"}</b>
        <div className="why"><Markdown text={r.why!} /></div>
      </li>)}
    </ul>}
  </section>
})

export { Way }
