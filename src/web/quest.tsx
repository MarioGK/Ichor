/** A quest as a card: title with Leader sigil, NowNext, StepLine, one main button, quiet other actions, link to the quest, and closed Details. */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { sortsThroughGod } from "../additions.ts"
import { can } from "../rights.ts"
import { hide } from "../secret.ts"
import { say, usual, type ActionWhat, type Usual } from "../status.ts"
import type { Leader, Message, Project, Quest, Role, Room, Run, Task } from "../types.ts"
import { order, useAllTasks, useLeader, useLive, useProjectArchived, useRole, useTasks } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { MainButton, NowNext, StepLine } from "./now.tsx"
import { canOrderSmall, isBehind, StartAnyway } from "./promises.tsx"
import { CardProofLine } from "./proof.tsx"
import { questPath, busy, Face, Icon, isShortCheck, over, safeLink, span, State, StateIcon, Sure, useNow, WorkspaceLogo } from "./ui.tsx"
import { formatModel, RoleIcon, roleNames, Way } from "./way.tsx"

export { questPath } from "./ui.tsx"

export type QuestAddition =
  | { id: string; kind: "sorting"; text: string }
  | { id: string; kind: "next"; text: string; quest?: Quest; href?: string }

/**
 * Status lines for additions to quest `q` (live messages with `about === q.id` plus optional optimistic pending text).
 * - Open addition note -> "sorting" with the words.
 * - Settled as another quest (next quest or follow-up) -> "next" linking to that quest.
 * - Settled into THIS quest -> omitted (the words are now in the quest).
 */
export function questAdditions(
  q: Pick<Quest, "id" | "words">,
  messages: readonly Message[] = [],
  quests: readonly Quest[] = [],
  room?: Room,
  pending: readonly string[] = [],
): QuestAddition[] {
  const out: QuestAddition[] = []
  const seenTexts = new Set<string>()
  const aboutMsgs = messages
    .filter(m => m.from === "you" && !m.wake && m.about === q.id)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  for (const m of aboutMsgs) {
    const trimmed = m.text.trim()
    if (trimmed) seenTexts.add(trimmed)
    if (m.note === "open") {
      out.push({ id: m.id, kind: "sorting", text: m.text })
    } else if (m.note === "done") {
      const targetId = m.became?.quest ?? (m.became?.kind === "quest" ? m.quest : undefined)
      if (targetId && targetId !== q.id) {
        const target = quests.find(o => o.id === targetId)
        out.push({
          id: m.id,
          kind: "next",
          text: m.text,
          quest: target,
          href: target ? `#${questPath(target, room)}` : undefined,
        })
      }
    }
  }
  for (let i = 0; i < pending.length; i++) {
    const text = pending[i]!.trim()
    if (!text || seenTexts.has(text) || q.words?.includes(text)) continue
    out.push({ id: `pending-${i}`, kind: "sorting", text })
  }
  return out
}

export const Thread = ({ run }: { run: Run }) => safeLink(run.link)
  ? <a className="thread" href={safeLink(run.link)} target="_blank" rel="noreferrer" aria-label="Open the thread in T3 Code" title="Open the thread in T3 Code">Thread<Icon name="out" size={12} /></a> : null
export function Since({ run, now }: { run: Run; now?: number }) {
  if (run.ended !== undefined) return <>{span(Math.max(0, run.ended - run.started))}</>
  if (now !== undefined) return <>{span(Math.max(0, now - run.started))}</>
  return <SinceLive run={run} />
}
function SinceLive({ run }: { run: Run }) { const now = useNow(); return <>{span(Math.max(0, (run.ended ?? now) - run.started))}</> }
export function Age({ q, now }: { q: Quest; now?: number }) {
  if (now !== undefined) return q.at ? <small className="age">{span(Math.max(0, (q.ended ?? now) - q.at))}</small> : null
  if (over(q) && q.ended !== undefined) return q.at ? <small className="age">{span(Math.max(0, q.ended - q.at))}</small> : null
  return <AgeLive q={q} />
}
function AgeLive({ q }: { q: Quest }) { const now = useNow(); return q.at ? <small className="age">{span(Math.max(0, (q.ended ?? now) - q.at))}</small> : null }

const leaderActivity: Record<Quest["state"], string> = {
  posted: "Ready to claim",
  planning: "Plans the way",
  asking: "Waits for your Go",
  working: "Leads the party",
  judging: "With the Angel",
  "push?": "Ready to add to the project",
  pushing: "Adds to the project",
  going: "Watches it go live",
  delivered: "Delivered",
  stuck: "Blocked, waits for you",
  paused: "Paused",
  stopped: "Stopped",
}

