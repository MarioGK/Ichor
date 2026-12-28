import { reviewed } from "../../quest-confirmation.ts"
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { Need } from "../../needs.ts"
import { isOwner } from "../../rights.ts"
import type { Quest, Task } from "../../types.ts"
import { activeAnswer, subscribeAnswer } from "../answer-session.ts"
import { hasInbox } from "../decisions.ts"
import { liveSnapshot, onLive, order, useAllTasks, useLiveSlice, useLiveStore, type State } from "../live.ts"
import { liveNeeds } from "../notify.tsx"
import { useOutbox, type OutboxItem } from "../outbox.ts"
import { clock, Icon, questPath, span } from "../ui.tsx"
import { answerImpact } from "./inbox-impact.ts"
import { InboxPriority } from "./inbox-priority.tsx"
import { InboxProjectPicker } from "./inbox-project-picker.tsx"
import { entry, inboxProjects, selectInbox } from "./inbox-projects.ts"
import { InboxDecision } from "./inbox-decision.tsx"
import { Button, Empty, Plate, Tabs, useSlowClock } from "./kit.tsx"
import { clearQuestionDraft, getStoredPicks, questionDraftKey, QuestionCard } from "./question.tsx"
import { GodQuestionView, replyToGod } from "./god-question.tsx"
import { hasHelpAnswer, HelpAnswer } from "./help-answer.tsx"
import { useJumpSeq } from "./search-state.ts"
import css from "./inbox.css" with { type: "text" }

const PAGE = 30
const EMPTY_TASKS: Task[] = []
const draftKey = (n: Need) => n.question ?? (n.message ? "god:" + n.message : n.quest ? "act:" + n.quest : n.key)
const onTasks = (f: () => void) => useLiveStore.subscribe((s, prev) => {
  if (s.allTasks !== prev.allTasks) f()
})
const readAllTasks = () => useLiveStore.getState().allTasks

export { replyToGod } from "./god-question.tsx"

export type InboxImpactProps = {
  quests: readonly Pick<Quest, "id" | "n" | "title" | "project">[]
  defaultOpen?: boolean
}

export function InboxImpact({ quests, defaultOpen = false }: InboxImpactProps) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()
  useEffect(() => {
    if (!quests.length && open) setOpen(false)
  }, [quests.length, open])
  if (!quests.length) return null
  const label = quests.length === 1
    ? "This answer unblocks 1 quest"
    : `This answer unblocks ${quests.length} quests`
  return <div className="ib-impact" data-inbox-impact="">
    <Button
      kind="quiet"
      size="sm"
      className="ib-impact-toggle"
      data-inbox-impact-toggle=""
      icon={<Icon name="down" size={14} />}
      feelKind="switch"
      aria-expanded={open}
      aria-controls={panelId}
      onMouseDown={e => e.preventDefault()}
      onClick={() => setOpen(v => !v)}
    >
      {label}
    </Button>
    <div id={panelId} className="ib-impact-panel" hidden={!open}>
      {open && <ul className="ib-impact-list" aria-label="Quests unblocked by this answer">
        {quests.map(q => <li key={q.id}>
          <a className="ib-impact-link" href={"#" + questPath(q)}>
            <span className="ib-impact-num">#{q.n}</span>
            <span className="ib-impact-title">{q.title}</span>
          </a>
        </li>)}
      </ul>}
    </div>
  </div>
}

