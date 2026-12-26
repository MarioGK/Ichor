import { useState } from "react"
import { asksForSecret } from "../../ask-risk.ts"
import { oneLine } from "../../needs-words.ts"
import { isOwner } from "../../rights.ts"
import { looksSecret } from "../../secret.ts"
import type { Quest, QuestState } from "../../types.ts"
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
  const reason = oneLine(help.case?.line || quest.why || "")
  const detail = looksSecret(reason) ? "" : reason
  const blocker = detail.split("Still wrong: ").at(-1) ?? ""
  const context = blocker.length > 230 ? blocker.slice(0, 227).trimEnd() + "…" : blocker
  const guidedRetry = canRetry && (help.mustAsk || help.total > 1)
  const suggestion = guidedRetry
    ? "Retry the quest. Reproduce the remaining blocker first, then fix it and run the checks that cover it."
    : undefined
  const [draft, setDraft] = useState(() => needsCredentials ? "" : getQuestionDraft(key))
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

  return <section className="help-answer" aria-label="Answer the quest question">
    <style>{css}</style>
    <h3>{question}</h3>
    {context && context !== question && <p>{context}</p>}
    {detail !== context && <details><summary>Why it stopped</summary><p>{detail}</p></details>}
    {!connected && <p role="status">Reconnect to send an answer.</p>}
    {needsCredentials ? <>
      <p>Use Settings to provide credentials.</p>
      <a className="gk-btn" data-kind="quiet" href={`#w/${quest.project}/setup`}>Open Settings</a>
    </> : <>
      {canRetry && <div className="help-answer-recommended">
        <p><strong>Recommended</strong> {suggestion ?? "Try the quest again."}</p>
        <Button kind="you" disabled={!connected || pending}
          onClick={() => void send(suggestion)}>{suggestion ? "Retry with this plan" : "Try again"}</Button>
      </div>}
      <details open={canRetry ? undefined : true}>
        <summary>{canRetry ? "Write a different answer" : "Write an answer"}</summary>
        <form onSubmit={e => { e.preventDefault(); void send(draft) }}>
          <Field label="Your answer">
            <textarea rows={2} maxLength={20000} value={draft} disabled={pending} onChange={e => {
              setDraft(e.target.value)
              setQuestionDraft(key, e.target.value)
              setError("")
            }} />
          </Field>
          <Button type="submit" kind={canRetry ? "quiet" : "you"} disabled={!connected || pending || !draft.trim()}>Send answer</Button>
        </form>
      </details>
    </>}
    {pending && <p role="status">Sending…</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}