export type QuestCardViewProps = {
  q: Quest
  tasks: Task[]
  hero?: Leader
  project?: Project
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
  owner: boolean
  locked?: boolean
  full?: boolean
  chosen?: boolean
  room?: Room
  messages?: Message[]
  quests?: Quest[]
  hideBuilt?: boolean
  tell: (what: string, text?: string) => boolean
  now?: number
}

/** Pure card view so tests can render every state directly without browser globals. */
export const QuestCardView = memo(function QuestCardView({
  q,
  tasks,
  hero,
  project,
  usualMap,
  titleOf,
  owner,
  locked,
  full,
  chosen,
  room,
  messages,
  quests,
  hideBuilt,
  tell,
  now,
}: QuestCardViewProps) {
  const canAct = owner && !locked
  const card = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!chosen || !full) return
    card.current?.scrollIntoView({ block: "nearest" })
  }, [chosen, full])

  const status = useMemo(
    () => say(q, tasks, {
      guest: !owner,
      ask: project ? project.push === "ask" : undefined,
      live: !!project?.live,
      archived: !!locked,
      title: titleOf,
      now,
    }),
    [q, tasks, owner, project?.push, project?.live, locked, titleOf, now],
  )

  const href = `#${questPath(q, room)}`
  const showNeeds = canAct && status.needs

  return <article
    ref={card}
    className="quest"
    data-quest={q.id}
    data-state={q.state}
    data-group={status.group}
    data-needs={showNeeds || undefined}
    data-full={full || undefined}
    data-chosen={chosen || undefined}
    data-guest={!owner || undefined}
  >
    <header className="quest-card-top">
      {owner && <span className="face"><Face leader={hero} size={full ? 40 : 34} /></span>}
      <div className="quest-id">
        <div className="quest-card-meta">
          {room && project && <span className="quest-space"><WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={16} surface="plate" /><span>{project.name}</span></span>}
          {q.n !== undefined && <span className="quest-card-num">Quest {q.n}</span>}
          <State q={q} guest={!owner} waiting={status.group === "wait"} />
          {owner && <Age q={q} now={now} />}
        </div>
        <h3>{owner ? <a className="quest-title-link" href={href} aria-current={chosen ? "page" : undefined}>{q.title}</a> : q.title}</h3>
      </div>
    </header>

    <NowNext status={status} />

    <StepLine q={q} tasks={tasks} usualMap={usualMap} guest={!owner} now={now} />

    {q.state === "asking" && q.plan?.summary && (
      <Clamp text={q.plan.summary} className="quest-summary" limit={full ? 360 : 180} />
    )}

    {owner && q.state === "asking" && q.plan && (q.plan.assumed.length > 0 || q.plan.risks.length > 0) && <div className="quest-decide">
      <ClampList title="Taken for granted" items={q.plan.assumed} max={full ? 6 : 2} limitChars={full ? 180 : 120} />
      <ClampList title="What can go wrong" items={q.plan.risks} max={full ? 6 : 2} limitChars={full ? 180 : 120} />
    </div>}

    {owner && (q.state === "push?" || q.state === "going" || q.state === "delivered") && (
      <CardProofLine q={q} tasks={tasks} href={href} />
    )}

    {owner && q.state === "push?" && !!q.evidence?.length && <div className="quest-decide">
      <ClampList title="What the Angel saw" items={q.evidence} max={full ? 3 : 1} limitChars={full ? 200 : 140} />
    </div>}

    {q.state === "delivered" && !hideBuilt && q.built && (
      <Clamp text={q.built} className="quest-summary" limit={full ? 360 : 180} />
    )}

    <MainButton q={q} status={status} tell={tell} canAct={canAct} />

    {canAct && <Orders q={q} full={full} tell={tell} mainAction={status.act?.what} quiet messages={messages} quests={quests} room={room} />}

    {owner && <div className="quest-card-foot">
      <a className="button quiet open" href={href} aria-current={chosen ? "page" : undefined}>Open the quest</a>
    </div>}

    {owner && <CardDetails q={q} tasks={tasks} />}
  </article>
})

