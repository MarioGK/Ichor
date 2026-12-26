import { useRef, useState } from "react"
import { asksForSecret } from "../../ask-risk.ts"
import { plain } from "../../blocks.ts"
import { questionParts } from "../../needs-words.ts"
import type { Need } from "../../needs.ts"
import { looksSecret } from "../../secret.ts"
import type { Message } from "../../types.ts"
import { enqueue } from "../outbox.ts"
import { Button, Field } from "./kit.tsx"
import { getQuestionDraft, setQuestionDraft } from "./question.tsx"
import css from "./god-question.css" with { type: "text" }

const recommendationLine = /^[ \t]*(?:recommended(?: answer| option)?|recommendation)[ \t]*:[ \t]*(.+?)[ \t]*\r?$/im
const ownerDecision = /\b(?:approv\w*|confirm\w*|rent\w*|buy|purchas\w*|spend\w*|pay\w*|bill\w*|budget\w*|cost\w*|delet\w*|remov\w*|destroy\w*|publish\w*|deploy\w*|release\w*|live|credential\w*|secur\w*|password\w*|token\w*|keys?|grant\w*|permission\w*|access)\b|[$€£]/iu

export function GodQuestion({ note, need, connected, workspace }: {
  note: Message; need: Need; connected: boolean; workspace?: string
}) {
  const source = plain(note.text, { brackets: true, workspace })
  const marker = recommendationLine.exec(note.text)
  const available = !ownerDecision.test(source + " " + need.answers.map(a => a.text || a.label).join(" ")) && !asksForSecret(source)
  const recommendation = available && marker
    ? need.answers.find(answer => answer.label.toLowerCase() === marker[1]?.trim().toLowerCase())?.label
    : undefined
  const content = questionParts(plain(note.text.replace(recommendationLine, ""), { brackets: true, workspace }))
  return <div className="god-question">
    <style>{css}</style>
    <h3>{content.head || need.title}</h3>
    {!connected && <p role="status">Reconnect to answer.</p>}
    {content.rest && <details className="ginbox-context"><summary>Context</summary><p>{content.rest}</p></details>}
    <Reply key={note.id} note={note} need={need} connected={connected} recommendation={recommendation} />
  </div>
}

/** A God question follows the normal reply path, preserving its message reference. */
function Reply({ note, need, connected, recommendation }: { note: Message; need: Need; connected: boolean; recommendation?: string }) {
  const key = "god:" + note.id
  const [text, setText] = useState(() => getQuestionDraft(key))
  const [sent, setSent] = useState(false)
  const sending = useRef(false)
  const [error, setError] = useState("")
  if (asksForSecret(note.text)) return <a className="gk-btn" data-kind="quiet" href={`#w/${note.project}/setup`}>
    <span className="gk-btn-label">Manage credentials in Settings</span>
  </a>
  function send(value: string) {
    if (!connected || sending.current || !value.trim()) return
    if (looksSecret(value)) return setError("Put credentials in Settings.")
    const result = enqueue({ chat: note.project, target: () => ({ project: note.project }),
      text: value.trim(), files: [], re: { message: note.id, who: "God", text: note.text } })
    if (!result.ok) return setError(result.note)
    sending.current = true
    setQuestionDraft(key, "")
    setSent(true)
  }
  return <form className="god-question-reply" onSubmit={e => { e.preventDefault(); send(text) }}>
    {need.answers.length > 0 && <div className="ginbox-choices">
      {need.answers.map(a => <div key={a.label} className="god-question-choice">
        {a.label === recommendation && <small>Recommended answer</small>}
        <Button kind={a.label === recommendation ? "you" : "quiet"} type="button" disabled={!connected || sent}
          onClick={() => send(a.text || a.label)}>{a.label}</Button>
      </div>)}
    </div>}
    <Field label="Your reply" error={error || undefined}>
      <textarea rows={2} maxLength={20000} value={text}
        disabled={sent} onChange={e => { setText(e.target.value); setQuestionDraft(key, e.target.value); setError("") }} />
    </Field>
    <Button type="submit" kind="you" disabled={!connected || sent || !text.trim()}>{sent ? "Sending…" : "Send answer"}</Button>
  </form>
}

