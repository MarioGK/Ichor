import { hasInbox, inboxNeeds } from "../decisions.ts"
import { useEffect, useMemo, useRef, useState } from "react"
import type { Need } from "../../needs.ts"
import { isOwner } from "../../rights.ts"
import { activeAnswer, subscribeAnswer } from "../answer-session.ts"
import { order, useAllTasks, useLiveSlice, type State } from "../live.ts"
import { liveNeeds } from "../notify.tsx"
import { useOutbox, type OutboxItem } from "../outbox.ts"
import { clock, questPath, span } from "../ui.tsx"
import { InboxDecision } from "./inbox-decision.tsx"
import { Button, Empty, Plate, Tabs, useSlowClock } from "./kit.tsx"
import { clearQuestionDraft, questionDraftKey, QuestionCard } from "./question.tsx"
import { GodQuestionView, replyToGod } from "./god-question.tsx"
import { hasHelpAnswer, HelpAnswer } from "./help-answer.tsx"
import { useJumpSeq } from "./search.tsx"
import css from "./inbox.css" with { type: "text" }

const PAGE = 30
const entry = (n: Need) => n.question ?? n.message ?? n.key
const draftKey = (n: Need) => n.question ?? (n.message ? "god:" + n.message : n.quest ? "act:" + n.quest : n.key)

export { replyToGod } from "./god-question.tsx"

type Props = {
  live: Pick<State, "me" | "state" | "wrong" | "quest" | "message" | "project">
  needs: Need[]
  focus?: string
  now: number
  outbox: readonly OutboxItem[]
  answer: (quest: string, question: string, text: string) => boolean
  reply: typeof replyToGod
  act?: (quest: string, what: string, text?: string) => boolean
}

export function Inbox({ focus }: { focus?: string }) {
  const live = useLiveSlice(s => ({
    state: s.state,
    wrong: s.wrong,
    me: s.me,
    quest: s.quest,
    message: s.message,
    project: s.project,
    user: s.user,
    settings: s.settings,
  }))
  const tasks = useAllTasks()
  const needs = useMemo(
    () => liveNeeds({ ...live, task: tasks }),
    [live.me?.id, live.me?.role, live.quest, tasks, live.message, live.project, live.user, live.settings],
  )
  const outbox = useOutbox()
  const now = useSlowClock()
  return <InboxView live={live} needs={needs} focus={focus} now={now} outbox={outbox}
    answer={(quest, question, text) => order("answer", { quest, question, text })}
    reply={replyToGod}
    act={(id, what, text) => order("quest", { id, what, text })} />
}

export function InboxView(props: Props) {
  const { me, project } = props.live
  if (!hasInbox(me, project)) return null
  return <OwnerInbox key={me?.id} {...props} needs={inboxNeeds(me, project, props.needs)} />
}

