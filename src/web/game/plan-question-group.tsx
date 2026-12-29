/** Renders all independent planning questions together with local choices,
 * editable suggestions, dictation, and review/clear controls before a single Reply. */
import { useCallback, useEffect, useId, useMemo, useRef } from "react"
import type { PlanDecision, PlanReply, PlanTurn } from "../../plan-draft.ts"
import { planQuestions } from "../../plan-questions.ts"
import { Dictation } from "../dictation.tsx"
import { useLiveStore } from "../live.ts"
import { injectStyleOnce } from "../style-once.ts"
import { Icon } from "../ui.tsx"
import { useVoice } from "../voice/take.ts"
import { planRecommendation, usePlanSuggestion, useReplyHeight } from "./brainstorm-chat.tsx"
import { Sources, toPlanQuestionOptions } from "./brainstorm-parts.tsx"
import { Button, Field } from "./kit.tsx"
import type { PlanAnswer } from "./plan-answers.ts"
import { QuestionContent } from "./question-content.tsx"
import { QuestionOptions } from "./question-options.tsx"
import css from "./plan-question-group.css" with { type: "text" }

injectStyleOnce("plan-question-group", css)

export type PlanQuestionGroupProps = {
  reply: PlanReply
  answers: PlanAnswer[]
  onChange: (index: number, answer: PlanAnswer) => void
  disabled: boolean
  owner: boolean
  turns: PlanTurn[]
  draftKey: string
  onRecordingChange: (busy: boolean) => void
  project?: string
}

const EMPTY_ANSWER: PlanAnswer = { selected: [], text: "" }

function decisionReply(reply: PlanReply, decision: PlanDecision): PlanReply {
  const {
    questions: _questions,
    question: _question,
    choices: _choices,
    multi: _multi,
    suggestion: _suggestion,
    tradeoff: _tradeoff,
    ...shared
  } = reply
  return { ...shared, ...decision }
}

function RecordingSync({ busy, onBusy }: { busy: boolean; onBusy: (busy: boolean) => void }) {
  useEffect(() => {
    onBusy(busy)
    return () => onBusy(false)
  }, [busy, onBusy])
  return null
}

function PlanQuestionItem({
  index,
  decision,
  reply,
  answer,
  onChange,
  disabled,
  owner,
  turns,
  draftKey,
  onBusy,
  project,
}: {
  index: number
  decision: PlanDecision
  reply: PlanReply
  answer: PlanAnswer
  onChange: (index: number, answer: PlanAnswer) => void
  disabled: boolean
  owner: boolean
  turns: PlanTurn[]
  draftKey: string
  onBusy: (index: number, busy: boolean) => void
  project?: string
}) {
  const number = index + 1
  const legendId = useId()
  const area = useRef<HTMLTextAreaElement>(null)
  const fieldKey = `${draftKey}:q:${index}`
  const reader = useLiveStore(s => s.me?.id ?? "")
  const take = useVoice(fieldKey, reader)
  const takeBusy = !!take && take.state !== "failed" && take.state !== "done"
  const reportBusy = useCallback((busy: boolean) => onBusy(index, busy), [index, onBusy])

  const choices = decision.choices ?? []
  const multi = decision.multi === true
  const options = useMemo(() => toPlanQuestionOptions(choices), [choices])
  const validLabels = useMemo(() => new Set(choices.map(choice => choice.label)), [choices])
  const selectedLabels = useMemo(
    () => answer.selected.filter(label => validLabels.has(label)),
    [answer.selected, validLabels],
  )
  const itemReply = useMemo(() => decisionReply(reply, decision), [reply, decision])
  const safeSuggestion = useMemo(() => planRecommendation(itemReply, turns), [itemReply, turns])
  const recommended = useMemo(() => {
    if (!choices.length || !safeSuggestion) return undefined
    const marked = choices.filter(choice => choice.recommended)
    return marked.length === 1 ? marked[0]!.label : undefined
  }, [choices, safeSuggestion])

  const writeText = useCallback(
    (text: string) => onChange(index, { selected: selectedLabels, text }),
    [index, onChange, selectedLabels],
  )

  const offer = usePlanSuggestion(
    owner ? itemReply : undefined,
    fieldKey,
    reader,
    area,
    answer.text,
    writeText,
    disabled || takeBusy,
    turns,
  )

  useReplyHeight(area, fieldKey, answer.text, true)

  const tradeoff = decision.tradeoff?.trim()
  const hasSelection = selectedLabels.length > 0
  const hasText = answer.text.trim().length > 0
  const hasAnswer = hasSelection || hasText
  const label = `Answer for question ${number}`

  return (
    <fieldset
      className="pqg-item"
      data-plan-question={String(number)}
      data-answered={hasAnswer || undefined}
      aria-labelledby={legendId}
      aria-disabled={disabled || undefined}
    >
      <legend id={legendId} className="pqg-legend">
        <span className="pqg-num" aria-hidden="true">{number}</span>
        <span className="gk-sr">Question {number}: </span>
        <span className="pqg-question"><QuestionContent text={decision.question} /></span>
      </legend>

      {tradeoff && <div className="brain-tradeoff"><QuestionContent text={tradeoff} /></div>}

      {options.length > 0 && (
        <QuestionOptions
          options={options}
          multi={multi}
          immediate={false}
          labelledBy={legendId}
          selected={selectedLabels}
          recommended={recommended}
          disabled={disabled}
          onPick={picked => {
            if (disabled || !validLabels.has(picked)) return
            const nextSelected = multi
              ? (selectedLabels.includes(picked)
                  ? selectedLabels.filter(item => item !== picked)
                  : [...selectedLabels, picked])
              : (selectedLabels.length === 1 && selectedLabels[0] === picked ? [] : [picked])
            onChange(index, { selected: nextSelected, text: answer.text })
          }}
        />
      )}

      {offer.control}

      <div className="pqg-editor">
        <Dictation
          key={fieldKey}
          field={fieldKey}
          target={owner ? {} : { project }}
          value={answer.text}
          onChange={writeText}
          textarea={area}
          around={(button, voiceBusy) => (
            <>
              <RecordingSync busy={takeBusy || voiceBusy} onBusy={reportBusy} />
              <div
                className="pqg-input-row"
                onMouseDown={e => {
                  if ((e.target as Element).closest("button")) e.preventDefault()
                }}
              >
                <Field label={label}>
                  <textarea
                    ref={area}
                    id={offer.id}
                    aria-label={label}
                    rows={1}
                    readOnly={disabled}
                    disabled={disabled}
                    value={answer.text}
                    placeholder={options.length > 0 ? "Optional note or custom answer…" : "Your answer…"}
                    enterKeyHint="enter"
                    onCompositionStart={() => { offer.composing.current = true }}
                    onCompositionEnd={() => { offer.composing.current = false }}
                    onKeyDown={e => {
                      if (e.defaultPrevented || e.nativeEvent.isComposing || offer.composing.current || e.keyCode === 229) return
                      if (!voiceBusy && offer.shortcut(e)) return
                    }}
                    onChange={e => writeText(e.currentTarget.value)}
                  />
                </Field>
                {button}
              </div>
            </>
          )}
        />
      </div>

      {hasAnswer && (
        <div className="pqg-current" data-plan-answer={String(number)}>
          <div className="pqg-current-values">
            {hasSelection && (
              <span>
                <small>Selected:</small>
                {selectedLabels.join(", ")}
              </span>
            )}
            {hasText && (
              <span>
                <small>{hasSelection ? "Note:" : "Answer:"}</small>
                {answer.text.trim()}
              </span>
            )}
          </div>
          <div className="pqg-current-actions">
            {hasSelection && (
              <Button
                size="sm"
                kind="quiet"
                type="button"
                disabled={disabled || takeBusy}
                aria-label={`Clear selection for question ${number}`}
                onClick={() => onChange(index, { selected: [], text: answer.text })}
              >
                Clear choice
              </Button>
            )}
            {hasText && (
              <Button
                size="sm"
                kind="quiet"
                type="button"
                disabled={disabled || takeBusy}
                aria-label={`Clear answer for question ${number}`}
                onClick={() => {
                  onChange(index, { selected: selectedLabels, text: "" })
                  area.current?.focus({ preventScroll: true })
                }}
              >
                Clear text
              </Button>
            )}
          </div>
        </div>
      )}
    </fieldset>
  )
}

