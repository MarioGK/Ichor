import { Fragment, memo, useRef, useState } from "react"
import type { PlanDraft, PlanReply, PlanTurn } from "../../plan-draft.ts"
import { planQuestions } from "../../plan-questions.ts"
import type { Project } from "../../types.ts"
import { FileAttachment } from "../filecard.tsx"
import { useLiveStore, useQuests } from "../live.ts"
import { Icon, State, go, questPath, safeLink, short, WorkspaceLogo } from "../ui.tsx"
import { Button, Field, Tag } from "./kit.tsx"
import { PlanAuthor } from "./brainstorm-chat.tsx"
import { QuestionContent } from "./question-content.tsx"
import { useQuestionActionsMode } from "./question-actions.ts"
import type { QuestionOption } from "../../question-options.ts"
import { QuestionOptions } from "./question-options.tsx"

export type PlanQuestionChoice = NonNullable<PlanReply["choices"]>[number]
export type AdaptivePlanReply = PlanReply

export function toPlanQuestionOptions(choices?: readonly PlanQuestionChoice[]): QuestionOption[] {
  return (choices ?? []).map(({ recommended, ...option }) => option)
}

export function formatPlanChoices(choices: readonly PlanQuestionChoice[] | undefined, selected: readonly string[]): string {
  const picked = new Set(selected)
  return (choices ?? []).filter(choice => picked.has(choice.label)).map(choice => choice.label).join(", ")
}

export type PlanChange = {
  kind: "added" | "revised" | "dropped" | "check"
  title: string
  before?: string
  after?: string
}
export type PlanComparison = {
  base: number
  current: number
  changes: PlanChange[]
}

const isReviewReply = (reply?: PlanReply) => reply?.phase === "review" && !!reply.briefs?.length

function reviewOrdinal(turns: PlanTurn[], index: number) {
  let count = 0
  for (let i = 0; i <= index && i < turns.length; i++) {
    if (isReviewReply(turns[i]?.reply)) count++
  }
  return count || index + 1
}

function skippedReviews(turns: PlanTurn[], base: number, current: number) {
  let count = 0
  for (let i = base + 1; i < current && i < turns.length; i++) {
    if (isReviewReply(turns[i]?.reply)) count++
  }
  return count
}

const CHANGE_META: Record<PlanChange["kind"], { label: string; count: string; tone: "done" | "you" | "bad" | "wait" }> = {
  added: { label: "Added", count: "added", tone: "done" },
  revised: { label: "Revised", count: "revised", tone: "you" },
  dropped: { label: "Dropped", count: "dropped", tone: "bad" },
  check: { label: "Check changed", count: "check", tone: "wait" },
}