type Props = {
  live: Pick<State, "me" | "state" | "wrong" | "quest" | "message" | "project">
  priorityProjects?: State["project"]
  tasks?: Task[]
  impactQueue?: ReturnType<typeof inboxProjects>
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
  const impactState = useSyncExternalStore(onLive, liveSnapshot, liveSnapshot)
  const impactTasks = useSyncExternalStore(onTasks, readAllTasks, readAllTasks)
  const priorityProjects = impactState.project
  const priorityOwner = impactState.me
  const tasks = useAllTasks()
  const needs = useMemo(
    () => liveNeeds({ ...live, task: tasks }),
    [live.me?.id, live.me?.role, live.quest, tasks, live.message, live.project, live.user, live.settings],
  )
  const sameImpact = impactState.me?.id === live.me?.id &&
    impactState.me?.role === live.me?.role &&
    impactState.quest === live.quest &&
    impactState.project === live.project &&
    impactState.message === live.message &&
    impactState.user === live.user &&
    impactState.settings === live.settings &&
    impactTasks === tasks
  const impactNeeds = useMemo(
    () => sameImpact ? needs : liveNeeds({ ...impactState, task: impactTasks }),
    [sameImpact, needs, impactState, impactTasks],
  )
  const impactQueue = useMemo(
    () => sameImpact ? undefined : inboxProjects(impactState, impactNeeds),
    [sameImpact, impactState.me?.id, impactState.me?.role, impactState.project, impactState.quest, impactState.message, impactNeeds],
  )
  const outbox = useOutbox()
  const now = useSlowClock()
  return <InboxView live={isOwner(priorityOwner) && priorityOwner?.id === live.me?.id ? { ...live, me: priorityOwner } : live}
    priorityProjects={priorityProjects} tasks={impactTasks} impactQueue={impactQueue} needs={needs} focus={focus} now={now} outbox={outbox}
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
  const panelId = useId()
  const previous = useRef<{ needs: Need[]; shown: string[] }>({ needs: [], shown: [] })
  const active = useRef<string | undefined>(undefined)
  const deferred = useRef(false)
  const lastSessionKey = useRef<string | undefined>(undefined)
  const jumpSeq = useJumpSeq()
  const lastJump = useRef(jumpSeq)
  const [link, setLink] = useState<{ focus?: string; handled: boolean; showAll: boolean }>({
    handled: false, showAll: false,
  })
  const { live, preference, chooseProject, focus: routeFocus, now, outbox, answer, reply, act } = props
  const session = useSyncExternalStore(subscribeAnswer, activeAnswer, () => undefined)
  const guarded = !!session && !!page.current?.contains(session.root)
  // Only freeze the owner's list. Project owners must immediately lose revoked cards.
  const priorities = live.me?.inboxPriority
  const last = useRef({ queue: props.queue, priorities })
  const holding = guarded && isOwner(live.me)
  useLayoutEffect(() => {
    if (!holding) last.current = { queue: props.queue, priorities }
  }, [holding, props.queue, priorities])
  const queue = holding ? last.current.queue : props.queue
  const impactQueue = props.impactQueue ?? props.queue
  const impactTasks = props.tasks ?? EMPTY_TASKS
  const [limit, setLimit] = useState(PAGE)
  const [filter, setFilter] = useState("all")
  const connected = live.state === "open"
  const { projects, quests, messages, eligible } = queue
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
      holding ? last.current.priorities : isOwner(live.me) ? priorities : undefined)
  const arriving = reveal && !!target
  const tabs = [
    { id: "all", label: "All", count: needs.length },
    { id: "questions", label: "Questions", count: questions },
    { id: "decisions", label: "Decisions", count: decisions },
  ]
  const shown = visible.slice(0, limit)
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
        // A missing God question alone cannot confirm this reader’s selection.
        if (n.message && !n.question && (getStoredPicks(dk)[0]?.length || live.message.find(m => m.id === n.message)?.multi)) continue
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
  }, [focus, eligible, connected, project, selected, mixed, limit, session, arriving, guarded, jumpSeq])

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
    return <InboxDecision need={n} draftKey={questionDraftKey(draftKey(n), live.me?.id)} quest={quest} project={project}
      tasks={quest && props.tasks ? props.tasks.filter(t => t.quest === quest.id) : undefined}
      since={since} connected={connected} error={live.wrong} act={runAct} />
  }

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
          if (page.current) page.current.scrollTop = 0
        }} />
        {isOwner(live.me) && <InboxPriority projects={(props.priorityProjects ?? live.project).filter(p => !p.archived)}
          priorities={priorities ?? {}} connected={connected} />}
        {mixed && <Tabs className="ib-filters" label="Filter inbox" items={tabs} value={selected}
          panelId={panelId} motionScope="inbox-filter"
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
      {!needs.length && project && eligible.length > 0 ? <div id={panelId} role={mixed ? "tabpanel" : undefined} aria-label={mixed ? tabs.find(t => t.id === selected)?.label : undefined}><Empty className="ib-empty" title="Nothing waits in this project."
        text="Choose All projects to see what’s waiting elsewhere." /></div> :
        !needs.length ? <div id={panelId} role={mixed ? "tabpanel" : undefined} aria-label={mixed ? tabs.find(t => t.id === selected)?.label : undefined}><Empty className="ib-empty" title="Nothing waits for you."
        text="When an agent or a God asks something, it stands here." /></div> :
        <div id={panelId} className="ib-list" role={mixed ? "tabpanel" : undefined}
          aria-label={mixed ? tabs.find(t => t.id === selected)?.label : undefined}>
          {shown.map(n => {
            const content = card(n)
            const currentNeed = content && isQuestion(n)
              ? (impactQueue === queue
                ? n
                : impactQueue.eligible.find(item => item.key === n.key && entry(item) === entry(n)))
              : undefined
            const impact = currentNeed ? answerImpact(currentNeed, impactQueue, impactTasks) : []
            return <div key={entry(n)} className="ib-item" tabIndex={-1}
              onClickCapture={() => { active.current = entry(n) }}
              data-entry={entry(n)} data-quest={n.quest} data-focused={entry(n) === focus || n.key === focus || undefined}
              data-decision={!isQuestion(n) || undefined}>
              {content}
              {content && isQuestion(n) && <InboxImpact quests={impact} />}
            </div>
          })}
        </div>}
      {visible.length > limit && <Button kind="quiet" onClick={() => setLimit(needs.length)}>
        Show {visible.length - limit} more
      </Button>}
    </div>
  </section>
}