export function PlanQuestionGroup({
  reply,
  answers,
  onChange,
  disabled,
  owner,
  turns,
  draftKey,
  onRecordingChange,
  project,
}: PlanQuestionGroupProps) {
  const questions = useMemo(() => planQuestions(reply), [reply])
  const busyMap = useRef<Map<number, boolean>>(new Map())
  const lastBusy = useRef(false)
  const onRecordingChangeRef = useRef(onRecordingChange)
  onRecordingChangeRef.current = onRecordingChange

  const emitBusy = useCallback(() => {
    let any = false
    for (const busy of busyMap.current.values()) {
      if (busy) { any = true; break }
    }
    if (lastBusy.current !== any) {
      lastBusy.current = any
      onRecordingChangeRef.current(any)
    }
  }, [])

  const handleBusy = useCallback((index: number, busy: boolean) => {
    if (busy) busyMap.current.set(index, true)
    else busyMap.current.delete(index)
    emitBusy()
  }, [emitBusy])

  useEffect(() => () => {
    busyMap.current.clear()
    if (lastBusy.current) {
      lastBusy.current = false
      onRecordingChangeRef.current(false)
    }
  }, [])

  const fullText = reply.text.trim()
  const longText = fullText.length > 240 || fullText.includes("\n")
  const answeredCount = questions.reduce((count, _, index) => {
    const entry = answers[index]
    if (!entry) return count
    return entry.selected.length > 0 || entry.text.trim().length > 0 ? count + 1 : count
  }, 0)

  return (
    <div className="pqg" data-plan-question-group={String(questions.length)}>
      {questions.length > 0 && (
        <div className="pqg-meta">
          <small>{questions.length} {questions.length === 1 ? "question" : "questions"} · {answeredCount} answered</small>
        </div>
      )}

      {fullText && !longText && (
        <div className="brain-text"><QuestionContent text={reply.text} /></div>
      )}

      <div className="pqg-list">
        {questions.map((decision, index) => (
          <PlanQuestionItem
            key={`${draftKey}:${index}:${decision.question}`}
            index={index}
            decision={decision}
            reply={reply}
            answer={answers[index] ?? EMPTY_ANSWER}
            onChange={onChange}
            disabled={disabled}
            owner={owner}
            turns={turns}
            draftKey={draftKey}
            onBusy={handleBusy}
            project={project}
          />
        ))}
      </div>

      {fullText && longText && (
        <details className="brain-reasoning">
          <summary className="fold-sum"><Icon name="down" size={14} />Reasoning</summary>
          <div className="brain-reading"><QuestionContent text={reply.text} /></div>
        </details>
      )}

      <Sources reply={reply} />
    </div>
  )
}
