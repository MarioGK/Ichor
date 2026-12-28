import { reviewed } from "../../quest-confirmation.ts"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { Need } from "../../needs.ts"
import { isOwner } from "../../rights.ts"
import { activeAnswer, subscribeAnswer } from "../answer-session.ts"
import { canAnswerQuest, hasInbox } from "../decisions.ts"
import { liveSnapshot, onLive, order, useAllTasks, type State } from "../live.ts"
import { liveNeeds } from "../notify.tsx"
import { useOutbox, type OutboxItem } from "../outbox.ts"
import { clock, questPath, span } from "../ui.tsx"
import { InboxPriority } from "./inbox-priority.tsx"
import { InboxProjectPicker } from "./inbox-project-picker.tsx"
import { entry, inboxProjects, selectInbox } from "./inbox-projects.ts"
import { InboxSnoozeControl } from "./inbox-snooze-control.tsx"
import { splitSnoozes, useSnoozeNow } from "./inbox-snooze-state.ts"
import { InboxDecision } from "./inbox-decision.tsx"
import { Button, Empty, Plate, Tabs, useSlowClock } from "./kit.tsx"
import { clearQuestionDraft, questionDraftKey, QuestionCard } from "./question.tsx"
import { GodQuestionView, replyToGod } from "./god-question.tsx"
import { hasHelpAnswer, HelpAnswer } from "./help-answer.tsx"
import { useJumpSeq } from "./search.tsx"
import css from "./inbox.css" with { type: "text" }

const PAGE = 30
const draftKey = (n: Need) => n.question ?? (n.message ? "god:" + n.message : n.quest ? "act:" + n.quest : n.key)

export { replyToGod } from "./god-question.tsx"

type Props = {
  live: Pick<State, "me" | "state" | "wrong" | "quest" | "message" | "project">
  priorityProjects?: State["project"]
  needs: Need[]
  focus?: string
  now: number
  outbox: readonly OutboxItem[]
  answer: (quest: string, question: string, text: string) => boolean
  reply: typeof replyToGod
  act?: (quest: string, what: string, text?: string) => boolean
}

export function Inbox({ focus }: { focus?: string }) {
  // The editor's page snapshot can lag behind a revocation, reply or personal reminder.
  const live = useSyncExternalStore(onLive, liveSnapshot, liveSnapshot)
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
    act={(id, what, text) => {
      const q = live.quest.find(item => item.id === id)
      return !!q && order("quest", { id, what, text, ...reviewed(q, live.project.find(p => p.id === q.project)) })
    }} />
}

export function InboxView(props: Props) {
  return <ScopedInbox key={props.live.me?.id} {...props} />
}

export function saveInboxProject(person: string | undefined, id: string) {
  if (!person) return
  try {
    if (id) localStorage.setItem("inbox-project:" + person, id)
    else localStorage.removeItem("inbox-project:" + person)
  } catch { /* Keep the in-memory choice when storage is unavailable. */ }
}

export function reconcileInboxProject(person: string | undefined, preference: string,
  projects: ReadonlyMap<string, unknown>, connected: boolean) {
  if (!connected || !preference || projects.has(preference)) return preference
  saveInboxProject(person, "")
  return ""
}

function ScopedInbox(props: Props) {
  const { live, needs: pending } = props
  const person = live.me?.id
  const [preference, setPreference] = useState(() => {
    try { return person ? localStorage.getItem("inbox-project:" + person) ?? "" : "" } catch { return "" }
  })
  function chooseProject(id: string) {
    setPreference(id)
    saveInboxProject(person, id)
  }
  const queue = useMemo(() => inboxProjects(live, pending),
    [live.me?.id, live.me?.role, live.project, live.quest, live.message, pending])
  useEffect(() => {
    // Only a completed hello makes a missing project authoritative, even on loss of the last role.
    const next = reconcileInboxProject(person, preference, queue.projects, live.state === "open")
    if (next !== preference) setPreference(next)
  }, [person, preference, queue.projects, live.state])
  if (!hasInbox(live.me, live.project)) return null
  return <OwnerInbox {...props} queue={queue} preference={preference} chooseProject={chooseProject} />
}

