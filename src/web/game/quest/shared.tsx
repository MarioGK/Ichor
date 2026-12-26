/** Small reusable UI primitives for the Game-HUD Quest Page. */
import { memo, useEffect, useState } from "react"
import { snippet } from "../../../reply.ts"
import type { QuestEta, QuestStep } from "../../../status.ts"
import type { LeftOver as LeftOverItem, Quest, Run } from "../../../types.ts"
import { questCiteAttr } from "../../cite.tsx"
import { Markdown } from "../../markdown.tsx"
import { agentHref, type PlaceFn, type PlaceScope } from "../../places.ts"
import { hasLeftOver } from "../../promises.tsx"
import type { QuestAddition } from "../../quest.tsx"
import { Button, Glyph, Plate, useClock } from "../kit.tsx"
import { angelWords, humanDuration } from "./helpers.ts"

const HARD_WORDS = ["", "Trivial", "Light", "Steady", "Hard", "Heavy"]

export function Hardness({ value }: { value: number }) {
  const n = Math.min(5, Math.max(1, Math.round(value)))
  return (
    <span className="gq-hard" aria-label={`Hardness ${n} of 5: ${HARD_WORDS[n]}`}>
      <span className="gq-hard-pips" aria-hidden="true">
        {[1, 2, 3, 4, 5].map(i => <i key={i} data-on={i <= n || undefined} />)}
      </span>
      <span>{HARD_WORDS[n]} ({n}/5)</span>
    </span>
  )
}

export function FoldText({ text, limit, quote, forceOpen, cite, place }: { text: string; limit: number; quote?: boolean; forceOpen?: boolean; cite?: { "data-cite"?: string }; place?: PlaceFn }) {
  const [open, setOpen] = useState(!!forceOpen)
  useEffect(() => {
    if (forceOpen) setOpen(true)
  }, [forceOpen])
  const lines = text.split("\n")
  const long = text.length > limit || lines.length > 6
  const clipped = (() => {
    if (!long || open) return text
    const slice = lines.length > 6 ? lines.slice(0, 5).join("\n") : text.slice(0, limit)
    const cut = slice.length > limit ? slice.slice(0, limit) : slice
    const sp = cut.lastIndexOf(" ")
    const clean = sp > limit * 0.6 ? cut.slice(0, sp) : cut
    return `${clean.trimEnd()}…`
  })()
  return (
    <div className="gq-fold-text">
      <div className="gq-fold-content" {...cite}>
        {quote ? <blockquote className="gq-quote">{clipped}</blockquote> : <Markdown text={clipped} place={place} />}
      </div>
      {long && (
        <Button kind="quiet" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? "Show less" : "Show all"}
        </Button>
      )}
    </div>
  )
}

export function FoldWords({ words, forceOpen, cite }: { words: string[]; forceOpen?: boolean; cite?: { "data-cite"?: string } }) {
  const [all, setAll] = useState(!!forceOpen)
  useEffect(() => {
    if (forceOpen) setAll(true)
  }, [forceOpen])
  const many = words.length > 2
  const shown = all || !many ? words : words.slice(0, 2)
  return (
    <div className="gq-words">
      {shown.map((w, i) => <FoldText key={i} text={w} limit={240} quote forceOpen={forceOpen} cite={cite} />)}
      {many && (
        <Button kind="quiet" size="sm" aria-expanded={all} onClick={() => setAll(v => !v)}>
          {all ? "Show fewer" : `Show all (${words.length})`}
        </Button>
      )}
    </div>
  )
}

export function RunElapsed({ run, now }: { run: Run; now?: number }) {
  const live = useClock(run.ended !== undefined ? run.ended : now)
  return <span className="gk-num">{humanDuration(Math.max(0, (run.ended ?? live) - run.started))}</span>
}