function OwnerInbox({ live, needs, focus, now, outbox, answer, reply, act }: Props) {
  const page = useRef<HTMLElement>(null)
  const previous = useRef<{ focus?: string; needs: Need[]; shown: string[] }>({ needs: [], shown: [] })
  const active = useRef<string | undefined>(undefined)
  const deferred = useRef(false)
  const lastSessionKey = useRef<string | undefined>(undefined)
  const prevFilterDeps = useRef({ focus: undefined as string | undefined, mixed: undefined as boolean | undefined })
  const jumpSeq = useJumpSeq()
  const lastJump = useRef(jumpSeq)
  const pendingJump = useRef(false)
  const [sessionTick, setSessionTick] = useState(0)
  const [limit, setLimit] = useState(PAGE)
  const [filter, setFilter] = useState("all")
  useEffect(() => subscribeAnswer(() => setSessionTick(t => t + 1)), [])
  const connected = live.state === "open"
  const quests = new Map(live.quest.map(q => [q.id, q]))
  const isHelp = (n: Need) => {
    const q = n.quest ? quests.get(n.quest) : undefined
    return !!q && !n.question && (n.kind === "stuck" || n.kind === "question") && hasHelpAnswer(q)
  }
  const isQuestion = (n: Need) => n.kind === "question" || isHelp(n)
  const ordered = [...needs].sort((a, b) => {
    const aq = isQuestion(a) ? 0 : 1
    const bq = isQuestion(b) ? 0 : 1
    return aq - bq || a.at - b.at || entry(a).localeCompare(entry(b))
  })
  const questions = needs.filter(isQuestion).length
  const decisions = needs.length - questions
  const mixed = questions > 0 && decisions > 0
  const index = focus ? ordered.findIndex(n => entry(n) === focus || n.key === focus) : -1
  if (index > 0) ordered.unshift(...ordered.splice(index, 1))
  const tabs = [
    { id: "all", label: "All", count: needs.length },
    { id: "questions", label: "Questions", count: questions },
    { id: "decisions", label: "Decisions", count: decisions },
  ]
  const selected = mixed ? filter : "all"
  const visible = selected === "all" ? ordered : ordered.filter(n => isQuestion(n) === (selected === "questions"))
  const shown = visible.slice(0, limit)
  const runAct = act ?? (() => false)

  useEffect(() => {
    const prev = prevFilterDeps.current
    if (prev.focus === focus && prev.mixed === mixed) return
    const root = page.current
    const session = activeAnswer()
    if (root && session && root.contains(session.root)) return
    prevFilterDeps.current = { focus, mixed }
    setFilter("all")
  }, [focus, mixed, sessionTick])

  useEffect(() => {
    const freshJump = jumpSeq !== lastJump.current
    if (freshJump) lastJump.current = jumpSeq
    const root = page.current
    const session = activeAnswer()
    const guarded = !!root && !!session && root.contains(session.root)
    if (guarded) {
      if (freshJump) pendingJump.current = false
      lastSessionKey.current = session.key
      deferred.current = true
      return
    }
    const jumping = freshJump || pendingJump.current
    pendingJump.current = false
    const catchingUp = deferred.current
    deferred.current = false
    const protectedKey = catchingUp ? lastSessionKey.current : undefined
    if (catchingUp) lastSessionKey.current = undefined
    const before = previous.current
    const arriving = (jumping || !catchingUp || before.focus !== focus) && focus && index >= 0 && (jumping || before.focus !== focus ||
      !before.needs.some(n => entry(n) === focus || n.key === focus))
    if (arriving && selected !== "all") {
      if (jumping) pendingJump.current = true
      setFilter("all")
      return
    }
    previous.current = { focus, needs, shown: shown.map(entry) }
    const open = new Set(needs.map(entry))
    const gone = before.needs.filter(n => !open.has(entry(n)))
    if (connected && isOwner(live.me)) {
      for (const n of gone) {
        const dk = questionDraftKey(draftKey(n), live.me?.id)
        if (protectedKey && (protectedKey === dk || protectedKey === entry(n))) continue
        clearQuestionDraft(dk)
      }
    }
    // Another device can answer an unrelated question while the owner is typing.
    // Advance only when the card they were using has actually left the queue.
    if (!root || !root.getClientRects().length) return
    const removed = active.current && !open.has(active.current) ? before.shown.indexOf(active.current) : -1
    if (!arriving && (removed < 0 || (document.activeElement !== document.body && !root.contains(document.activeElement)))) return
    const slot = arriving ? 0 : Math.min(removed, shown.length - 1)
    const item = root.querySelectorAll<HTMLElement>(".ib-item")[slot]
    active.current = item?.dataset.entry
    const field = arriving && window.matchMedia("(pointer: fine)").matches
      ? item?.querySelector<HTMLElement>("textarea:enabled") : null
    const next = field?.getClientRects().length ? field
      : item?.querySelector<HTMLElement>(".gask-who[tabindex], .ib-dtitle[tabindex]") ?? item ?? root.querySelector("h1")
    next?.focus({ preventScroll: true })
    if (slot <= 0) root.scrollTop = 0
    else item?.scrollIntoView({ block: "start" })
  }, [focus, needs, connected, selected, limit, sessionTick, jumpSeq])

  // Safari shrinks the visual viewport while the layout viewport can stay tall.
  useEffect(() => {
    const root = page.current
    const viewport = window.visualViewport
    if (!root || !viewport) return
    function fit() {
      if (!root || !viewport) return
      const field = root.querySelector<HTMLElement>("textarea:focus, input:focus")
      const bottom = viewport.offsetTop + viewport.height
      const inset = field ? Math.max(0, root.getBoundingClientRect().bottom - bottom) : 0
      root.style.setProperty("--ib-keyboard", inset + "px")
      if (field && inset) {
        const box = (field.closest("form") ?? field).getBoundingClientRect()
        root.scrollTop += Math.max(0, box.bottom - bottom + 16)
      }
    }
    viewport.addEventListener("resize", fit)
    root.addEventListener("focusin", fit)
    return () => {
      viewport.removeEventListener("resize", fit)
      root.removeEventListener("focusin", fit)
    }
  }, [])

  const messages = new Map(live.message.map(m => [m.id, m]))
  const projects = new Map(live.project.map(p => [p.id, p]))
  const replies = new Map<string, OutboxItem>()
  for (const item of outbox) {
    if (item.person === live.me?.id && item.re?.message) replies.set(item.re.message, item)
  }

  function card(n: Need) {
    const since = clock(n.at) + " · " + span(now - n.at)
    if (n.question && n.quest) {
      const quest = quests.get(n.quest)
      const question = quest?.questions?.find(q => q.id === n.question && q.state === "open")
      if (!quest || !question || (n.project && quest.project !== n.project) || (!isOwner(live.me) && (quest.project !== n.project || !quest.may))) return null
      const project = projects.get(quest.project)
      return <QuestionCard question={question} quest={quest} questHref={"#" + questPath(quest)}
        projectName={project?.name} archived={!!project?.archived} since={since}
        connected={connected} error={live.wrong} onAnswer={(id, text) => answer(quest.id, id, text)} />
    }
    if (n.kind === "question" && n.message) {
      const m = messages.get(n.message)
      if (!m || (n.project && m.project !== n.project) || (!isOwner(live.me) && (m.project !== n.project || m.ownerOnly))) return null
      return <GodQuestionView note={m} connected={connected} person={live.me?.id}
        projects={live.project} quests={live.quest} pending={replies.get(m.id)?.target.project === m.project ? replies.get(m.id) : undefined} since={since} reply={reply} />
    }
    const quest = n.quest ? quests.get(n.quest) : undefined
    const project = projects.get(quest?.project ?? n.project ?? "")
    if (!isOwner(live.me) && (!quest || quest.project !== n.project || quest.state !== "push?" || !quest.may?.includes("push"))) return null
    if (quest && isHelp(n)) return <Plate as="article" tone="you" cut="md" pad="sm" className="ib-decision">
      <div className="ib-dhead">
        <div className="ib-dmeta"><span>{project?.name ?? "Ichor"}</span><span>{since}</span></div>
        <h3 className="ib-dtitle" tabIndex={-1}>#{quest.n} · {quest.title}</h3>
      </div>
      <HelpAnswer quest={quest} />
      <a className="gk-btn" data-kind="quiet" href={"#" + questPath(quest)}>Open quest</a>
    </Plate>
    return <InboxDecision need={n} draftKey={questionDraftKey(draftKey(n), live.me?.id)} quest={quest} project={project} since={since}
      connected={connected} error={live.wrong} act={runAct} />
  }

  return <section ref={page} className="ib-page" aria-label="Inbox"
    onFocusCapture={e => { active.current = e.target.closest<HTMLElement>(".ib-item")?.dataset.entry }}>
    <style>{css}</style>
    <div className="ib-body">
      <header className="ib-head">
        <h1 tabIndex={-1}>Inbox <span className={mixed ? "gk-sr" : "ib-total"} aria-live="polite">{needs.length}</span></h1>
        {mixed && <Tabs className="ib-filters" label="Filter inbox" items={tabs} value={selected}
          onChange={id => {
            setFilter(id)
            if (page.current) page.current.scrollTop = 0
          }} />}
        {!!needs.length && <p className="ib-description">{mixed
          ? isOwner(live.me) ? "Across all workspaces" : "Projects you own"
          : questions ? "Every question that waits for your answer." : "Decisions waiting for review"}</p>}
      </header>
      {!connected && <p role="status">Offline. Answers wait for the connection.</p>}
      {focus && index < 0 && <p role="status">That question is already answered.</p>}
      {!needs.length ? <Empty className="ib-empty" title="Nothing waits for you."
        text="When an agent or a God asks something, it stands here." /> :
        <div className="ib-list" role={mixed ? "tabpanel" : undefined}
          aria-label={mixed ? tabs.find(t => t.id === selected)?.label : undefined}>
          {shown.map(n => <div key={entry(n)} className="ib-item" tabIndex={-1}
            onClickCapture={() => { active.current = entry(n) }}
            data-entry={entry(n)} data-quest={n.quest} data-focused={entry(n) === focus || n.key === focus || undefined}
            data-decision={!isQuestion(n) || undefined}>{card(n)}</div>)}
        </div>}
      {visible.length > limit && <Button kind="quiet" onClick={() => setLimit(needs.length)}>
        Show {visible.length - limit} more
      </Button>}
    </div>
  </section>
}
