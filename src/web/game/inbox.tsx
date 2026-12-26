import { useEffect, useMemo, useRef, useState } from "react"
import { plain } from "../../blocks.ts"
import { questionParts } from "../../needs-words.ts"
import type { Need } from "../../needs.ts"
import { isOwner } from "../../rights.ts"
import type { Message } from "../../types.ts"
import { MessageBlocks } from "../blocks.tsx"
import { order, useAllTasks, useLiveSlice, type State } from "../live.ts"
import { liveNeeds } from "../notify.tsx"
import { enqueue, useOutbox, type OutboxItem } from "../outbox.ts"
import { clock, Icon, questPath, span } from "../ui.tsx"
import { InboxDecision } from "./inbox-decision.tsx"
import { Button, Empty, useSlowClock } from "./kit.tsx"
import { clearQuestionDraft, QuestionCard } from "./question.tsx"
import css from "./inbox.css" with { type: "text" }

const PAGE = 30
const entry = (n: Need) => n.question ?? n.message ?? n.key
const draftKey = (n: Need) => n.question ?? (n.message ? "god:" + n.message : n.quest ? "act:" + n.quest : n.key)

export function replyToGod(person: string | undefined, message: Message, who: string, text: string) {
  const result = enqueue({
    person, chat: message.project, target: () => ({ project: message.project }),
    text, files: [], re: { message: message.id, who, text: message.text },
  })
  return result.ok ? true : result.note
}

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
  return isOwner(props.live.me) ? <OwnerInbox {...props} /> : null
}

function OwnerInbox({ live, needs, focus, now, outbox, answer, reply, act }: Props) {
  const page = useRef<HTMLElement>(null)
  const previous = useRef<{ focus?: string; needs: Need[] }>({ needs: [] })
  const [limit, setLimit] = useState(PAGE)
  const connected = live.state === "open"
  const ordered = [...needs].sort((a, b) => {
    const aq = a.kind === "question" ? 0 : 1
    const bq = b.kind === "question" ? 0 : 1
    return aq - bq || a.at - b.at || entry(a).localeCompare(entry(b))
  })
  const index = focus ? ordered.findIndex(n => entry(n) === focus || n.key === focus) : -1
  if (index > 0) ordered.unshift(...ordered.splice(index, 1))
  const runAct = act ?? (() => false)

  useEffect(() => {
    const before = previous.current
    previous.current = { focus, needs }
    const open = new Set(needs.map(entry))
    const gone = before.needs.filter(n => !open.has(entry(n)))
    if (connected) {
      for (const n of gone) clearQuestionDraft(draftKey(n))
    }
    const arriving = focus && open.has(focus) &&
      (before.focus !== focus || !before.needs.some(n => entry(n) === focus))
    const root = page.current
    if (!root || (!arriving && !gone.length)) return
    root.scrollTop = 0
    const field = arriving && window.matchMedia("(pointer: fine)").matches
      ? root.querySelector<HTMLElement>(".ib-item:first-child textarea:enabled") : null
    const next = field ?? root.querySelector<HTMLElement>(".gask-who, .ib-dtitle") ?? root.querySelector("h1")
    next?.focus({ preventScroll: true })
  }, [focus, needs, connected])

  // Safari shrinks the visual viewport while the layout viewport can stay tall.
  useEffect(() => {
    const root = page.current
    const viewport = window.visualViewport
    if (!root || !viewport) return
    function fit() {
      if (!root || !viewport) return
      const field = root.querySelector<HTMLElement>(".gask-input:focus")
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

  const quests = new Map(live.quest.map(q => [q.id, q]))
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
      if (!quest || !question) return null
      const project = projects.get(quest.project)
      return <QuestionCard question={question} quest={quest} questHref={"#" + questPath(quest)}
        projectName={project?.name} archived={!!project?.archived} since={since}
        connected={connected} error={live.wrong} onAnswer={(id, text) => answer(quest.id, id, text)} />
    }
    if (n.kind === "question" && n.message) {
      const m = messages.get(n.message)
      if (!m) return null
      const project = projects.get(m.project)
      const who = project ? "The God of " + project.name : "The God"
      const pending = replies.get(m.id)
      const parts = questionParts(plain(m.text, { brackets: true, workspace: project?.name }))
      const folded = Boolean(parts.head && parts.rest)
      return <QuestionCard
        question={{ id: draftKey(n), state: "open", kind: "asked", about: "other",
          parts: [{ text: m.text, choices: m.answers ?? [] }] }}
        asker={who + " asks"} since={since} project={m.project} archived={!!project?.archived}
        questHref={`#w/${m.project}/chat/${m.id}`}
        body={<div className="ib-message">{folded ? <>
          <p className="gask-text">{parts.head}</p>
          <details className="ib-context">
            <summary><Icon name="down" size={14} />Context</summary>
            <MessageBlocks text={parts.rest} allowBrackets
              projectId={m.project} projects={live.project} quests={live.quest} />
          </details>
        </> : <MessageBlocks text={m.text} allowBrackets
          projectId={m.project} projects={live.project} quests={live.quest} />}</div>}
        connected={connected} error={pending?.wrong} queued={!!pending && !pending.wrong}
        onAnswer={(_, text) => reply(live.me?.id, m, who, text)} />
    }
    const quest = n.quest ? quests.get(n.quest) : undefined
    const project = projects.get(quest?.project ?? n.project ?? "")
    return <InboxDecision need={n} quest={quest} project={project} since={since}
      connected={connected} error={live.wrong} act={runAct} />
  }

  return <section ref={page} className="ib-page" aria-label="Inbox">
    <style>{css}</style>
    <div className="ib-body">
      <header className="ib-head">
        <h1 tabIndex={-1}>Inbox <span aria-live="polite">{needs.length}</span></h1>
        <p>Every question that waits for your answer.</p>
      </header>
      {!connected && <p role="status">Offline. Answers wait for the connection.</p>}
      {focus && index < 0 && <p role="status">That question is already answered.</p>}
      {!needs.length ? <Empty className="ib-empty" title="Nothing waits for you."
        text="When an agent or a God asks something, it stands here." /> :
        <div className="ib-list">
          {ordered.slice(0, limit).map(n => <div key={entry(n)} className="ib-item"
            data-entry={entry(n)} data-focused={entry(n) === focus || n.key === focus || undefined}
            data-decision={n.kind !== "question" || undefined}>{card(n)}</div>)}
        </div>}
      {needs.length > limit && <Button kind="quiet" onClick={() => setLimit(needs.length)}>
        Show {needs.length - limit} more
      </Button>}
    </div>
  </section>
}