/** Cleanup left-overs rendered cleanly with in-Ichor links only. */
export function CleanLeftOver({
  q,
  guest,
  citeDisabled,
  scope,
  knownThreads,
}: {
  q: Quest
  guest?: boolean
  citeDisabled?: boolean
  scope?: PlaceScope
  knownThreads?: ReadonlySet<string>
}) {
  if (guest || !hasLeftOver(q)) return null
  const items: LeftOverItem[] = q.cleanup!.left
  const qBase = `Quest ${q.n}: ${snippet(q.title, 60)}`
  return (
    <div className="gq-dev-block" data-target="leftover">
      <h3>Left over</h3>
      <p
        className="gq-dim"
        {...questCiteAttr(q, { part: "leftover", where: `${qBase}, leftover work`, disabled: citeDisabled })}
      >
        {items.map((item, i) => {
          const text = item.kind === "server"
            ? `server ${item.server} did not answer`
            : item.kind === "worktree"
              ? `worktree on ${item.server} (${item.why})`
              : `agent run on ${item.server} (${item.why})`
          const canOpen = item.kind === "thread" && !!scope && !!item.thread && (!knownThreads || knownThreads.has(item.thread))
          return (
            <span key={i}>
              {i > 0 ? "; " : ""}
              {text}
              {canOpen && item.kind === "thread" ? (
                <> <a className="agent-open" href={agentHref(scope!, q.id, item.thread)}>Open</a></>
              ) : null}
            </span>
          )
        })}.
      </p>
    </div>
  )
}

/** Step breakdown: Plan -> Build -> Check -> Angel -> Live. */
export const StepBreakdown = memo(function StepBreakdown({
  stepList,
  questEta,
  guest,
}: {
  stepList: QuestStep[]
  questEta?: QuestEta
  guest?: boolean
}) {
  return (
    <Plate as="section" tone="calm" cut="md" className="gq-steps-card" aria-label="Quest steps">
      <div className="gq-sec-head">
        <h2>Steps & minutes</h2>
      </div>
      <ol className="gq-steps" data-way="" data-steps={stepList.length}>
        {stepList.map((s, idx) => {
          const isCur = s.state === "now" || s.state === "stuck"
          const showMs = !guest && s.ms !== undefined && (s.state === "done" || isCur)
          const overRange = !!(isCur && questEta?.longer)
          return (
            <li
              key={s.step}
              className="gq-step"
              data-step={s.step}
              data-state={s.state}
              data-over={overRange || undefined}
              aria-current={isCur ? "step" : undefined}
            >
              <span
                className="gq-step-dot"
                data-way-start={idx === 0 ? "" : undefined}
                data-goal={s.step === "live" ? "" : undefined}
                aria-hidden="true"
              >
                {s.state === "done" ? <Glyph name="check" size={11} /> : s.state === "stuck" ? <Glyph name="repair" size={11} /> : null}
              </span>
              <span className="gq-step-label">{angelWords(s.label)}</span>
              <span className="gq-step-time gk-num">
                {showMs ? humanDuration(s.ms!) : s.state === "done" ? "Done" : "—"}
              </span>
            </li>
          )
        })}
      </ol>
    </Plate>
  )
})

export function QuestAdditionsList({ additions }: { additions: readonly QuestAddition[] }) {
  if (!additions.length) return null
  return (
    <div className="gq-additions" role="status" aria-live="polite" data-target="additions">
      {additions.map(a =>
        a.kind === "sorting" ? (
          <p key={a.id} className="gq-addition-line">
            Addition arrived, sorting now: <span className="gq-addition-words">{a.text}</span>
          </p>
        ) : (
          <p key={a.id} className="gq-addition-line">
            {a.href && a.quest ? (
              <a className="gq-addition-link" href={a.href}>
                Became next quest #{a.quest.n}: {a.quest.title}
              </a>
            ) : (
              <>
                Became the next quest: <span className="gq-addition-words">{a.text}</span>
              </>
            )}
          </p>
        ),
      )}
    </div>
  )
}