/** Raw text, thread links, and commit stay reachable under "Details", closed at first. */
function CardDetails({ q, tasks }: { q: Quest; tasks: Task[] }) {
  const threads: { key: string; who: string; run: Run }[] = []
  if (q.leader && safeLink(q.leader.link)) threads.push({ key: "leader", who: "Leader", run: q.leader })
  for (const t of tasks) {
    if (t.run && safeLink(t.run.link)) threads.push({ key: `t-${t.id}`, who: `Task ${t.n}`, run: t.run })
    if (t.check && safeLink(t.check.link)) threads.push({ key: `c-${t.id}`, who: `Check ${t.n}`, run: t.check })
  }
  if (q.judge && safeLink(q.judge.link)) threads.push({ key: "judge", who: isShortCheck(q) ? "Short check" : "Angel", run: q.judge })

  const hasWhy = !!q.why?.trim()
  const hasCommit = !!q.commit
  if (!hasWhy && !threads.length && !hasCommit) return null

  return <details className="quest-details">
    <summary><Icon name="down" size={13} />Details</summary>
    <div className="quest-details-body">
      {hasWhy && <p className="quest-details-why">{q.why}</p>}
      {threads.length > 0 && <div className="quest-details-threads">
        {threads.map(th => <span key={th.key}>{th.who} <Thread run={th.run} /></span>)}
      </div>}
      {hasCommit && <div className="quest-details-commit"><span>Commit</span> <code>{q.commit!.slice(0, 7)}</code></div>}
    </div>
  </details>
}