function PlanChangesView({ turns, comparison }: { turns: PlanTurn[]; comparison?: PlanComparison }) {
  if (!comparison) {
    return <p className="brain-diff-none" data-plan-diff="none">First review · No earlier review to compare.</p>
  }
  const baseNum = reviewOrdinal(turns, comparison.base)
  const skipped = skippedReviews(turns, comparison.base, comparison.current)
  const since = "Review " + baseNum + (skipped > 0 ? " · " + skipped + " skipped" : "")
  if (!comparison.changes.length) {
    return <section className="brain-diff" data-plan-diff="unchanged" aria-label="Changes since last reviewed plan">
      <div className="brain-diff-head">
        <Tag tone="calm" shape="none">Unchanged</Tag>
        <small>No changes since {since}</small>
      </div>
    </section>
  }
  const counts = (["added", "revised", "dropped", "check"] as const)
    .map(kind => ({ kind, total: comparison.changes.filter(c => c.kind === kind).length }))
    .filter(row => row.total > 0)
  return <section className="brain-diff" data-plan-diff="changed" aria-label="Changes since last reviewed plan">
    <div className="brain-diff-head">
      <strong><Icon name="diff" size={14} /> Changes since {since}</strong>
      <div className="brain-diff-counts">
        {counts.map(({ kind, total }) => <span key={kind}>{total} {CHANGE_META[kind].count}</span>)}
      </div>
    </div>
    <ul className="brain-diff-list">
      {comparison.changes.map((change, index) => {
        const meta = CHANGE_META[change.kind]
        const hasBefore = change.before !== undefined
        const hasAfter = change.after !== undefined
        return <li className="brain-diff-item" data-kind={change.kind} key={index}>
          <div className="brain-diff-title">
            <Tag tone={meta.tone} shape="none">{meta.label}</Tag>
            <strong>{change.title}</strong>
          </div>
          {(hasBefore || hasAfter) && <dl className="brain-diff-values" data-pair={hasBefore && hasAfter || undefined}>
            {hasBefore && <div className="brain-diff-before">
              <dt>Before</dt>
              <dd>{change.before}</dd>
            </div>}
            {hasAfter && <div className="brain-diff-after">
              <dt>Now</dt>
              <dd>{change.after}</dd>
            </div>}
          </dl>}
        </li>
      })}
    </ul>
  </section>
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

export function Sources({ reply }: { reply: PlanReply }) {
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
  const actionsRef = useRef<HTMLDivElement>(null)
  const hasActions = multi && options.length > 0 && selectedLabels.length > 0 && !!onSendSelected
  const actionsMode = useQuestionActionsMode(actionsRef, {
    eligible: hasActions,
    writing,
    cardSelector: ".brain-round",
    typingSelector: ".brainstorm",
  })
  const optionsBlock = options.length > 0 && <>
    <QuestionOptions
      options={options}
      multi={multi}
      immediate={!multi}
      selected={selectedLabels}
      recommended={recommended}
      disabled={disabled}
      onPick={onPick}
    />
    {multi && selectedLabels.length > 0 && onSendSelected && <div ref={actionsRef} className="brain-multi-actions" data-question-actions={actionsMode}>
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
  if (!reply.question) {
    return <>
      <div className="brain-text"><QuestionContent text={reply.text} /></div>
      {tradeoff && <div className="brain-tradeoff"><QuestionContent text={tradeoff} /></div>}
      {optionsBlock}
      <Sources reply={reply} />
    </>
  }
  const fullText = reply.text.trim()
  const longText = fullText.length > 240 || fullText.includes("\n")
  const hasSeparateText = !!fullText && fullText !== tradeoff
  return <>
    <div className="brain-question" role="heading" aria-level={3}><QuestionContent text={reply.question} /></div>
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

export function PlanReview({ draft, reply, projects, close, comparison }: {
  draft: PlanDraft
  reply: PlanReply
  projects: Project[]
  close: () => void
  comparison?: PlanComparison
}) {
  const quests = useQuests()
  const briefs = reply.briefs ?? []
  const started = !!draft.quests?.length
  const count = briefs.length
  const ready = briefs.filter(b => !b.after.length).length
  const launched = started ? briefs.map((b, i) => quests.find(q => q.id === draft.quests?.[i] && q.project === b.project)) : []
  const delivered = launched.filter(q => q?.state === "delivered").length
  return <>
    {!started && <PlanChangesView turns={draft.turns} comparison={comparison} />}
    {!started && comparison && <div className="brain-plan-head"><b>Full current plan</b></div>}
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
          <p>{brief.goal}</p>
          {brief.after.length > 0 && <small>Depends on: {brief.after.map(i => briefs[i]?.title ?? "Quest " + (i + 1)).join(", ")}</small>}
          <b>Proof</b><p>{brief.proof}</p>
          {q && <Button onClick={() => { close(); go(questPath(q)) }} full>Open Q{q.n}</Button>}
        </div>
      </details>
    })}
    <details><summary className="fold-sum"><Icon name="down" size={14} />How we’ll prove it</summary><p>{reply.proof}</p></details>
    <Sources reply={reply} />
    {!started && <small>Each workspace receives only its own briefs. Members can see those quests. The conversation stays private.</small>}
  </>
}

