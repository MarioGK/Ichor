import { useMemo } from "react"
import type { Need } from "../../needs.ts"
import { order, useAllTasks, useLiveSlice } from "../live.ts"
import { liveNeeds } from "../notify.tsx"
import { questPath } from "../ui.tsx"
import { Empty, Plate, formatSince, useSlowClock } from "./kit.tsx"
import { QuestionCard } from "./question.tsx"
import { GodQuestion } from "./god-question.tsx"
import { hasHelpAnswer, HelpAnswer } from "./help-answer.tsx"
import css from "./inbox.css" with { type: "text" }

export function Inbox() {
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
  const now = useSlowClock()
  const connected = live.state === "open"
  const quests = new Map(live.quest.map(q => [q.id, q]))
  const isHelp = (n: Need) => {
    const quest = n.quest && quests.get(n.quest)
    return !!quest && hasHelpAnswer(quest)
      && (n.kind === "stuck" || (n.kind === "question" && !n.key.includes(":question:")))
  }
  const isQuestion = (n: Need) => n.kind === "question" || isHelp(n)
  const questions = needs.filter(isQuestion)
  const other = needs.filter(n => !isQuestion(n))
  const messages = new Map(live.message.map(m => [m.id, m]))
  const names = new Map(live.project.map(p => [p.id, p.name]))
  return <section className="ginbox" aria-label="Inbox">
    <style>{css}</style>
    <div className="ginbox-body">
      <header><h1>Inbox</h1><span role="status">{needs.length ? `${needs.length} waiting` : "All caught up"}</span></header>
      {!connected && <p role="status">Offline. Reconnect to answer.</p>}
      {!needs.length && <Empty title="No questions or decisions waiting" />}
      {[questions, other].map((group, i) => group.length > 0 && <section className="ginbox-group" data-decisions={i === 1 || undefined} key={i}>
        <h2>{i ? `Decisions and blockers · ${group.length}` : `Questions · ${group.length}`}</h2>
        {group.map(n => {
          const q = n.quest ? quests.get(n.quest) : undefined
          const question = q?.questions?.find(a => a.state === "open" && n.key === q.id + ":question:" + a.id)
          const note = n.message ? messages.get(n.message) : undefined
          const workspace = names.get(n.project ?? "")
          if (q && question) return <QuestionCard key={n.key} question={question} quest={q} owner compact
            projectName={workspace} connected={connected} error={live.wrong} questHref={"#" + questPath(q)}
            onAnswer={(question, text) => order("answer", { quest: q.id, question, text })} />

          const godQuestion = note && n.kind === "question" ? note : undefined
          const action = godQuestion ? "Open conversation" : n.kind === "plan" ? "Review plan"
            : n.kind === "ready" ? "Review delivery" : n.kind === "model" ? "Choose model"
            : n.kind === "stuck" ? "Review blocker" : q ? "Open quest" : "View details"
          const href = n.url.startsWith("/#") ? n.url.slice(1) : n.url
          return <Plate as="article" key={n.key} className="ginbox-item" tone="you">
            <div className="ginbox-meta"><strong>{workspace ?? "Ichor"}</strong><span>{formatSince(n.at, now)}</span></div>
            {godQuestion ? <GodQuestion note={godQuestion} need={n} workspace={workspace} connected={connected} />
              : <>
                <h3>{q ? `#${q.n} · ${q.title}` : n.title}</h3>
                {q && isHelp(n) ? <HelpAnswer quest={q} /> : <p>{n.body}</p>}
              </>}
            <a className="gk-btn" data-kind="quiet" href={href}>
              <span className="gk-btn-label">{action}</span>
            </a>
          </Plate>
        })}
      </section>)}
    </div>
  </section>
}
