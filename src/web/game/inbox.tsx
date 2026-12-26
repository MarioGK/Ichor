import { useMemo, useState } from "react"
import { asksForSecret } from "../../ask-risk.ts"
import { plain } from "../../blocks.ts"
import { questionParts } from "../../needs-words.ts"
import type { Need } from "../../needs.ts"
import { looksSecret } from "../../secret.ts"
import type { Message } from "../../types.ts"
import { order, useAllTasks, useLiveSlice } from "../live.ts"
import { liveNeeds } from "../notify.tsx"
import { enqueue } from "../outbox.ts"
import { questPath } from "../ui.tsx"
import { Button, Empty, Field, Plate, formatSince, useSlowClock } from "./kit.tsx"
import { getQuestionDraft, QuestionCard, setQuestionDraft } from "./question.tsx"
import css from "./inbox.css" with { type: "text" }

/** A God question follows the normal reply path, preserving its message reference. */
function Reply({ note, need, connected }: { note: Message; need: Need; connected: boolean }) {
  const key = "god:" + note.id
  const [text, setText] = useState(() => getQuestionDraft(key))
  const [sent, setSent] = useState(false)
  const [error, setError] = useState("")
  if (asksForSecret(note.text)) return <a className="gk-btn" data-kind="quiet" href={`#w/${note.project}/setup`}>
    <span className="gk-btn-label">Manage credentials in Settings</span>
  </a>
  function send(value: string) {
    if (!connected || sent || !value.trim()) return
    if (looksSecret(value)) return setError("Put credentials in Settings.")
    const result = enqueue({ chat: note.project, target: () => ({ project: note.project }),
      text: value.trim(), files: [], re: { message: note.id, who: "God", text: note.text } })
    if (!result.ok) return setError(result.note)
    setQuestionDraft(key, "")
    setSent(true)
  }
  return <form onSubmit={e => { e.preventDefault(); send(text) }}>
    {need.answers.length > 0 && <div className="ginbox-choices">
      {need.answers.map(a => <Button key={a.label} kind="quiet" type="button" disabled={!connected || sent}
        onClick={() => send(a.text || a.label)}>{a.label}</Button>)}
    </div>}
    <Field label="Your reply" error={error || undefined}>
      <textarea rows={2} maxLength={20000} value={text}
        disabled={sent} onChange={e => { setText(e.target.value); setQuestionDraft(key, e.target.value); setError("") }} />
    </Field>
    <Button type="submit" kind="you" disabled={!connected || sent || !text.trim()}>{sent ? "Sending…" : "Send answer"}</Button>
  </form>
}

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
  const questions = needs.filter(n => n.kind === "question")
  const other = needs.filter(n => n.kind !== "question")
  const quests = new Map(live.quest.map(q => [q.id, q]))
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
          const content = godQuestion && questionParts(plain(godQuestion.text, { brackets: true, workspace }))
          const action = godQuestion ? "Open conversation" : n.kind === "plan" ? "Review plan"
            : n.kind === "ready" ? "Review delivery" : n.kind === "model" ? "Choose model"
            : n.kind === "stuck" ? "Review blocker" : q ? "Open quest" : "View details"
          const href = n.url.startsWith("/#") ? n.url.slice(1) : n.url
          return <Plate as="article" key={n.key} className="ginbox-item" tone="you">
            <div className="ginbox-meta"><strong>{workspace ?? "Ichor"}</strong><span>{formatSince(n.at, now)}</span></div>
            <h3>{content?.head || (q ? `#${q.n} · ${q.title}` : n.title)}</h3>
            {godQuestion ? <>
              {content?.rest && <details className="ginbox-context"><summary>Context</summary><p>{content.rest}</p></details>}
              <Reply note={godQuestion} need={n} connected={connected} />
            </> : <p>{n.body}</p>}
            <a className="gk-btn" data-kind="quiet" href={href}>
              <span className="gk-btn-label">{action}</span>
            </a>
          </Plate>
        })}
      </section>)}
    </div>
  </section>
}
