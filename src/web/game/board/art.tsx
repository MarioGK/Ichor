/**
 * Art adapters and Angel wording helpers for the forged Quest Board.
 */
import { memo } from "react"
import type { Leader, Quest } from "../../../types.ts"
import { busy } from "../../ui.tsx"
import { confirmedDelivery } from "../delivery.ts"
import { SigilFrame, type Tone } from "../kit.tsx"
import type { BeingState } from "../sigil/being.ts"
import type { QuestState as ArtQuestState } from "../sigil/quest.ts"

/** Translates user-facing "Judge" wording to "Angel" while keeping data/code names intact. */
export function angelWords(s: string): string {
  if (!/judg/i.test(s)) return s
  return s
    .replace(/\bJudging\b/g, "With the Angel")
    .replace(/\bjudging\b/g, "with the Angel")
    .replace(/\bA Judge\b/g, "An Angel")
    .replace(/\ba Judge\b/g, "an Angel")
    .replace(/\bJudge\b/g, "Angel")
    .replace(/\bjudge\b/g, "Angel")
}

export function artStateForQuest(q: Quest, live?: string): ArtQuestState {
  if (q.state === "delivered") return confirmedDelivery(q, live) ? "live" : "planned"
  if (q.state === "judging" || q.state === "push?") return "judge"
  if (q.state === "working" || q.state === "planning" || q.state === "pushing" || q.state === "going") return "building"
  return "planned"
}

export function beingStateForQuest(q: Quest): BeingState {
  if (q.state === "delivered") return "won"
  if (q.state === "judging" || q.state === "stuck") return "fighting"
  if (busy(q)) return "working"
  return "resting"
}

export const QuestArt = memo(function QuestArt({
  q,
  live,
  size = 36,
}: {
  q: Quest
  live?: string
  size?: number
}) {
  const artState = artStateForQuest(q, live)
  const tone: Tone =
    artState === "live"
      ? "done"
      : q.state === "asking" || q.state === "push?" || q.state === "stuck"
        ? "you"
        : artState === "building" || artState === "judge"
          ? "run"
          : "wait"
  return (
    <SigilFrame
      kind="quest"
      quest={{ id: q.id, n: q.n, title: q.title, sigil: q.plan?.sigil, state: artState, tone }}
      tone={tone}
      size={size}
      className="gb-art-svg"
    />
  )
})

export const BeingArt = memo(function BeingArt({
  hero,
  state,
  size = 24,
  className,
}: {
  hero?: Leader
  state: BeingState
  size?: number
  className?: string
}) {
  const being = hero?.avatar || 1
  const lv = Math.max(1, hero?.level ?? 1)
  const tone: Tone = state === "won" ? "done" : state === "working" || state === "fighting" ? "run" : "calm"
  return (
    <span data-being={hero?.name ?? String(being)} data-being-state={state} className={className} style={{ display: "inline-flex", lineHeight: 0 }}>
      <SigilFrame
        kind="leader"
        being={being}
        wearer={hero?.id}
        beingState={state}
        level={lv}
        tone={tone}
        size={size}
        active={state === "working" || state === "fighting"}
      />
    </span>
  )
})