/** `full` is the card on the board. In the chat it is smaller and leads to the quest page. */
export const QuestCard = memo(function QuestCard({
  q,
  full,
  chosen,
  room,
  messages,
  quests,
  hideBuilt,
  guest,
  project: projectProp,
  usualMap: usualProp,
  titleOf: titleProp,
}: {
  q: Quest
  full?: boolean
  chosen?: boolean
  room?: Room
  messages?: Message[]
  quests?: Quest[]
  hideBuilt?: boolean
  guest?: boolean
  project?: Project
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
}) {
  const role = useRole()
  const owner = guest !== undefined ? !guest : role !== "guest"
  const locked = useProjectArchived(q.project)
  const tasks = useTasks(q.id)
  const hero = useLeader(q.hero)
  const live = useLive()
  const allTasks = useAllTasks()
  const project = projectProp ?? live.project.find(p => p.id === q.project)
  const usualMap = useMemo(
    () => usualProp ?? (owner ? usual(live.quest, allTasks, q.project) : undefined),
    [usualProp, owner, live.quest, allTasks, q.project],
  )
  const titleOf = useMemo(() => {
    if (titleProp) return titleProp
    const byN = new Map(live.quest.filter(x => x.project === q.project && x.n !== undefined).map(x => [x.n!, x.title]))
    return (n: number) => byN.get(n)
  }, [titleProp, live.quest, q.project])
  const tell = useCallback((what: string, text?: string) => order("quest", { id: q.id, what, text }), [q.id])

  return <QuestCardView
    q={q}
    tasks={tasks}
    hero={hero}
    project={project}
    usualMap={usualMap}
    titleOf={titleOf}
    owner={owner}
    locked={locked}
    full={full}
    chosen={chosen}
    room={room}
    messages={live.message}
    quests={live.quest}
    hideBuilt={hideBuilt}
    tell={tell}
  />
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

export function Orders({
  q,
  full,
  tell,
  mainAction,
  quiet,
  messages: messagesProp,
  quests: questsProp,
  room,
}: {
  q: Quest
  full?: boolean
  tell: (what: string, text?: string) => boolean
  mainAction?: ActionWhat
  quiet?: boolean
  messages?: readonly Message[]
  quests?: readonly Quest[]
  room?: Room
}) {
  const live = useLive()
  const [write, setWrite] = useState<"change" | "add">()
  const [draft, setDraft] = useState("")
  const [pending, setPending] = useState<string[]>([])
  useEffect(() => { setPending([]) }, [q.id])

  const messages = messagesProp ?? live.message
  const quests = questsProp ?? live.quest
  const additions = useMemo(
    () => questAdditions(q, messages, quests, room, pending),
    [q, messages, quests, room, pending],
  )

  const canButtons = q.state !== "delivered" && (full || canOrderSmall(q))
  const showAnyway = canButtons && can(q, "anyway") && isBehind(q) && mainAction !== "anyway"
  const showResume = canButtons && can(q, "resume") && q.state === "paused" && mainAction !== "resume" && (full || !quiet)
  const showAgain = canButtons && can(q, "again") && ((q.state === "stuck" && mainAction !== "again") || (full && q.state === "stopped"))
  const changes = canButtons && (q.state === "asking" || q.state === "push?" || q.state === "stuck")
  const adds = canButtons && full && (busy(q) || q.state === "posted" || q.state === "paused")
  const showPause = canButtons && can(q, "pause") && full && ["posted", "planning", "working", "judging"].includes(q.state)
  const showStop = canButtons && can(q, "stop") && ((full && q.state !== "stopped") || q.state === "stuck")
  const hasRow = showAnyway || showResume || showAgain || changes || adds || showPause || showStop
  if (!hasRow && !write && !additions.length) return null

  return <>
    {hasRow && <div className="orders">
      {showAnyway && <StartAnyway q={q} />}
      {showResume && <button type="button" className={quiet ? undefined : "go"} onClick={() => tell("resume")}>Go on</button>}
      {showAgain && <button type="button" className={quiet ? undefined : "go"} onClick={() => tell("again")}>Try again</button>}
      {changes && <button type="button" aria-expanded={write === "change"} onClick={() => setWrite(write === "change" ? undefined : "change")}>Change something</button>}
      {adds && <button type="button" aria-expanded={write === "add"} onClick={() => setWrite(write === "add" ? undefined : "add")}>Add something</button>}
      {showPause && <button type="button" onClick={() => tell("pause")}>Pause</button>}
      {showStop && <Sure className="quiet" ask="Stop it?" onYes={() => tell("stop")}>Stop</Sure>}
    </div>}
    {write && <form className="stack" onSubmit={e => {
      e.preventDefault()
      const text = draft.trim()
      const what = write === "change" && q.state === "asking" ? "change" : "say"
      // Only a plan that waits for a Go can be changed; everywhere else the words are added to the quest.
      if (text && tell(what, text)) {
        if (what === "say" && sortsThroughGod(q)) setPending(p => [...p, hide(text).trim()])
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
    {additions.length > 0 && <div className="quest-additions" role="status" aria-live="polite">
      {additions.map(a => a.kind === "sorting"
        ? <p key={a.id} className="quest-addition">Addition arrived, sorting now: <span className="quest-addition-words">{a.text}</span></p>
        : <p key={a.id} className="quest-addition">{a.href && a.quest
            ? <a href={a.href}>Became next quest #{a.quest.n}: {a.quest.title}</a>
            : <>Became the next quest: <span className="quest-addition-words">{a.text}</span></>}</p>)}
    </div>}
  </>
}

/** Everybody who stands in the party now: Leader with picture, running tasks, and active Judge. */
export const Party = memo(function Party({ q, tasks, hero, large, now }: { q: Quest; tasks: Task[]; hero?: Leader; large?: boolean; now?: number }) {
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
      name: "Angel",
      what: `Tries to break it, round ${q.round}`,
      run: q.judge,
      active: true,
    })
  }
  if (!rows.length) return null

  const activeCount = rows.filter(r => r.active).length
  return <section className="party-box" data-target="party" data-large={large || undefined} aria-label="The party">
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
            <span><Since run={r.run} now={now} /></span>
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

export const JudgeRounds = memo(function JudgeRounds({ q, large, showReasons, showEvidence, now }: { q: Quest; large?: boolean; showReasons?: boolean; showEvidence?: boolean; now?: number }) {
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
  const inlineEvidence = showEvidence ? rounds.filter(r => r.verdict === "passed" && !!r.evidence?.length && r.key !== active?.key) : []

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

  return <section className="rounds" data-target="rounds" data-large={large || undefined} aria-label="Angel rounds">
    <div className="rounds-row">
      <span className="rounds-label">Angel</span>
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
            aria-label={`Angel round ${r.n}: ${text}${r.why ? `, ${r.why}` : ""}`}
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
    {active && <div id={panelId} className="round-detail" role="region" aria-label={`Angel round ${active.n} verdict`} data-verdict={active.verdict}>
      <header>
        <b>Round {active.n} — {active.verdict === "passed" ? "Passed" : active.verdict === "back" ? "Sent back" : "Trial in progress"}</b>
        {active.server && <small>on {active.server}</small>}
        {active.run && <small><Since run={active.run} now={now} /></small>}
        {active.run && <Thread run={active.run} />}
        <button type="button" className="icon-button way-close" aria-label="Close round details" onClick={() => close(active.key)}><Icon name="close" size={14} /></button>
      </header>
      {active.why && <div className="why"><Markdown text={active.why} /></div>}
      {active.verdict === "passed" && !!active.evidence?.length && <ul className="qp-list">
        {active.evidence.map((ev, i) => <li key={i}><Markdown text={ev} /></li>)}
      </ul>}
      {active.verdict === "passed" && !active.evidence?.length && <p className="dim">The Angel passed it.</p>}
    </div>}
    {inlineReasons.length > 0 && <ul className="round-reasons">
      {inlineReasons.map(r => <li key={r.key} data-verdict={r.verdict}>
        <b>Round {r.n} — {r.verdict === "back" ? "Sent back" : r.verdict === "passed" ? "Passed" : "In trial"}</b>
        <div className="why"><Markdown text={r.why!} /></div>
      </li>)}
    </ul>}
    {inlineEvidence.map(r => <div key={`ev-${r.key}`} className="round-evidence" data-target="evidence">
      <h3>What the Angel saw (Round {r.n})</h3>
      <ul className="qp-list">{r.evidence!.map((ev, i) => <li key={i}><Markdown text={ev} /></li>)}</ul>
    </div>)}
  </section>
})

export { Way }