function HistoricalReview({ reply, turnIndex, ordinal, projects, label }: {
  reply: PlanReply
  turnIndex: number
  ordinal: number
  projects: Project[]
  label?: string
}) {
  const briefs = reply.briefs ?? []
  const count = briefs.length
  return <details className="brain-history-review" data-plan-history-review={turnIndex}>
    <summary className="fold-sum">
      <Icon name="down" size={14} />
      <span>
        <strong>Review {ordinal}</strong>
        <small>{count} {count === 1 ? "quest" : "quests"}</small>
        {label && <Tag tone="calm" shape="none">{label}</Tag>}
      </span>
    </summary>
    {briefs.map((brief, j) => {
      const p = projects.find(x => x.id === brief.project)
      return <div className="brain-history-brief" key={j}>
        <div className="brain-history-brief-head">
          <WorkspaceLogo projectId={brief.project} logoId={p?.logo?.show?.id} size={24} surface="plate" />
          <div>
            <small>{p?.name ?? "Unavailable"}{brief.reviewOnly ? " · Research only" : ""}</small>
            <strong>{brief.title}</strong>
          </div>
        </div>
        <p>{brief.goal}</p>
        {brief.after.length > 0 && <small>After {brief.after.map(dep => briefs[dep]?.title ?? "Quest " + (dep + 1)).join(", ")}</small>}
        <b>Proof</b>
        <p>{brief.proof}</p>
      </div>
    })}
    {reply.proof && <div className="brain-history-proof">
      <b>How we’ll prove it</b>
      <p>{reply.proof}</p>
    </div>}
  </details>
}

function TurnFile({ id }: { id: string }) {
  const media = useLiveStore(s => s.media.find(file => file.id === id && file.by === s.me?.id))
  return <FileAttachment id={id} media={media} />
}

type GroupedAnswerEntry = { selected: string[]; text: string }

function parseGroupedAnswer(text: string, expectedCount: number): GroupedAnswerEntry[] | undefined {
  const trimmed = text.trim()
  if (expectedCount < 2 || !trimmed.startsWith("[") || !trimmed.endsWith("]")) return
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) } catch { return }
  if (!Array.isArray(parsed) || parsed.length !== expectedCount) return
  const result: GroupedAnswerEntry[] = []
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return
    const rec = item as Record<string, unknown>
    const selected = Array.isArray(rec.selected) && rec.selected.every(s => typeof s === "string")
      ? rec.selected
      : rec.selected === undefined ? [] : undefined
    const itemText = typeof rec.text === "string" ? rec.text : rec.text === undefined ? "" : undefined
    if (selected === undefined || itemText === undefined) return
    result.push({ selected, text: itemText })
  }
  return result
}

