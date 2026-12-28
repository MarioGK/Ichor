import { useState } from "react"
import type { PlanDraft, PlanReply, PlanTurn } from "../../plan-draft.ts"
import type { Project } from "../../types.ts"
import { useQuests } from "../live.ts"
import { Icon, State, go, questPath, safeLink, WorkspaceLogo } from "../ui.tsx"
import { Button, Field } from "./kit.tsx"
import { QuestionContent } from "./question-content.tsx"
import { QuestionOptions, type QuestionOption } from "./question-options.tsx"

export type PlanQuestionChoice = NonNullable<PlanReply["choices"]>[number] & {
  preview?: QuestionOption["preview"]
  pros?: string[]
  cons?: string[]
}

export type AdaptivePlanReply = PlanReply & {
  tradeoff?: string
  multi?: boolean
  choices?: PlanQuestionChoice[]
}

export function toPlanQuestionOptions(choices?: readonly PlanQuestionChoice[]): QuestionOption[] {
  return (choices ?? []).map(choice => ({
    label: choice.label,
    ...(choice.detail !== undefined && { detail: choice.detail }),
    ...(choice.preview !== undefined && { preview: choice.preview }),
    ...(choice.pros !== undefined && { pros: choice.pros }),
    ...(choice.cons !== undefined && { cons: choice.cons }),
  }))
}

export function formatPlanChoices(choices: readonly PlanQuestionChoice[] | undefined, selected: readonly string[]): string {
  const picked = new Set(selected)
  return (choices ?? []).filter(choice => picked.has(choice.label)).map(choice => choice.label).join(", ")
}

export function ProjectPicker({ projects, selected, disabled, toggle }: {
  projects: Project[]
  selected: string[]
  disabled: boolean
  toggle: (id: string) => void
}) {
  const [query, search] = useState("")
  const shown = projects.filter(p => p.name.toLowerCase().includes(query.trim().toLowerCase()))
  const missing = selected.filter(id => !projects.some(p => p.id === id))
  return <div className="brain-picker">
    {projects.length > 6 && <Field label={"Projects · " + selected.length + " selected"}>
      <input type="search" value={query} placeholder="Find a project" onChange={e => search(e.currentTarget.value)} />
    </Field>}
    {missing.map(id => <Button key={id} onClick={() => toggle(id)}>Remove unavailable project</Button>)}
    {shown.length ? <div className="brain-realm" data-many={projects.length > 4 || undefined}>
      {shown.map(project => {
        const on = selected.includes(project.id)
        return <Button key={project.id} data-plan-project={project.id} aria-pressed={on}
          disabled={disabled || !on && selected.length >= 12} onClick={() => toggle(project.id)} feelKind="switch">
          <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={projects.length > 4 ? 28 : 40} surface="plate" />
          <span className="brain-project"><Icon name={on ? "check" : "plus"} size={14} />{project.name}</span>
        </Button>
      })}
    </div> : <small>No matching projects.</small>}
    {selected.length >= 12 && <small>Up to 12 projects can plan together.</small>}
  </div>
}

function Sources({ reply }: { reply: PlanReply }) {
  if (!reply.sources?.length) return null
  return <details>
    <summary className="fold-sum"><Icon name="down" size={14} />Sources ({reply.sources.length})</summary>
    {reply.sources.map((s, i) => <div className="brain-reading" key={i}>
      {safeLink(s.url) ? <a href={s.url} rel="noopener noreferrer" target="_blank">{s.title} <Icon name="out" size={14} /></a> : <b>{s.title}</b>}
      <p>{s.finding}</p>
    </div>)}
  </details>
}

