import { suggestedReply } from "../../god-suggestion.ts"
import { unsafeQuestionText } from "../../answer-suggestion.ts"
import { asksForSecret } from "../../ask-risk.ts"
import { looksSecret } from "../../secret.ts"
import { plain } from "../../blocks.ts"
import { openGodQuestion, questionVersion } from "../decisions.ts"
import { questionParts } from "../../needs-words.ts"
import type { Message, Project, Quest } from "../../types.ts"
import { MessageBlocks } from "../blocks.tsx"
import { trackGodPicks } from "../god-picks.ts"
import { useLiveSlice } from "../live.ts"
import { enqueue, queuedReply, useOutbox, type OutboxItem } from "../outbox.ts"
import { Icon } from "../ui.tsx"
import { QuestionContent } from "./question-content.tsx"
import { QuestionCard } from "./question.tsx"
import css from "./god-question.css" with { type: "text" }

const recommendationLine = /^[ \t]*(?:recommended(?: answer| option)?|recommendation)[ \t]*:[ \t]*(.+?)[ \t]*\r?$/im
const recommendationSuffix = /\s*(?:\(recommended\)|\[recommended\])$/i
const ownerDecision = /\b(?:approv\w*|confirm\w*|rent\w*|buy|purchas\w*|spend\w*|pay\w*|bill\w*|budget\w*|cost\w*|delet\w*|remov\w*|destroy\w*|publish\w*|deploy\w*|release\w*|live|credential\w*|secur\w*|password\w*|token\w*|keys?|grant\w*|permission\w*|access)\b|[$€£]/iu

export function replyToGod(person: string | undefined, message: Message, who: string, text: string) {
  const result = enqueue({
    person, chat: message.questChat ? `quest-chat:${person}:${message.project}:${message.questChat}` : message.project,
    target: () => ({ project: message.project, questChat: message.questChat }),
    text, files: [], re: { message: message.id, question: questionVersion(message), who, text: message.text },
  })
  return result.ok ? true : result.note
}

type QuestionViewProps = {
  note: Message
  connected: boolean
  person?: string
  projects: Project[]
  quests: Quest[]
  pending?: OutboxItem
  since?: string
  reply: typeof replyToGod
}

export function GodQuestionView({ note, connected, person, projects, quests, pending, since, reply }: QuestionViewProps) {
  const project = projects.find(p => p.id === note.project)
  const who = project ? "The God of " + project.name : "The God"
  const answers = new Map<string, string>()
  for (const answer of note.answers ?? []) {
    const label = answer.replace(recommendationSuffix, "").trim()
    if (label && !looksSecret(answer) && !answers.has(label)) answers.set(label, answer)
  }
  const choices = [...answers.keys()]
  const marker = recommendationLine.exec(note.text)
  const safe = !ownerDecision.test(note.text + " " + choices.join(" ")) && !asksForSecret(note.text)
  const recommended = safe
    ? choices.find(answer => answer.toLowerCase() === marker?.[1]?.trim().toLowerCase())
      ?? choices.find(answer => recommendationSuffix.test(answers.get(answer) ?? ""))
    : undefined
  const text = note.text.replace(recommendationLine, "")
  const ordinary = safe && !unsafeQuestionText(note.text) && !choices.some(unsafeQuestionText)
  const multi = ordinary && note.multi === true
  // Preserve the original values before QuestionCard joins multiple selections.
  const labels = multi ? [...answers.values()] : choices
  const options = !ordinary ? undefined : multi ? note.options : note.options?.map(option => ({
    ...option, label: option.label.replace(recommendationSuffix, "").trim(),
  }))
  // Splitting raw markup can separate closing tags or expose discarded content.
  const formatted = safe && (!!options || multi || /[<>*_`~[\]]|^\s*(?:[-+#]|\d+\.)\s/m.test(text))
  const { head, rest } = formatted ? { head: "", rest: "" }
    : questionParts(plain(text, { brackets: true, workspace: project?.name }))
  // Track the exact outbox message, even if the queue drops it before the
  // corresponding live document arrives.
  let sentId = pending?.id
  return <QuestionCard
    godState={live => {
      const current = live.message.find(m => m.id === note.id)
      if (!current || current.project !== note.project || current.at !== note.at || current.to !== note.to ||
        current.multi !== note.multi || JSON.stringify(current.options) !== JSON.stringify(note.options) ||
        current.text !== note.text || JSON.stringify(current.answers) !== JSON.stringify(note.answers) ||
        current.questChat !== note.questChat || JSON.stringify(current.suggestion) !== JSON.stringify(note.suggestion) ||
        person !== live.me?.id || live.me?.role === "guest" ||
        !live.project.some(p => p.id === note.project && !p.archived)) return "stale"
      if (sentId && live.message.some(m => m.id === sentId && m.from === "you" && m.by === person &&
        m.project === note.project && m.re?.message === note.id)) return "sent"
      return openGodQuestion(live.me, live.project, live.user, live.message, current) ? "open" : "stale"
    }}
    question={{ id: "god:" + note.id, state: "open", kind: "asked", about: "other",
      parts: [{ text: note.text, choices: labels, options, multi,
        recommended: multi && recommended ? answers.get(recommended) : recommended, suggestion: suggestedReply(note) }] }}
    asker={who + " asks"} since={since} project={note.project} archived={!!project?.archived}
    questHref={note.questChat ? `#w/${note.project}/quest/${note.questChat}/chat` : `#w/${note.project}/chat/${note.id}`}
    body={<div className="ib-message">
      <style>{css}</style>
      {formatted ? <div className="gask-text" role="heading" aria-level={3}>
        <QuestionContent text={text} />
      </div> : head && rest ? <>
        <p className="gask-text" role="heading" aria-level={3}>{head}</p>
        <details className="ib-context">
          <summary><Icon name="down" size={14} />Context</summary>
          <MessageBlocks text={rest} allowBrackets projectId={note.project} projects={projects} quests={quests} />
        </details>
      </> : <div className="gask-text" role="heading" aria-level={3}>
        <MessageBlocks text={text} allowBrackets projectId={note.project} projects={projects} quests={quests} />
      </div>}
    </div>}
    connected={connected} error={pending?.wrong} queued={!!pending && !pending.wrong}
    onAnswer={(_, text, picksDraft) => {
      if (queuedReply(person, note.project, note.id)) return "Your reply is already queued."
      const result = reply(person, note, who, multi ? text : answers.get(text) ?? text)
      if (result === true) sentId = queuedReply(person, note.project, note.id)?.id
      if (result === true && multi && person && picksDraft && sentId) trackGodPicks(picksDraft, person, note, sentId)
      return result
    }} />
}

export function GodQuestion({ note, connected }: { note: Message; connected: boolean }) {
  const { person, projects, quests } = useLiveSlice(s => ({ person: s.me?.id, projects: s.project, quests: s.quest }))
  const pending = useOutbox().find(item => item.person === person && item.target.project === note.project && item.re?.message === note.id)
  return <GodQuestionView note={note} connected={connected} person={person} projects={projects}
    quests={quests} pending={pending} reply={replyToGod} />
}