export const AnswerHistory = memo(function AnswerHistory({ turns, updated, projects, comparison, started, revise, being, grand }: {
  turns: PlanTurn[]
  updated: number
  projects: Project[]
  being: string
  grand: boolean
  comparison?: PlanComparison
  started?: boolean
  revise?: (text: string) => void
}) {
  const [full, setFull] = useState(false)
  let seenReviews = 0
  // Earlier exchanges are already in reading order. Expand in place for the
  // full explanations, sources and old proposals, without duplicating turns.
  const history = <div className="brain-turns">
    {full && <small>Last saved · {short(updated)}</small>}
    {turns.map((turn, i) => {
      const structured = isReviewReply(turn.reply)
      const ordinal = structured ? ++seenReviews : 0
      const label = structured
        ? comparison && i === comparison.base ? "Compared"
          : comparison && i > comparison.base && i < comparison.current ? "Skipped"
            : i === turns.length - 1 ? (started ? "Original" : "Current")
              : undefined
        : undefined
      const current = i === turns.length - 1
      const prevQuestions = i > 0 ? planQuestions(turns[i - 1]?.reply) : []
      const groupedAnswer = prevQuestions.length > 1 ? parseGroupedAnswer(turn.text, prevQuestions.length) : undefined
      const replyQuestions = planQuestions(turn.reply)
      const isGroupedReply = replyQuestions.length > 1
      const nextGroupedAnswer = isGroupedReply && turns[i + 1]
        ? parseGroupedAnswer(turns[i + 1]!.text, replyQuestions.length)
        : undefined
      return <Fragment key={i}>
        <div className="brain-message" data-from="me">
          <b className="gk-sr">You</b>
          {groupedAnswer ? (
            <dl className="brain-group-answers">
              {prevQuestions.map((q, qi) => {
                const entry = groupedAnswer[qi]
                const hasSelected = !!entry?.selected.length
                const hasText = !!entry?.text.trim()
                return <div key={qi} className="brain-group-answer">
                  <dt><span className="brain-group-num">{qi + 1}.</span> <QuestionContent text={q.question} /></dt>
                  <dd>
                    {hasSelected && <span>{entry!.selected.join(", ")}</span>}
                    {hasSelected && hasText && <span aria-hidden="true"> · </span>}
                    {hasText && <span>{entry!.text.trim()}</span>}
                    {!hasSelected && !hasText && <small>No answer</small>}
                  </dd>
                </div>
              })}
            </dl>
          ) : turn.text && <p>{turn.text}</p>}
          {turn.media?.map(id => <TurnFile key={id} id={id} />)}
        </div>
        {turn.reply && (!current || (full && structured)) && <div className="brain-message" data-from="god">
          <PlanAuthor being={being} grand={grand} />
          {(!current || started) && (full || !replyQuestions.length) &&
            <div className="brain-text"><QuestionContent text={turn.reply.text} /></div>}
          {isGroupedReply ? (
            <ol className="brain-history-questions">
              {replyQuestions.map((q, qi) => <li key={qi} className="brain-history-question">
                <strong><QuestionContent text={q.question} /></strong>
                {full && q.tradeoff && <div className="brain-text"><QuestionContent text={q.tradeoff} /></div>}
              </li>)}
            </ol>
          ) : (
            <>
              {turn.reply.question && <strong><QuestionContent text={turn.reply.question} /></strong>}
              {full && turn.reply.tradeoff && <div className="brain-text"><QuestionContent text={turn.reply.tradeoff} /></div>}
            </>
          )}
          {full && structured && <HistoricalReview reply={turn.reply} turnIndex={i} ordinal={ordinal} projects={projects} label={label} />}
          {full && <Sources reply={turn.reply} />}
          {full && revise && (isGroupedReply
            ? replyQuestions.map((q, qi) => {
                const picked = nextGroupedAnswer?.[qi]?.selected
                return q.choices?.filter(c => picked ? !picked.includes(c.label) : c.label !== turns[i + 1]?.text).map(c =>
                  <Button key={`${qi}:${c.label}`} full className="brain-row" onClick={() => revise(
                    "For “" + q.question + "” please compare my current plan with “" + c.label + "”. Keep the other decisions."
                  )}><strong>{qi + 1}. Compare with {c.label}</strong><small>{c.detail}</small></Button>)
              })
            : turn.reply.choices?.filter(c => c.label !== turns[i + 1]?.text).map(c =>
              <Button key={c.label} full className="brain-row" onClick={() => revise(
                "For “" + turn.reply!.question + "” please compare my current plan with “" + c.label + "”. Keep the other decisions."
              )}><strong>Compare with {c.label}</strong><small>{c.detail}</small></Button>))}
        </div>}
      </Fragment>
    })}
  </div>
  return <>
    <details className="brain-history" open={full} onToggle={e => setFull(e.currentTarget.open)}>
      <summary className="fold-sum"><Icon name="down" size={14} />{revise ? "Revisit choices · Conversation" : "Conversation"} ({turns.length})</summary>
      {full && history}
    </details>
    {!full && history}
  </>
})