export function PlanQuestion({
  reply,
  selected = [],
  disabled,
  sending = false,
  sendDisabled = disabled,
  writing = false,
  onPick,
  onSendSelected,
  onClearSelected,
}: {
  reply: PlanReply
  selected?: string[]
  disabled: boolean
  sending?: boolean
  sendDisabled?: boolean
  writing?: boolean
  onPick: (label: string) => void
  onSendSelected?: () => void
  onClearSelected?: () => void
}) {
  const rich = reply as AdaptivePlanReply
  const choices = rich.choices ?? []
  const multi = rich.multi === true
  const options = toPlanQuestionOptions(choices)
  const recommended = choices.find(choice => choice.recommended)?.label
  const selectedLabels = selected.filter(label => choices.some(choice => choice.label === label))
  const optionsBlock = options.length > 0 && <>
    <QuestionOptions
      options={options}
      multi={multi}
      selected={selectedLabels}
      recommended={recommended}
      disabled={disabled}
      onPick={onPick}
    />
    {multi && selectedLabels.length > 0 && onSendSelected && <div className="brain-multi-actions">
      {writing && <small>Send or clear your reply before sending selections.</small>}
      <div className="brain-multi-buttons">
        <Button kind="you" full icon={<Icon name="send" />} loading={sending} disabled={sendDisabled} onClick={onSendSelected}>
          Send {selectedLabels.length} selected
        </Button>
        {onClearSelected && <Button kind="quiet" disabled={sending} onClick={onClearSelected}>Clear</Button>}
      </div>
    </div>}
  </>
  const tradeoff = rich.tradeoff?.trim()
  if (reply.phase !== "research") {
    return <>
      <div className="brain-text"><QuestionContent text={reply.text} /></div>
      {reply.question && <div className="brain-question" role="heading" aria-level={3}><QuestionContent text={reply.question} /></div>}
      {tradeoff && <div className="brain-tradeoff"><QuestionContent text={tradeoff} /></div>}
      {optionsBlock}
      <Sources reply={reply} />
    </>
  }
  const fullText = reply.text.trim()
  const longText = fullText.length > 240 || fullText.includes("\n")
  const hasSeparateText = !!fullText && fullText !== tradeoff
  return <>
    {reply.question && <div className="brain-question" role="heading" aria-level={3}><QuestionContent text={reply.question} /></div>}
    {tradeoff && <div className="brain-tradeoff"><QuestionContent text={tradeoff} /></div>}
    {!tradeoff && hasSeparateText && !longText && <div className="brain-text"><QuestionContent text={reply.text} /></div>}
    {optionsBlock}
    {hasSeparateText && (longText
      ? <details className="brain-reasoning">
        <summary className="fold-sum"><Icon name="down" size={14} />Reasoning</summary>
        <div className="brain-reading"><QuestionContent text={reply.text} /></div>
      </details>
      : tradeoff && <div className="brain-text"><QuestionContent text={reply.text} /></div>)}
    <Sources reply={reply} />
  </>
}

export function PlanReview({ draft, reply, projects, close }: { draft: PlanDraft; reply: PlanReply; projects: Project[]; close: () => void }) {
  const quests = useQuests()
  const briefs = reply.briefs ?? []
  const started = !!draft.quests?.length
  const count = briefs.length
  const ready = briefs.filter(b => !b.after.length).length
  const launched = started ? briefs.map((b, i) => quests.find(q => q.id === draft.quests?.[i] && q.project === b.project)) : []
  const delivered = launched.filter(q => q?.state === "delivered").length
  return <>
    {!started && <p>{reply.text}</p>}
    <div className="brain-line">
      <b>{count} {count === 1 ? "quest" : "quests"}</b>
      {started ? <small>{delivered} of {count} delivered</small> :
        <small>{ready} can begin{ready < count && " · " + (count - ready) + " waiting"}</small>}
    </div>
    {briefs.map((brief, index) => {
      const p = projects.find(p => p.id === brief.project)
      const q = launched[index]
      return <details key={index} className="brain-brief">
        <summary className="fold-sum">
          <Icon name="down" size={14} />
          <WorkspaceLogo projectId={brief.project} logoId={p?.logo?.show?.id} size={32} surface="plate" />
          <span>
            <small>{p?.name ?? "Unavailable"}{q && " · Q" + q.n}</small>
            <strong>{brief.title}</strong>
            {q ? <State q={q} /> : <small>{brief.reviewOnly ? "Research only · No release" :
              p?.push === "ask" ? "Approval before release" : p?.push === "alone" ? "Automatic release" : "Workspace release rules apply"}</small>}
            {q?.state === "delivered" && q.report?.short && <small>{q.report.short}</small>}
            {brief.after.length > 0 && (!started || q?.state === "posted") && <small>After {brief.after.map(i => briefs[i]?.title).join(", ")}</small>}
          </span>
        </summary>
        <div className="brain-reading">
          <p>{brief.goal}</p><b>Proof</b><p>{brief.proof}</p>
          {q && <Button onClick={() => { close(); go(questPath(q)) }} full>Open Q{q.n}</Button>}
        </div>
      </details>
    })}
    <details><summary className="fold-sum"><Icon name="down" size={14} />How we’ll prove it</summary><p>{reply.proof}</p></details>
    <Sources reply={reply} />
    {!started && <small>Each workspace receives only its own briefs. Members can see those quests. The conversation stays private.</small>}
  </>
}

export function AnswerHistory({ turns, revise }: { turns: PlanTurn[]; revise?: (text: string) => void }) {
  return <details>
    <summary className="fold-sum"><Icon name="down" size={14} />{revise ? "Revisit choices" : "Conversation"} ({turns.length})</summary>
    {turns.map((turn, i) => <div className="brain-reading" key={i}>
      <b>You</b><p>{turn.text}</p>
      {!!turn.media?.length && <small>{turn.media.length} attached</small>}
      {turn.reply && <><b>God</b><div className="brain-text"><QuestionContent text={turn.reply.text} /></div>{turn.reply.question && <div className="brain-text"><QuestionContent text={turn.reply.question} /></div>}<Sources reply={turn.reply} />
        {revise && turn.reply.choices?.filter(c => c.label !== turns[i + 1]?.text).map(c =>
          <Button key={c.label} full className="brain-row" onClick={() => revise(
            "For “" + turn.reply!.question + "” please compare my current plan with “" + c.label + "”. Keep the other decisions."
          )}><strong>Compare with {c.label}</strong><small>{c.detail}</small></Button>)}
      </>}
    </div>)}
  </details>
}