function OwnerInbox(props: Props & {
  queue: ReturnType<typeof inboxProjects>
  preference: string
  chooseProject: (id: string) => void
}) {
  const page = useRef<HTMLElement>(null)
  const previous = useRef<{ needs: Need[]; shown: string[] }>({ needs: [], shown: [] })
  const active = useRef<string | undefined>(undefined)
  const deferred = useRef(false)
  const lastSessionKey = useRef<string | undefined>(undefined)
  const jumpSeq = useJumpSeq()
  const lastJump = useRef(jumpSeq)
  const [link, setLink] = useState<{ focus?: string; handled: boolean; showAll: boolean }>({
    handled: false, showAll: false,
  })
  const { live, preference, chooseProject, focus: routeFocus, now, outbox, reply, act, queue } = props
  const session = useSyncExternalStore(subscribeAnswer, activeAnswer, () => undefined)
  const guarded = !!session && !!page.current?.contains(session.root)
  const priorities = live.me?.inboxPriority
  const [limit, setLimit] = useState(PAGE)
  const [laterLimit, setLaterLimit] = useState(PAGE)
  const [sending, setSending] = useState<string>()
  useEffect(() => {
    if (sending && (live.wrong || live.state !== "open" || !queue.eligible.some(n => n.question === sending))) {
      setSending(undefined)
    }
  }, [sending, queue.eligible, live.wrong, live.state])
  const answer: Props["answer"] = (quest, question, text) => {
    const sent = props.answer(quest, question, text)
    if (sent) setSending(question)
    return sent
  }
  const [filter, setFilter] = useState("all")
  const connected = live.state === "open"
  const { eligible } = queue
  const last = useRef({ queue, active: [] as Need[], snoozed: [] as Need[] })
  const { projects, quests, messages } = guarded ? last.current.queue : queue
  const isHelp = (n: Need) => {
    const q = n.quest ? quests.get(n.quest) : undefined
    return !!q && !n.question && (n.kind === "stuck" || n.kind === "question") && hasHelpAnswer(q)
  }
  const isQuestion = (n: Need) => n.kind === "question" || isHelp(n)
  // Defer a new route while typing. Once revealed, a link yields to manual filters.
  const focus = guarded ? link.focus : routeFocus
  // A second notification tap can target the same URL after a manual filter change.
  const sameLink = link.focus === focus && (guarded || jumpSeq === lastJump.current)
  const reveal = !guarded && !!focus && (!sameLink || !link.handled)
  const { preferred, project, needs, questions, decisions, mixed, selected, visible, target } =
    selectInbox(queue, sameLink && link.showAll ? "" : preference, filter, isQuestion, focus, reveal,
      isOwner(live.me) ? priorities : undefined)
  const arriving = reveal && !!target
  const tabs = [
    { id: "all", label: "All", count: needs.length },
    { id: "questions", label: "Questions", count: questions },
    { id: "decisions", label: "Decisions", count: decisions },
  ]
  const records = live.me?.inboxSnoozes
  const currentTime = useSnoozeNow(records, now)
  const groups = splitSnoozes(visible, records, currentTime)
  const current = new Map(eligible.map(n => [n.key, n]))
  // Hold positions, never authority. Only an accessible editor can stay for stale-draft recovery.
  const editing = session?.root.closest<HTMLElement>(".ib-item")?.dataset.entry
  function stillOpen(n: Need) {
    const next = current.get(n.key)
    return next?.at === n.at && next.project === n.project && entry(next) === entry(n)
  }
  function retain(n: Need) {
    if (stillOpen(n)) return true
    if (entry(n) !== editing || !n.project || !queue.projects.has(n.project)) return false
    return n.quest ? queue.quests.get(n.quest)?.project === n.project
      : !!n.message && queue.messages.get(n.message)?.project === n.project
  }
  const first = guarded ? last.current.active.filter(retain) : groups.active.slice(0, limit)
  const later = guarded ? last.current.snoozed.filter(retain) : groups.snoozed.slice(0, laterLimit)
  const shown = [...first, ...later]
  useLayoutEffect(() => {
    if (!guarded) last.current = { queue, active: first, snoozed: later }
  })
  const shownKeys = JSON.stringify(shown.map(entry))
  const runAct = act ?? (() => false)

  useEffect(() => {
    lastJump.current = jumpSeq
    const root = page.current
    const session = activeAnswer()
    if (session && root?.contains(session.root)) {
      lastSessionKey.current = session.key
      deferred.current = true
      return
    }
    if (!sameLink || arriving) setLink({ focus, handled: arriving, showAll: arriving && project !== preferred })
    if (arriving || !mixed) setFilter("all")
    const catchingUp = deferred.current
    deferred.current = false
    const protectedKey = catchingUp ? lastSessionKey.current : undefined
    if (catchingUp) lastSessionKey.current = undefined
    const before = previous.current
    previous.current = { needs: eligible, shown: shown.map(entry) }
    const open = new Set(eligible.map(entry))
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
    const slot = arriving && target ? shown.indexOf(target) : Math.min(removed, shown.length - 1)
    const item = root.querySelectorAll<HTMLElement>(".ib-item")[slot]
    active.current = item?.dataset.entry
    const field = arriving && window.matchMedia("(pointer: fine)").matches
      ? item?.querySelector<HTMLElement>("textarea:enabled") : null
    const next = field?.getClientRects().length ? field
      : item?.querySelector<HTMLElement>(".gask-who[tabindex], .ib-dtitle[tabindex]") ?? item ?? root.querySelector("h1")
    next?.focus({ preventScroll: true })
    if (slot <= 0) root.scrollTop = 0
    else item?.scrollIntoView({ block: "start" })
  }, [focus, eligible, connected, project, selected, mixed, shownKeys, session, arriving, guarded, jumpSeq])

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
        projects={queue.accessible} quests={queue.accessibleQuests}
        pending={replies.get(m.id)?.target.project === m.project ? replies.get(m.id) : undefined} since={since} reply={reply} />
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

  function canSnooze(n: Need) {
    if (!live.me || n.kind !== "question" || !n.project || !stillOpen(n)) return false
    if (n.quest && n.question) {
      const q = queue.quests.get(n.quest)
      const ask = q?.questions?.find(item => item.id === n.question)
      return n.key === n.quest + ":question:" + n.question && sending !== n.question &&
        ask?.at === n.at && !ask.repeat &&
        canAnswerQuest(live.me, queue.projects.get(n.project), q, n.question)
    }
    if (!n.message || n.key !== "ask:" + n.message) return false
    const note = queue.messages.get(n.message)
    const pending = replies.get(n.message)
    return note?.at === n.at && note.from === "god" && note.asks && !note.wake &&
      (isOwner(live.me) || (!note.other && !note.questChat)) &&
      (!pending || pending.target.project !== n.project || !!pending.wrong)
  }

  // A single flat sequence keeps the keyed editor mounted across the section boundary.
  const rows = shown.map(n => {
    const content = card(n)
    return <div key={entry(n)} className="ib-item" tabIndex={-1}
      onClickCapture={() => { active.current = entry(n) }}
      data-entry={entry(n)} data-quest={n.quest} data-focused={entry(n) === focus || n.key === focus || undefined}
      data-decision={!isQuestion(n) || undefined}>
      {content}
      {content && canSnooze(n) && <InboxSnoozeControl need={n} person={live.me?.id}
        records={records} connected={connected} now={currentTime} />}
    </div>
  })
  if (later.length) rows.splice(first.length, 0, <h2 key="ib-snoozed" className="ib-snoozed">Snoozed</h2>)
  if (groups.active.length > limit) rows.splice(first.length, 0,
    <Button key="ib-more" className="ib-more" kind="quiet" onClick={() => setLimit(groups.active.length)}>
      Show {groups.active.length - limit} more
    </Button>)
  if (groups.snoozed.length > laterLimit) rows.push(
    <Button key="ib-more-later" className="ib-more" kind="quiet" onClick={() => setLaterLimit(groups.snoozed.length)}>
      Show {groups.snoozed.length - laterLimit} more snoozed
    </Button>)

  return <section ref={page} className="ib-page" aria-label="Inbox"
    onFocusCapture={e => { active.current = e.target.closest<HTMLElement>(".ib-item")?.dataset.entry }}>
    <style>{css}</style>
    <div className="ib-body">
      <header className="ib-head">
        <h1 tabIndex={-1}>Inbox <span className={mixed ? "gk-sr" : "ib-total"} aria-live="polite">{needs.length}</span></h1>
        <InboxProjectPicker options={queue.options} value={project} onChange={id => {
          chooseProject(id)
          setLink({ focus: routeFocus, handled: true, showAll: false })
          setLimit(PAGE)
          setLaterLimit(PAGE)
          if (page.current) page.current.scrollTop = 0
        }} />
        {isOwner(live.me) && <InboxPriority projects={(props.priorityProjects ?? live.project).filter(p => !p.archived)}
          priorities={priorities ?? {}} connected={connected} />}
        {mixed && <Tabs className="ib-filters" label="Filter inbox" items={tabs} value={selected}
          onChange={id => {
            setFilter(id)
            if (page.current) page.current.scrollTop = 0
          }} />}
        {!!needs.length && <p className="ib-description">{mixed
          ? project ? "Questions and decisions" : isOwner(live.me) ? "Across all workspaces" : "Projects you own"
          : questions ? "Every question that waits for your answer." : "Decisions waiting for review"}</p>}
      </header>
      {!connected && <p role="status">Offline. Answers wait for the connection.</p>}
      {focus && !target && <p role="status">That question is already answered.</p>}
      {!shown.length && !needs.length && project && eligible.length > 0 ? <Empty className="ib-empty" title="Nothing waits in this project."
        text="Choose All projects to see what’s waiting elsewhere." /> :
        !shown.length && !needs.length ? <Empty className="ib-empty" title="Nothing waits for you."
        text="When an agent or a God asks something, it stands here." /> :
        <div className="ib-list" role={mixed ? "tabpanel" : undefined}
          aria-label={mixed ? tabs.find(t => t.id === selected)?.label : undefined}>
          {rows}
        </div>}
    </div>
  </section>
}
