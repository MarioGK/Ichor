/** A full page for one quest: plain status, steps, tasks checklist, what was asked, plan, and raw details under one fold. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { badge, eventReason, partialNote, say, usual, type Usual } from "../status.ts"
import type { Happened, Leader, Media, Project, Quest, Room, Task, User } from "../types.ts"
import { Attachment } from "./chat.tsx"
import { attachMarked } from "./composer.tsx"
import { order, useAllTasks, useLeader, useLive, useProjectArchived, useTasks } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { MainButton, NowNext, StepLine } from "./now.tsx"
import { hasLeftOver, LeftOver, Shots } from "./promises.tsx"
import { PlanProofs, ProofList, proofShotIds } from "./proof.tsx"
import { extractRounds, JudgeRounds, Orders, Party, questPath, Since, Thread, Way } from "./quest.tsx"
import { useJumpSeq } from "./search.tsx"
import { TaskList } from "./tasks.tsx"
import { clock, day, Face, folderHref, go, Icon, isShortCheck, mark, over, span, WorkspaceLogo } from "./ui.tsx"
import { formatModel } from "./way.tsx"

type TimelineItem = {
  key: string
  at: number
  order: number
  kind: Happened["what"]
  text: string
  plainWhy?: string
  why?: string
  whyPlain?: boolean
  server?: string
}

const hardWords = ["", "Trivial", "Light", "Steady", "Hard", "Heavy"]

function Hardness({ value }: { value: number }) {
  const n = Math.min(5, Math.max(1, Math.round(value)))
  return <span className="qp-hard" aria-label={`Hardness ${n} of 5: ${hardWords[n]}`}>
    <span className="qp-hard-pips" aria-hidden="true">
      {[1, 2, 3, 4, 5].map(i => <i key={i} data-on={i <= n || undefined} />)}
    </span>
    <span>{hardWords[n]} ({n}/5)</span>
  </span>
}

function FoldText({ text, limit, quote }: { text: string; limit: number; quote?: boolean }) {
  const [open, setOpen] = useState(false)
  const lines = text.split("\n")
  const long = text.length > limit || lines.length > 6
  const clipped = (() => {
    if (!long || open) return text
    const slice = lines.length > 6 ? lines.slice(0, 5).join("\n") : text.slice(0, limit)
    const cut = slice.length > limit ? slice.slice(0, limit) : slice
    const sp = cut.lastIndexOf(" ")
    const clean = sp > limit * 0.6 ? cut.slice(0, sp) : cut
    return `${clean.trimEnd()}…`
  })()
  return <div className="qp-fold-text">
    {quote ? <blockquote>{clipped}</blockquote> : <Markdown text={clipped} />}
    {long && <button type="button" className="quiet more-btn" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      {open ? "Show less" : "Show all"}
    </button>}
  </div>
}

function FoldWords({ words }: { words: string[] }) {
  const [all, setAll] = useState(false)
  const many = words.length > 2
  const shown = all || !many ? words : words.slice(0, 2)
  return <div className="qp-words">
    {shown.map((w, i) => <FoldText key={i} text={w} limit={240} quote />)}
    {many && <button type="button" className="quiet more-btn" aria-expanded={all} onClick={() => setAll(v => !v)}>
      {all ? "Show fewer" : `Show all (${words.length})`}
    </button>}
  </div>
}

function buildTimeline(
  q: Quest,
  tasks: Task[],
  leaders: Leader[],
  users: User[],
  hero?: Leader,
): { items: TimelineItem[]; legacy: boolean; partial: boolean; undatedFound: string[] } {
  const taskByN = new Map(tasks.map(t => [t.n, t]))
  const taskLabel = (n?: number) => {
    if (n === undefined) return "A task"
    const t = taskByN.get(n)
    return t ? `Task ${n}, ${t.title}` : `Task ${n}`
  }
  const whoName = (who?: string) => {
    if (!who) return undefined
    return leaders.find(l => l.id === who)?.name ?? users.find(u => u.id === who)?.name ?? who
  }

  if (q.events?.length) {
    let first = q.events[0]!
    for (let i = 1; i < q.events.length; i++) if (q.events[i]!.at < first.at) first = q.events[i]!
    const partial = first.what !== "posted"

    const items: TimelineItem[] = []
    for (let i = 0; i < q.events.length; i++) {
      const e = q.events[i]!
      // Do not list low-level "step" events one by one.
      if (e.what === "step") continue
      const name = whoName(e.who)
      let text = ""
      let plainWhy: string | undefined
      let why = e.why?.trim() || undefined
      let whyPlain = false
      switch (e.what) {
        case "posted": text = "Quest posted"; break
        case "taken": text = name ? `${name} took the quest` : "A Leader took the quest"; break
        case "leader": text = name ? `${name} started planning` : "Leader started planning"; break
        case "planned": text = "Plan ready"; break
        case "go": text = "You gave the Go"; break
        case "added": text = "You added a note"; whyPlain = true; break
        case "begun": text = `${taskLabel(e.n)} began`; break
        case "check": text = e.n !== undefined ? `Helper checked task ${e.n}` : "Helper check began"; break
        case "done": text = `${taskLabel(e.n)} is done`; break
        case "again":
          text = e.who === "judge" ? "Trial by the Judge runs again"
            : e.who === "leader" ? "Leader tries again"
            : e.who === "check" ? (e.n !== undefined ? `Check of task ${e.n} tries again` : "Helper check tries again")
            : `${taskLabel(e.n)} tries again`
          plainWhy = eventReason(e, tasks)
          break
        case "lost":
          text = e.who === "leader" ? "Leader run ended without a result"
            : e.who === "judge" ? "Judge run ended without a result"
            : e.who === "check" ? (e.n !== undefined ? `Check of task ${e.n} ended without a result` : "Helper check ended without a result")
            : e.who === "task" ? `${taskLabel(e.n)} ended without a result`
            : "A run ended without a result"
          plainWhy = eventReason(e, tasks)
          break
        case "judge": text = e.n ? `Trial by the Judge began, round ${e.n}` : "Trial by the Judge began"; break
        case "back":
          text = e.n ? `The Judge sent it back, round ${e.n}` : "The Judge sent it back"
          plainWhy = eventReason(e, tasks)
          break
        case "passed": text = e.n ? `The Judge passed it, round ${e.n}` : "The Judge passed it"; break
        case "pushing": text = "Adding to the project"; break
        case "delivered": text = "Delivered"; break
        case "stuck":
          text = "Stuck"
          plainWhy = eventReason(e, tasks)
          break
        case "paused": text = "Paused"; break
        case "resumed": text = "Resumed"; break
        case "stopped": text = "Stopped"; break
        case "waits":
          text = e.cause === "room" ? "Waiting for a server"
            : e.cause === "quest" ? "Waiting for another quest"
            : e.cause === "owner" ? "Waiting for you"
            : e.cause === "limit" ? "Waiting for a model limit"
            : e.cause === "git" ? "Waiting for the project storage"
            : "Waiting"
          plainWhy = eventReason(e, tasks)
          break
        case "on": text = "Wait is over"; break
        default: text = "Quest updated"; break
      }
      items.push({ key: `ev-${i}-${e.at}`, at: e.at, order: i, kind: e.what, text, plainWhy, why, whyPlain, server: e.server })
    }
    return { items, legacy: false, partial, undatedFound: [] }
  }

  // Earlier quests have no q.events: reconstruct only what is known from stored timestamps.
  const items: TimelineItem[] = []
  let seq = 0
  const push = (at: number | undefined, rank: number, kind: Happened["what"], text: string, extra?: { plainWhy?: string; why?: string; server?: string }) => {
    if (!at) return
    items.push({ key: `leg-${seq++}-${at}`, at, order: rank, kind, text, ...extra })
  }

  push(q.at, 1, "posted", "Quest posted")
  if (q.leader?.started) {
    push(q.leader.started, 2, "taken", hero ? `${hero.name} started planning` : "Leader started", { server: q.leader.server })
  }
  if (q.leader?.ended) {
    push(q.leader.ended, 3, "planned", hero ? `${hero.name} finished planning` : "Leader finished", { server: q.leader.server })
  }
  for (const t of tasks) {
    if (t.run?.started) {
      push(t.run.started, 4, "begun", `${taskLabel(t.n)} began`, { server: t.run.server })
    }
    if (t.run?.ended) {
      if (t.state === "done") push(t.run.ended, 5, "done", `${taskLabel(t.n)} is done`, { server: t.run.server })
      else if (t.state === "stuck") {
        const plainWhy = t.why ? eventReason({ at: t.run.ended, what: "stuck", why: t.why }, tasks) : undefined
        push(t.run.ended, 5, "stuck", `${taskLabel(t.n)} got stuck`, { plainWhy, why: t.why, server: t.run.server })
      } else {
        const plainWhy = t.why ? eventReason({ at: t.run.ended, what: "again", n: t.n, why: t.why }, tasks) : undefined
        push(t.run.ended, 5, "again", `${taskLabel(t.n)} ended`, { plainWhy, why: t.why, server: t.run.server })
      }
    }
  }
  if (q.judge?.started) {
    push(q.judge.started, 6, "judge", q.round > 0 ? `Trial by the Judge began, round ${q.round}` : "Trial by the Judge began", { server: q.judge.server })
  }
  if (q.judge?.ended) {
    const passed = !!q.evidence?.length || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered"
    push(q.judge.ended, 7, passed ? "passed" : "judge",
      passed
        ? (q.round > 0 ? `The Judge passed it, round ${q.round}` : "The Judge passed it")
        : (q.round > 0 ? `Judge round ${q.round} ended` : "Judge ended"),
      { server: q.judge.server })
  }
  if (q.ended) {
    const endKind: Happened["what"] = q.state === "delivered" ? "delivered" : q.state === "stopped" ? "stopped" : "stuck"
    const endText = q.state === "delivered" ? "Delivered" : q.state === "stopped" ? "Stopped" : badge(q)
    push(q.ended, 8, endKind, endText)
  }

  items.sort((a, b) => a.at - b.at || a.order - b.order)
  return { items, legacy: true, partial: true, undatedFound: q.found?.filter(Boolean) ?? [] }
}

export type QuestPageViewProps = {
  q?: Quest
  tasks: Task[]
  hero?: Leader
  project?: Project
  room?: Room
  leaders: Leader[]
  users: User[]
  media: Media[]
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
  laterQuest?: Quest
  locked?: boolean
  backTo: string
  backLabel: string
  backShort: string
  target?: string
  jumpSeq?: number
  now?: number
  openProofKeys?: ReadonlySet<string>
  proofOutputs?: Readonly<Record<string, string>>
  tell: (what: string, text?: string) => boolean
  onBack?: () => void
  onRestore?: () => void
}

const QUEST_DETAIL_TARGETS = new Set([
  "details", "why", "way", "party", "rounds", "evidence", "later", "threads", "commit", "leftover", "learned", "hardness", "timeline", "shots",
])

function parseTaskTarget(target?: string): string | undefined {
  if (!target) return undefined
  if (target.startsWith("task/")) return decodeURIComponent(target.slice(5))
  if (target.startsWith("task:")) return decodeURIComponent(target.slice(5))
  return undefined
}

/** Pure quest page view so checks can render every quest state directly without browser globals. */
export function QuestPageView({
  q,
  tasks,
  hero,
  project,
  room,
  leaders,
  users,
  media,
  usualMap,
  titleOf,
  laterQuest,
  locked,
  backTo,
  backLabel,
  backShort,
  target,
  jumpSeq = 0,
  now,
  openProofKeys,
  proofOutputs,
  tell,
  onBack,
  onRestore,
}: QuestPageViewProps) {
  const headingRef = useRef<HTMLHeadingElement>(null)
  const mainRef = useRef<HTMLElement>(null)
  const scopeName = room ? room.name : project?.name ?? ""
  const goBack = onBack ?? (() => go(backTo))

  const initialTaskTarget = parseTaskTarget(target)
  const initialWantsResultDetails = target === "result" && !!(q?.evidence?.length || q?.found?.length)
  const initialDetailsOpen = !!(target && (QUEST_DETAIL_TARGETS.has(target) || initialWantsResultDetails))

  const [openTasks, setOpenTasks] = useState<Set<string>>(() => initialTaskTarget ? new Set([initialTaskTarget]) : new Set())
  const [planOpen, setPlanOpen] = useState<boolean>(() => q?.state === "asking" || target === "plan")
  const [planTouched, setPlanTouched] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState<boolean>(() => initialDetailsOpen)
  const [flashed, setFlashed] = useState<string>()

  // Open the Plan automatically if a live quest transitions into "asking" and the user hasn't explicitly toggled it.
  useEffect(() => {
    if (!planTouched && q?.state === "asking") setPlanOpen(true)
  }, [q?.state, planTouched])

  // Focus the page heading on initial open when not deep-linking to an inner target.
  useEffect(() => {
    if (!target) headingRef.current?.focus()
  }, [q?.id, !!q])

  // Open any closed Details containing a search/notification target and scroll cleanly to it.
  useEffect(() => {
    if (!q || !target) return
    const taskId = parseTaskTarget(target)
    let selector = ""

    if (taskId) {
      setOpenTasks(prev => {
        if (prev.has(taskId)) return prev
        const next = new Set(prev)
        next.add(taskId)
        return next
      })
      selector = `[data-target="task:${CSS.escape(taskId)}"]`
    } else if (target === "plan") {
      setPlanOpen(true)
      setPlanTouched(true)
      selector = `[data-target="plan"]`
    } else if (target === "result") {
      if (q.evidence?.length || q.found?.length) {
        setDetailsOpen(true)
        selector = `[data-target="rounds"], [data-target="evidence"]`
      } else {
        selector = `[data-target="built"], [data-target="proof"]`
      }
    } else if (QUEST_DETAIL_TARGETS.has(target)) {
      setDetailsOpen(true)
      selector = `[data-target="${CSS.escape(target)}"]`
    } else {
      selector = `[data-target="${CSS.escape(target)}"]`
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const raf = requestAnimationFrame(() => {
      const root = mainRef.current
      if (!root) return
      const el = root.querySelector<HTMLElement>(selector)
        ?? (target ? document.getElementById(target) : null)
      if (!el) return
      // Also open any ancestor <details> in case of a custom or nested anchor.
      for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
        if (p instanceof HTMLDetailsElement && !p.open) p.open = true
      }
      el.scrollIntoView({ block: "center" })
      const flashKey = taskId ? `task:${taskId}` : target
      setFlashed(undefined)
      requestAnimationFrame(() => {
        setFlashed(flashKey)
        timer = setTimeout(() => setFlashed(prev => prev === flashKey ? undefined : prev), 2500)
      })
    })
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
    }
  }, [q?.id, target, jumpSeq])

  const toggleTask = useCallback((taskId: string, open: boolean) => {
    setOpenTasks(prev => {
      const has = prev.has(taskId)
      if (has === open) return prev
      const next = new Set(prev)
      if (open) next.add(taskId)
      else next.delete(taskId)
      return next
    })
  }, [])

  const timeline = useMemo(
    () => q ? buildTimeline(q, tasks, leaders, users, hero) : { items: [], legacy: false, partial: false, undatedFound: [] },
    [q, tasks, leaders, users, hero],
  )

  const status = useMemo(
    () => q ? say(q, tasks, {
      guest: false,
      ask: project ? project.push === "ask" : undefined,
      live: !!project?.live,
      archived: !!locked,
      title: titleOf,
      now,
    }) : undefined,
    [q, tasks, project?.push, project?.live, locked, titleOf, now],
  )

  const rounds = useMemo(() => q ? extractRounds(q) : [], [q])

  if (!q || !status) {
    return <main ref={mainRef} className="questpage" data-missing="">
      <header className="bar-top">
        <button type="button" className="quiet qp-back" aria-label={backLabel} onClick={goBack}>
          <Icon name="back" size={16} /><span>{backShort}</span>
        </button>
        {scopeName && <span className="qp-crumb">
          {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={20} />}
          <span>{scopeName}</span>
        </span>}
      </header>
      <div className="qp-scroll">
        <div className="nothing qp-missing">
          <img src={mark} alt="" width={56} height={56} />
          <h1 ref={headingRef} tabIndex={-1}>This quest is gone</h1>
          <p>It is not here any more. It may have been removed or belongs to another workspace.</p>
          <button type="button" className="go" onClick={goBack}>{backLabel}</button>
        </div>
      </div>
    </main>
  }

  const canAct = !locked
  const markProof = canAct
    ? (file: File) => attachMarked(q.project, { project: q.project }, file, {
        prefix: q.n !== undefined ? `About quest ${q.n}, "${q.title}": ` : `About "${q.title}": `,
        open: `w/${q.project}/chat`,
      })
    : undefined
  const showNeeds = canAct && status.needs
  const delivered = q.state === "delivered"
  const beforeWork = q.state === "posted" || q.state === "planning" || q.state === "asking"
    || (q.state === "paused" && (q.before === "posted" || q.before === "planning" || q.before === "asking"))
  const showProof = !beforeWork || !!q.proofs?.length || !!q.asked?.length
  const shownShotIds = showProof ? proofShotIds(q, tasks) : new Set<string>()
  const extraShots = (q.shots ?? []).filter(s => !shownShotIds.has(s.id))
  const showShotsInHero = (delivered || q.state === "push?") && extraShots.length > 0
  const hasDeliveredBlock = delivered && !!(q.built || q.look || extraShots.length > 0)
  const hasAskedBlock = !!(q.goal || q.words?.length || q.media?.length)
  const showPlanProofs = q.state === "asking" && tasks.some(t => t.role !== "scout")
  const hasPlanBlock = !!(
    (q.plan && (q.plan.summary || q.plan.assumed?.length || q.plan.risks?.length || q.plan.tests?.length))
    || showPlanProofs
  )
  const hasPassedRound = rounds.some(r => r.verdict === "passed")
  const hasStandaloneEvidence = !!q.evidence?.length && !hasPassedRound
  const hasShortJudge = !!(q.short?.by && q.short.by.thread !== q.judge?.thread)
  const hasThreadsBlock = !!(q.leader || q.judge || hasShortJudge)
  const hasLearnedBlock = !!(q.learned && (q.learned.memory.length > 0 || q.learned.skills.length > 0))
  const hasTimeline = timeline.items.length > 0 || timeline.undatedFound.length > 0 || timeline.partial
  const hasPartyBlock = !over(q) && (
    !!hero
    || (!!q.leader && !q.leader.ended)
    || tasks.some(t => t.state === "running" || (!!t.check && !t.check.ended))
    || isShortCheck(q)
    || (!!q.judge && !q.judge.ended)
    || q.state === "judging"
  )
  const hasDetailShots = !showShotsInHero && extraShots.length > 0
  const laterFindings = (q.findings ?? []).filter(f => f.weight === "later" && f.open)
  const hasLaterBlock = laterFindings.length > 0
  const hasQuestDetails = !!(
    q.why
    || tasks.length > 0
    || hasPartyBlock
    || rounds.length > 0
    || hasStandaloneEvidence
    || hasLaterBlock
    || hasThreadsBlock
    || q.commit
    || hasDetailShots
    || hasLeftOver(q)
    || hasLearnedBlock
    || q.plan?.hard !== undefined
    || hasTimeline
  )

  const planBlock = hasPlanBlock && (
    <details
      className="qp-section qp-fold"
      data-target="plan"
      data-flash={flashed === "plan" || undefined}
      open={planOpen || undefined}
      onToggle={e => {
        const next = e.currentTarget.open
        if (next !== planOpen) {
          setPlanOpen(next)
          setPlanTouched(true)
        }
      }}
    >
      <summary className="qp-fold-head">
        <Icon name="down" size={14} />
        <span className="qp-fold-title">Plan</span>
      </summary>
      <div className="qp-fold-body">
        {q.plan?.summary && <Markdown text={q.plan.summary} />}
        {showPlanProofs && <PlanProofs tasks={tasks} />}
        {!!q.plan?.assumed?.length && <div className="qp-sub">
          <h3>Taken for granted</h3>
          <ul className="qp-list">{q.plan.assumed.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul>
        </div>}
        {!!q.plan?.risks?.length && <div className="qp-sub">
          <h3>Risks</h3>
          <ul className="qp-list">{q.plan.risks.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul>
        </div>}
        {!!q.plan?.tests?.length && <div className="qp-sub">
          <h3>Tests</h3>
          <ul className="qp-list">{q.plan.tests.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul>
        </div>}
      </div>
    </details>
  )

  return <main
    ref={mainRef}
    className="questpage"
    data-quest={q.id}
    data-state={q.state}
    data-needs={showNeeds || undefined}
  >
    <header className="bar-top">
      <button type="button" className="quiet qp-back" aria-label={backLabel} onClick={goBack}>
        <Icon name="back" size={16} /><span>{backShort}</span>
      </button>
      <span className="qp-crumb">
        {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={20} />}
        <span>{scopeName}{scopeName && q.n !== undefined ? " · " : ""}{q.n !== undefined ? `Quest ${q.n}` : "Quest"}</span>
      </span>
    </header>

    <div className="qp-scroll">
      <div className="qp-body">
        {locked && <div className="archived-bar" role="status">
          <p>This workspace is archived. Nothing runs.</p>
          <button type="button" className="go" onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}>Bring it back</button>
        </div>}

        {/* 1. Title, number, Leader's sigil, NowNext, StepLine, MainButton, quiet other actions, and delivered summary */}
        <section className="qp-hero" aria-label="Quest status">
          <div className="qp-hero-inner">
            <div className="qp-head">
              <span className="face"><Face leader={hero} size={48} /></span>
              <div className="qp-id">
                <small className="quest-sub">
                  {q.n !== undefined && <span>Quest {q.n}</span>}
                  {hero
                    ? <span>{hero.name}, Lv {hero.level}</span>
                    : q.state === "posted" ? <span>No Leader yet</span> : null}
                </small>
                <h1 ref={headingRef} tabIndex={-1}>{q.title}</h1>
              </div>
            </div>
            <NowNext status={status} large />

            <StepLine q={q} tasks={tasks} usualMap={usualMap} large now={now} />

            {canAct && <MainButton q={q} status={status} tell={tell} canAct={canAct} />}

            {canAct && <Orders q={q} full tell={tell} mainAction={status.act?.what} quiet />}
          </div>
        </section>

        {/* Proof comes directly after status, step line and main button, before What was built, tasks and what was asked. */}
        {showProof && <ProofList q={q} tasks={tasks} now={now} initialOpenKeys={openProofKeys} outputs={proofOutputs} onMark={markProof} />}

        {(hasDeliveredBlock || (delivered && q.planFile) || (!delivered && showShotsInHero)) && (
          <section className="qp-section qp-delivered-section" aria-label="Result">
            {hasDeliveredBlock && <div className="qp-delivered" data-target="built" data-flash={flashed === "result" || undefined}>
              {q.built && <div className="qp-built">
                <span className="qp-kicker">What was built</span>
                <Markdown text={q.built} />
              </div>}
              {q.look && <div className="qp-look">
                <span className="qp-kicker">Where to look</span>
                <Markdown text={q.look} />
              </div>}
              {extraShots.length > 0 && <div className="qp-shots">
                <Shots shots={extraShots} onMark={markProof} />
              </div>}
            </div>}

            {delivered && q.planFile && <div className="qp-plan-link-row"><a className="button quiet qp-plan-link" href={folderHref(q.planFile)}><Icon name="folder" size={15} />Plan in the folder</a></div>}

            {!delivered && showShotsInHero && <div className="qp-delivered" data-target="shots">
              <Shots shots={extraShots} onMark={markProof} />
            </div>}
          </section>
        )}

        {/* When waiting for Go, put the open Plan directly below the hero so "Read the plan and press Go" leads straight into it. */}
        {q.state === "asking" && planBlock}

        {/* 2. Tasks as a checklist in plain words */}
        {tasks.length > 0 && <section className="qp-section" aria-label="Tasks">
          <h2>Tasks</h2>
          <TaskList
            q={q}
            tasks={tasks}
            now={now}
            openDetails={openTasks}
            onToggleDetails={toggleTask}
            flashedTaskId={flashed?.startsWith("task:") ? flashed.slice(5) : undefined}
          />
        </section>}

        {/* 3. What was asked: goal, owner's own words, attached files (long text folded) */}
        {hasAskedBlock && <section className="qp-section" aria-label="What was asked" data-target="asked">
          <h2>What was asked</h2>
          {q.goal && <div className="qp-goal" data-goal-text=""><FoldText text={q.goal} limit={320} /></div>}
          {!!q.words?.length && <div className="qp-sub">
            <h3>Your words</h3>
            <FoldWords words={q.words} />
          </div>}
          {!!q.media?.length && <div className="qp-sub">
            <h3>Files</h3>
            <ul className="qp-media">
              {q.media.map(id => <li key={id}><Attachment id={id} media={media.find(x => x.id === id)} onMark={markProof} /></li>)}
            </ul>
          </div>}
        </section>}

        {/* 4. The plan: summary, taken for granted, risks, tests (folded when not waiting for Go) */}
        {q.state !== "asking" && planBlock}

        {/* 5. One "Details" for the whole quest, closed at first */}
        {hasQuestDetails && <details
          className="qp-section qp-fold qp-details"
          data-target="details"
          open={detailsOpen || undefined}
          onToggle={e => {
            const next = e.currentTarget.open
            if (next !== detailsOpen) setDetailsOpen(next)
          }}
        >
          <summary className="qp-fold-head">
            <Icon name="down" size={14} />
            <span className="qp-fold-title">Details</span>
          </summary>
          <div className="qp-details-body">
            {q.why && <div className="qp-detail-block" data-target="why" data-flash={flashed === "why" || undefined}>
              <h3>Raw reason</h3>
              <div className="why qp-why"><Markdown text={q.why} /></div>
            </div>}

            {tasks.length > 0 && <Way tasks={tasks} state={q.state} q={q} large />}

            {hasPartyBlock && <Party q={q} tasks={tasks} hero={hero} large now={now} />}

            {rounds.length > 0 && <JudgeRounds q={q} large showReasons showEvidence now={now} />}

            {hasStandaloneEvidence && <div className="qp-detail-block" data-target="evidence" data-flash={flashed === "evidence" || flashed === "result" || undefined}>
              <h3>What the Judge saw</h3>
              <ul className="qp-list">{q.evidence!.map((ev, i) => <li key={i}><Markdown text={ev} /></li>)}</ul>
            </div>}

            {hasLaterBlock && <div className="qp-detail-block" data-target="later" data-flash={flashed === "later" || undefined}>
              <h3>Small things left</h3>
              <ul className="qp-list">{laterFindings.map(f => <li key={f.n}><Markdown text={f.text} /></li>)}</ul>
              {canAct && (q.state === "going" || q.state === "delivered") && q.laterQuest === undefined && (
                <div className="orders">
                  <button type="button" onClick={() => tell("later")}>Make a quest of it</button>
                </div>
              )}
              {q.laterQuest !== undefined && (
                <p className="dim">
                  {laterQuest
                    ? <>Made into <a href={`#${questPath(laterQuest, room)}`}>Quest {q.laterQuest}</a>.</>
                    : <>Made into Quest {q.laterQuest}.</>}
                </p>
              )}
            </div>}

            {hasThreadsBlock && <div className="qp-detail-block" data-target="threads" data-flash={flashed === "threads" || undefined}>
              <h3>Threads</h3>
              <ul className="qp-threads">
                {q.leader && <li>
                  <b>{hero ? `Leader (${hero.name})` : "Leader"}</b>
                  <span>on {q.leader.server}</span>
                  <span><Since run={q.leader} now={now} /></span>
                  {q.leader.model && <code title={q.leader.model}>{formatModel(q.leader.model)}</code>}
                  {q.leader.branch && <code>{q.leader.branch}</code>}
                  <Thread run={q.leader} />
                </li>}
                {hasShortJudge && q.short?.by && <li>
                  <b>Judge{q.round > 0 ? `, round ${q.round}` : ""}</b>
                  <span>on {q.short.by.server}</span>
                  <span><Since run={q.short.by} now={now} /></span>
                  {q.short.by.model && <code title={q.short.by.model}>{formatModel(q.short.by.model)}</code>}
                  {q.short.by.branch && <code>{q.short.by.branch}</code>}
                  <Thread run={q.short.by} />
                </li>}
                {q.judge && <li>
                  <b>{isShortCheck(q) ? "Helper, short check" : `Judge${q.round > 0 ? `, round ${q.round}` : ""}`}</b>
                  <span>on {q.judge.server}</span>
                  <span><Since run={q.judge} now={now} /></span>
                  {q.judge.model && <code title={q.judge.model}>{formatModel(q.judge.model)}</code>}
                  {q.judge.branch && <code>{q.judge.branch}</code>}
                  <Thread run={q.judge} />
                </li>}
              </ul>
            </div>}

            {q.commit && <div className="qp-detail-block qp-commit" data-target="commit" data-flash={flashed === "commit" || undefined}>
              <span className="qp-kicker">Commit</span>
              <code>{q.commit}</code>
            </div>}

            {hasDetailShots && <div className="qp-detail-block" data-target="shots">
              <Shots shots={extraShots} onMark={markProof} />
            </div>}

            <LeftOver q={q} />

            {hasLearnedBlock && q.learned && <div className="qp-detail-block" data-target="learned" data-flash={flashed === "learned" || undefined}>
              <h3>What was learned</h3>
              {q.learned.memory.length > 0 && <div className="qp-sub">
                <h4>Memory</h4>
                <ul className="qp-list">{q.learned.memory.map((m, i) => <li key={i}><Markdown text={m} /></li>)}</ul>
              </div>}
              {q.learned.skills.length > 0 && <div className="qp-sub">
                <h4>Skills</h4>
                <ul className="qp-skills">
                  {q.learned.skills.map((s, i) => <li key={i}>
                    <b>{s.name}</b>
                    <Markdown text={s.text} />
                  </li>)}
                </ul>
              </div>}
            </div>}

            {q.plan?.hard !== undefined && <div className="qp-detail-block qp-hard-row" data-target="hardness" data-flash={flashed === "hardness" || undefined}>
              <span className="qp-kicker">Difficulty</span>
              <Hardness value={q.plan.hard} />
            </div>}

            {hasTimeline && <div className="qp-detail-block" data-target="timeline" data-flash={flashed === "timeline" || undefined}>
              <div className="qp-section-head">
                <h3>Time line</h3>
                {timeline.legacy && <small>From saved runs</small>}
              </div>
              {timeline.partial && <p className="qp-partial-note">{partialNote}</p>}
              {timeline.items.length > 0 && <ol className="timeline">
                {timeline.items.map((item, i) => {
                  const prev = timeline.items[i - 1]
                  const newDay = !prev || new Date(prev.at).toDateString() !== new Date(item.at).toDateString()
                  const delta = prev ? item.at - prev.at : 0
                  return <li key={item.key} className="timeline-item" data-kind={item.kind}>
                    {newDay && <p className="timeline-day"><span>{day(item.at)}</span></p>}
                    <div className="timeline-row">
                      <i className="timeline-dot" aria-hidden="true" />
                      <div className="timeline-body">
                        <p className="timeline-time">
                          <time dateTime={new Date(item.at).toISOString()}>{clock(item.at)}</time>
                          {delta >= 1000 && <span className="timeline-gap">+{span(delta)}</span>}
                          {item.server && <span className="timeline-srv">on {item.server}</span>}
                        </p>
                        <p className="timeline-what">{item.whyPlain && item.why ? `${item.text}:` : item.text}</p>
                        {item.plainWhy && <p className="timeline-plain">{item.plainWhy}</p>}
                        {item.why && (item.whyPlain
                          ? <p className="timeline-note">{item.why}</p>
                          : <div className="timeline-why"><Markdown text={item.why} /></div>)}
                      </div>
                    </div>
                  </li>
                })}
              </ol>}
              {timeline.legacy && timeline.undatedFound.length > 0 && <div className="qp-sub">
                <h4>Earlier Judge rounds</h4>
                <ul className="qp-list">{timeline.undatedFound.map((f, i) => <li key={i}><Markdown text={f} /></li>)}</ul>
              </div>}
            </div>}
          </div>
        </details>}
      </div>
    </div>
  </main>
}

export function QuestPage({ project, room, questId, target, backTo, backLabel, backShort }: {
  project?: Project
  room?: Room
  questId: string
  target?: string
  backTo: string
  backLabel: string
  backShort: string
}) {
  const live = useLive()
  const jumpSeq = useJumpSeq()
  const allTasks = useAllTasks()
  const q = live.quest.find(x => x.id === questId && (room ? x.room === room.id : x.project === project?.id))
  const locked = useProjectArchived(q?.project)
  const tasks = useTasks(questId)
  const hero = useLeader(q?.hero)
  const questProject = project ?? (q ? live.project.find(p => p.id === q.project) : undefined)

  const usualMap = useMemo(
    () => q ? usual(live.quest, allTasks, q.project) : undefined,
    [q?.project, live.quest, allTasks],
  )

  const titleOf = useMemo(() => {
    if (!q) return undefined
    const byN = new Map(live.quest.filter(x => x.project === q.project && x.n !== undefined).map(x => [x.n!, x.title]))
    return (n: number) => byN.get(n)
  }, [q?.project, live.quest])

  const laterQuest = useMemo(() => {
    if (!q || q.laterQuest === undefined) return undefined
    return live.quest.find(x => x.project === q.project && x.n === q.laterQuest)
  }, [q?.project, q?.laterQuest, live.quest])

  const tell = useCallback(
    (what: string, text?: string) => q ? order("quest", { id: q.id, what, text }) : false,
    [q?.id],
  )

  return <QuestPageView
    q={q}
    tasks={tasks}
    hero={hero}
    project={questProject}
    room={room}
    leaders={live.leader}
    users={live.user}
    media={live.media}
    usualMap={usualMap}
    titleOf={titleOf}
    laterQuest={laterQuest}
    locked={locked}
    backTo={backTo}
    backLabel={backLabel}
    backShort={backShort}
    target={target}
    jumpSeq={jumpSeq}
    tell={tell}
  />
}
