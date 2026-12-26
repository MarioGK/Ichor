import { useState } from "react"
import { asksForSecret } from "../../ask-risk.ts"
import { isOwner } from "../../rights.ts"
import { looksSecret } from "../../secret.ts"
import { firstSentence } from "../../status/shared.ts"
import type { Quest, QuestState } from "../../types.ts"
import { Icon } from "../icons.tsx"
import { change, liveSnapshot, useLiveSlice } from "../live.ts"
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

function HelpReply({ quest }: { quest: Quest }) {
  const help = quest.help!
  const question = help.question!.trim()
  const key = `help:${quest.id}:${help.n}`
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
  if (!owner || archived) return null

  async function send(text?: string) {
    if (!connected || pending || sending.has(key)) return
    if (text !== undefined && !text.trim()) return
    if (text && looksSecret(text)) {
      setDraft("")
      setQuestionDraft(key, "")
      setError("Put credentials in Settings.")
      return
    }
    const current = liveSnapshot().quest.find(q => q.id === quest.id)
    if (!current || !hasHelpAnswer(current) || current.help?.n !== help.n || current.help.question?.trim() !== question) {
      setError("This question has changed. Open the current question to answer.")
      return
    }
    sending.add(key)
    setPending(true)
    setError("")
    try {
      const result = await change("quest", {
        id: quest.id,
        what: text === undefined ? "again" : "say",
        ...(text !== undefined && { text: text.trim() }),
        helpWake: help.n,
        helpQuestion: help.question,
      })
      if (result.ok) setQuestionDraft(key, "")
      else {
        setPending(false)
        setError(result.why)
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
      <textarea className="gask-input" rows={2} maxLength={20000} value={draft} disabled={pending}
        placeholder={canRetry ? "What should change on this try?" : "Write your answer…"}
        onChange={e => {
          setDraft(e.target.value)
          setQuestionDraft(key, e.target.value)
          setError("")
        }} />
    </Field>
    <Button type="submit" full kind="you" icon={<Icon name="send" size={16} />}
      disabled={!connected || pending || !draft.trim()}>Send answer</Button>
  </form>

  return <section className="help-answer" aria-label="Answer the quest question">
    <style>{css}</style>
    <h3>{question} {canRetry && <span>Recommended</span>}</h3>
    {!connected && <p role="status">Reconnect to send. Your draft stays here.</p>}
    {needsCredentials ? <>
      <p>Use Settings to provide credentials.</p>
      <a className="gk-btn" data-kind="quiet" href={`#w/${quest.project}/setup`}>Open Settings</a>
    </> : canRetry ? <>
      <div className="help-answer-recommended">
        <p>{suggestion ? "Reproduce the issue, fix it and rerun the affected checks." : "Start a fresh attempt at this quest."}</p>
        <Button full kind={draft.trim() ? "quiet" : "you"} icon={<Icon name="retry" size={16} />}
          asksFirst={!!draft.trim()} confirmLabel="Retry without my draft" disabled={!connected || pending}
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
