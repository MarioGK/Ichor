import { asksForSecret } from "../../ask-risk.ts"
import { plain } from "../../blocks.ts"
import { questionParts } from "../../needs-words.ts"
import type { Message, Project, Quest } from "../../types.ts"
import { MessageBlocks } from "../blocks.tsx"
import { useLiveSlice } from "../live.ts"
import { enqueue, useOutbox, type OutboxItem } from "../outbox.ts"
import { Icon } from "../ui.tsx"
import { QuestionCard } from "./question.tsx"
import css from "./god-question.css" with { type: "text" }

const recommendationLine = /^[ \t]*(?:recommended(?: answer| option)?|recommendation)[ \t]*:[ \t]*(.+?)[ \t]*\r?$/im
const recommendationSuffix = /\s*(?:\(recommended\)|\[recommended\])$/i
const ownerDecision = /\b(?:approv\w*|confirm\w*|rent\w*|buy|purchas\w*|spend\w*|pay\w*|bill\w*|budget\w*|cost\w*|delet\w*|remov\w*|destroy\w*|publish\w*|deploy\w*|release\w*|live|credential\w*|secur\w*|password\w*|token\w*|keys?|grant\w*|permission\w*|access)\b|[$€£]/iu

export function replyToGod(person: string | undefined, message: Message, who: string, text: string) {
  const result = enqueue({
    person, chat: message.project, target: () => ({ project: message.project }),
    text, files: [], re: { message: message.id, who, text: message.text },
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
    if (label && !answers.has(label)) answers.set(label, answer)
  }
  const choices = [...answers.keys()]
  const marker = recommendationLine.exec(note.text)
  const safe = !ownerDecision.test(note.text + " " + choices.join(" ")) && !asksForSecret(note.text)
  const recommended = safe
    ? choices.find(answer => answer.toLowerCase() === marker?.[1]?.trim().toLowerCase())
      ?? choices.find(answer => recommendationSuffix.test(answers.get(answer) ?? ""))
    : undefined
  const text = note.text.replace(recommendationLine, "")
  const { head, rest } = questionParts(plain(text, { brackets: true, workspace: project?.name }))
  return <QuestionCard
    question={{ id: "god:" + note.id, state: "open", kind: "asked", about: "other",
      parts: [{ text: note.text, choices, recommended }] }}
    asker={who + " asks"} since={since} project={note.project} archived={!!project?.archived}
    questHref={`#w/${note.project}/chat/${note.id}`}
    body={<div className="ib-message">
      <style>{css}</style>
      {head && rest ? <>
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
    onAnswer={(_, text) => reply(person, note, who, answers.get(text) ?? text)} />
}

export function GodQuestion({ note, connected }: { note: Message; connected: boolean }) {
  const { person, projects, quests } = useLiveSlice(s => ({ person: s.me?.id, projects: s.project, quests: s.quest }))
  const pending = useOutbox().find(item => item.person === person && item.re?.message === note.id)
  return <GodQuestionView note={note} connected={connected} person={person} projects={projects}
    quests={quests} pending={pending} reply={replyToGod} />
}
