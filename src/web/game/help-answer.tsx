import { questConfirmation } from "../../quest-confirmation.ts"
import { useState } from "react"
import { asksForSecret } from "../../ask-risk.ts"
import { isOwner } from "../../rights.ts"
import { looksSecret } from "../../secret.ts"
import { firstSentence } from "../../status/shared.ts"
import type { Quest, QuestState } from "../../types.ts"
import { Icon } from "../icons.tsx"
import { useAnswerEditor, useAnswerState, type AnswerState } from "./answer-editor.ts"
import { change, liveSnapshot, useLiveSlice, type State } from "../live.ts"
import { readerKey } from "../reply-draft.ts"
import { Button, Field } from "./kit.tsx"
import { getQuestionDraft, setQuestionDraft } from "./question.tsx"
import css from "./help-answer.css" with { type: "text" }

const activeStates = new Set<QuestState>(["posted", "planning", "working", "judging", "pushing"])
const retryQuestion = /^(?:retry|try again)\?$/i
const sending = new Set<string>()

export function hasHelpAnswer(quest: Quest) {
  return quest.help?.state === "asked" && !!quest.help.question?.trim()
    && (quest.state === "stuck" || (!!quest.help.case && activeStates.has(quest.state)))
}

export function HelpAnswer({ quest }: { quest: Quest }) {
  if (!hasHelpAnswer(quest)) return null
  return <HelpReply key={`help:${quest.id}:${quest.help!.n}`} quest={quest} />
}

function HelpReply({ quest: current }: { quest: Quest }) {
  const key = readerKey(`help:${current.id}:${current.help!.n}`)
  const session = useAnswerEditor(key, current)
  const quest = session.original
  const help = quest.help!
  const question = help.question!.trim()
  const { connected, owner, archived } = useLiveSlice(s => ({
    connected: s.state === "open",
    owner: isOwner(s.me),
    archived: !!s.project.find(p => p.id === quest.project)?.archived,
  }))
  const canRetry = quest.state === "stuck" && !quest.undo && !quest.pushed && retryQuestion.test(question)
  const needsCredentials = asksForSecret(question)
  const reason = (help.case?.line || quest.why || "").trim()
  const detail = looksSecret(reason) ? "" : reason
  // Repair reports list every attempted fix before the remaining issue.
  const issue = detail.split("Still wrong:").at(-1)?.trim() || detail
  const cause = firstSentence(issue.split("\n", 1)[0], 140)
  const guidedRetry = canRetry && (help.mustAsk || help.total > 1)
  const suggestion = guidedRetry
    ? "Retry the quest. Reproduce the remaining blocker first, then fix it and run the checks that cover it."
    : undefined
  const [draft, setDraft] = useState(() => needsCredentials ? "" : getQuestionDraft(key))
  // Only open automatically on mount. Clearing the last character should keep the editor open.
  const [resume] = useState(!!draft)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  function inspect(live: State): AnswerState {
    if (live.state !== "open") return "offline"
    const q = live.quest.find(q => q.id === quest.id)
    return isOwner(live.me) && live.project.some(p => p.id === quest.project && !p.archived)
      && q && q.project === quest.project && hasHelpAnswer(q) && q.help?.n === help.n
      && q.help.question === help.question && (!canRetry || (q.state === "stuck" && !q.undo && !q.pushed))
      ? "open" : "stale"
  }
  const status = useAnswerState(session.active, connected, inspect)
  const stale = status === "stale"
  if (!owner || (archived && !session.active)) return null

  async function send(text?: string) {
    if (status !== "open" || pending || sending.has(key)) return
    if (text !== undefined && !text.trim()) return
    if (text && looksSecret(text)) {
      setDraft("")
      setQuestionDraft(key, "")
      setError("Put credentials in Settings.")
      return
    }
    const snapshot = liveSnapshot()
    const project = snapshot.project.find(p => p.id === quest.project)
    if (!project || inspect(snapshot) !== "open") return
    sending.add(key)
    setPending(true)
    setError("")
    try {
      const result = await change("quest", {
        id: quest.id,
        what: text === undefined ? "again" : "say",
        ...(text !== undefined && { text: text.trim() }),
        confirmation: questConfirmation(quest, project),
        helpWake: help.n,
        helpQuestion: help.question,
      })
      if (result.ok) {
        if (getQuestionDraft(key) === draft) setQuestionDraft(key, "")
        session.finish()
      } else {
        setPending(false)
        setError(result.cancelled ? "" : result.why)
      }
    } catch {
      setPending(false)
      setError("Ichor could not confirm the answer. Check the question before sending again.")
    } finally {
      sending.delete(key)
    }
  }

  const editor = <form onSubmit={e => { e.preventDefault(); void send(draft) }}>
    <Field label="Your answer">
      <textarea className="gask-input" rows={2} maxLength={20000} value={draft} readOnly={pending}
        placeholder={canRetry ? "What should change on this try?" : "Write your answer…"}
        onChange={e => {
          setDraft(e.target.value)
          setQuestionDraft(key, e.target.value)
          setError("")
        }} />
    </Field>
    <Button type="submit" full kind="you" icon={<Icon name="send" size={16} />}
      disabled={status !== "open" || pending || !draft.trim()}>Send answer</Button>
  </form>

  return <section {...session.events} className="help-answer" aria-label="Answer the quest question">
    <style>{css}</style>
    <h3>{question} {canRetry && <span>Recommended</span>}</h3>
    {needsCredentials ? <>
      <p>Use Settings to provide credentials.</p>
      <a className="gk-btn" data-kind="quiet" href={`#w/${quest.project}/setup`}>Open Settings</a>
    </> : canRetry ? <>
      <div className="help-answer-recommended">
        <p>{suggestion ? "Reproduce the issue, fix it and rerun the affected checks." : "Start a fresh attempt at this quest."}</p>
        <Button full kind={draft.trim() ? "quiet" : "you"} icon={<Icon name="retry" size={16} />}
          asksFirst={!!draft.trim()} confirmLabel="Retry without my draft" disabled={status !== "open" || pending}
          onClick={() => void send(suggestion)}>{suggestion ? "Retry with this plan" : "Try again"}</Button>
      </div>
      <details open={resume}>
        <summary className="fold-sum" onClick={e => {
          // Keep focus in this tap so mobile Safari opens the keyboard.
          const details = e.currentTarget.closest("details")
          if (!details || details.open) return
          e.preventDefault()
          details.open = true
          details.querySelector("textarea")?.focus()
        }}><Icon name="down" size={14} />Write a different answer</summary>
        {editor}
      </details>
    </> : editor}
    {status === "offline" && <p data-answer-offline role="status">Reconnect to send. Your draft stays here.</p>}
    {stale && !pending && <div role="status">
      This question changed or closed. You can’t send this answer. Copy anything you want to keep before leaving.
      <Button kind="quiet" onClick={session.finish}>Done</Button>
    </div>}
    {pending && <p role="status">Sending…</p>}
    {error && <p role="alert">{error}</p>}
    {cause && detail !== question && <details className="help-answer-reason">
      <summary className="fold-sum"><Icon name="down" size={14} />Why it stopped</summary>
      <p>{cause}</p>
      {cause !== detail && <details>
        <summary className="fold-sum"><Icon name="down" size={14} />Full details</summary>
        <p>{detail}</p>
      </details>}
    </details>}
  </section>
}
