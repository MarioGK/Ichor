/**
 * Game-HUD History page: answers "are we getting faster?", "where does the time go?",
 * "what goes wrong most?", and "what could be better?" with interactive SVG charts + tooltips,
 * followed by the full accessible single-quest table below.
 * Drop-in compatible with src/web/history.tsx (HistoryPage, HistoryView, HistoryTable, TimeBar).
 */
import { passedFirstTry } from "./glance.ts"
import historyCss from "./history.css" with { type: "text" }
import attributionCss from "./quest/attribution.css" with { type: "text" }
import { QuestAttributionList } from "./quest/attribution.tsx"
import { Fragment, memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { loadOlderQuests, useMoreQuests } from "../live.ts"
import {
  causeWords,
  history,
  partialNote,
  PARTS,
  partWords,
  past,
  type History,
  type Part,
  type Past,
  type Reason,
  type Who,
} from "../../history.ts"
import type { Leader, Project, Quest, QuestAttribution, QuestState, Task, Tavern, User } from "../../types.ts"
import { counts, type CountGroup } from "../counts.ts"
import { feel } from "../effects/feel.ts"
import {
  Button,
  CountUp,
  Empty,
  Glyph,
  Tabs,
  Tag,
  Tip,
  type Tone,
} from "./kit.tsx"
import { historyNotes, NoteComposer, NotesList } from "./notes.tsx"

const PAGE_SIZE = 10

const groupLabel: Record<Exclude<CountGroup, "done">, string> = {
  run: "Running",
  wait: "Waiting",
  you: "Needs you",
}

/** User-facing phase name: the owner renamed judging to "With the Angel". */
function partLabel(p: Part): string {
  return p === "judging" ? "With the Angel" : partWords[p]
}

function angelWords(s: string): string {
  return s
    .replace(/\bJudging\b/g, "With the Angel")
    .replace(/\bthe Judge\b/g, "the Angel")
    .replace(/\bJudge\b/g, "Angel")
}

const isFinished = (state: QuestState) => state === "delivered" || state === "stopped"

/** Short readable form of provider/model:effort, e.g. "opus (high)". */
export function formatModelName(model?: string): string {
  if (!model) return ""
  const slash = model.indexOf("/")
  const clean = slash >= 0 ? model.slice(slash + 1) : model
  const colon = clean.lastIndexOf(":")
  return colon > 0 ? `${clean.slice(0, colon)} (${clean.slice(colon + 1)})` : clean
}

export function fmtDuration(m: number): string {
  if (m < 0.05) return "0 min"
  if (m < 1) return `${Math.round(m * 60)} s`
  const roundedMin = Math.round(m)
  if (roundedMin < 60) {
    const r = m >= 10 ? roundedMin : Math.round(m * 10) / 10
    return `${r} min`
  }
  if (roundedMin < 1440) {
    const h = Math.floor(roundedMin / 60)
    const rem = roundedMin % 60
    return rem ? `${h} h ${rem} min` : `${h} h`
  }
  const d = Math.floor(roundedMin / 1440)
  const h = Math.floor((roundedMin % 1440) / 60)
  const rem = roundedMin % 60
  const out = [`${d} ${d === 1 ? "day" : "days"}`]
  if (h) out.push(`${h} h`)
  if (rem && d < 7) out.push(`${rem} min`)
  return out.join(" ")
}

export function fmtExactMin(m: number): string {
  const r = Math.round(m * 10) / 10
  return Number.isInteger(r) ? `${r} min` : `${r.toFixed(1)} min`
}

function fmtWhen(at: number, now: number): string {
  const d = new Date(at)
  const ref = new Date(now)
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  if (d.toDateString() === ref.toDateString()) return time
  const date = d.toLocaleDateString([], {
    day: "numeric",
    month: "short",
    year: d.getFullYear() === ref.getFullYear() ? undefined : "numeric",
  })
  return `${date}, ${time}`
}

function fmtShortDate(at: number, now: number): string {
  const d = new Date(at)
  const ref = new Date(now)
  if (d.toDateString() === ref.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  return d.toLocaleDateString([], {
    day: "numeric",
    month: "short",
    year: d.getFullYear() === ref.getFullYear() ? undefined : "numeric",
  })
}

function whoLabel(who: Who, n?: number): string {
  if (who === "leader") return "Leader"
  if (who === "judge") return "Angel"
  if (who === "check") return n !== undefined ? `Check of task ${n}` : "Helper check"
  return n !== undefined ? `Task ${n}` : "Task"
}

export type PartEntry = { part: Part; minutes: number; raw: number; pct: number }
export type PartBreakdown = { total: number; scale: 1 | 10; entries: PartEntry[] }

/**
 * Allocates displayed minutes across active parts using largest-remainder rounding so the parts
 * in the bar's text always add up to the quest's total minutes, and small real parts stay visible.
 */
export function allocateParts(p: Past): PartBreakdown {
  const nonNoise = PARTS.filter(k => p.parts[k] >= 0.01)
  const active = nonNoise.length ? nonNoise : PARTS.filter(k => p.parts[k] > 0)
  const rawTotal = active.reduce((s, k) => s + p.parts[k], 0)

  if (!active.length || rawTotal < 0.05) {
    return {
      total: 0,
      scale: 1,
      entries: [{ part: active[0] ?? "unknown", minutes: 0, raw: 0, pct: 100 }],
    }
  }

  const allNearInt = rawTotal >= 10 && active.every(k => p.parts[k] >= 0.95 && Math.abs(p.parts[k] - Math.round(p.parts[k])) < 0.05)
  const scale: 1 | 10 = allNearInt ? 1 : 10
  const totalTicks = Math.max(1, Math.round(rawTotal * scale))

  const exact = active.map(part => {
    const val = (p.parts[part] / rawTotal) * totalTicks
    return { part, val, ticks: Math.floor(val), frac: val - Math.floor(val), raw: p.parts[part] }
  })

  let left = totalTicks - exact.reduce((s, x) => s + x.ticks, 0)
  const byFrac = [...exact].sort((a, b) => b.frac - a.frac)
  for (const x of byFrac) {
    if (left <= 0) break
    x.ticks++
    left--
  }

  if (totalTicks >= exact.length) {
    for (const x of exact) {
      if (x.ticks > 0) continue
      const donor = exact.reduce((best, cur) => (cur.ticks > best.ticks ? cur : best), exact[0]!)
      if (donor.ticks > 1) {
        donor.ticks--
        x.ticks = 1
      }
    }
  }

  const entries: PartEntry[] = exact.map(x => ({
    part: x.part,
    minutes: x.ticks / scale,
    raw: x.raw,
    pct: (x.raw / rawTotal) * 100,
  }))

  return { total: totalTicks / scale, scale, entries }
}

/** Plain-text minute breakdown for screen readers and checks: the parts add up to the whole. */
export function barSummaryText(bd: PartBreakdown): string {
  const list = bd.entries.map(e => `${partLabel(e.part)} ${fmtExactMin(e.minutes)}`).join(", ")
  return `Total ${fmtExactMin(bd.total)}: ${list}.`
}

// ==========================================================================
// REAL ANALYTICS HELPERS (speed verdict, time shares, actionable insights)
// ==========================================================================

type SpeedVerdict = {
  tone: Tone
  badge: string
  headline: string
  sub: string
  deltaPct: number | null
}

function computeSpeedVerdict(data: History): SpeedVerdict {
  if (!data.last) {
    return {
      tone: "calm",
      badge: "No baseline yet",
      headline: "No finished quests yet",
      sub: "Finish a quest to start measuring speed and where time goes.",
      deltaPct: null,
    }
  }
  const nowMin = data.last.medianMinutes
  if (!data.before || data.before.medianMinutes <= 0) {
    return {
      tone: "calm",
      badge: `${data.last.count} finished`,
      headline: `Usually ${fmtDuration(nowMin)} per quest`,
      sub: `Across ${data.last.count} finished ${data.last.count === 1 ? "quest" : "quests"}; earlier baseline appears after 10.`,
      deltaPct: null,
    }
  }
  const prevMin = data.before.medianMinutes
  const diff = nowMin - prevMin
  const pct = Math.round((Math.abs(diff) / prevMin) * 100)
  if (Math.abs(diff) < 1 || pct < 5) {
    return {
      tone: "calm",
      badge: "Steady pace",
      headline: `Steady — usually ${fmtDuration(nowMin)}`,
      sub: `Last ${data.last.count} quests vs ${fmtDuration(prevMin)} in the ${data.before.count} before.`,
      deltaPct: 0,
    }
  }
  if (diff < 0) {
    return {
      tone: "calm",
      badge: `${pct}% faster`,
      headline: `Getting faster — usually ${fmtDuration(nowMin)} now, ${fmtDuration(prevMin)} before`,
      sub: `Last ${data.last.count} quests are ${fmtDuration(Math.abs(diff))} quicker than the ${data.before.count} before.`,
      deltaPct: -pct,
    }
  }
  return {
    tone: "bad",
    badge: `${pct}% slower`,
    headline: `Slower lately — usually ${fmtDuration(nowMin)} now, ${fmtDuration(prevMin)} before`,
    sub: `Last ${data.last.count} quests took ${fmtDuration(diff)} longer than the ${data.before.count} before.`,
    deltaPct: pct,
  }
}

type PhaseSlice = {
  part: Part
  totalMinutes: number
  medianMinutes: number
  beforeMedian: number | null
  pct: number
}

function computeTimeSplit(data: History): { sampleCount: number; totalMinutes: number; slices: PhaseSlice[] } {
  const sample = data.quests.slice(0, 10)
  if (!sample.length) return { sampleCount: 0, totalMinutes: 0, slices: [] }
  const sums = new Map<Part, number>()
  let grandTotal = 0
  for (const q of sample) {
    for (const p of PARTS) {
      const v = Math.max(0, q.parts[p])
      if (v > 0) {
        sums.set(p, (sums.get(p) ?? 0) + v)
        grandTotal += v
      }
    }
  }
  if (grandTotal <= 0) return { sampleCount: sample.length, totalMinutes: 0, slices: [] }
  const slices: PhaseSlice[] = PARTS
    .map(p => ({
      part: p,
      totalMinutes: sums.get(p) ?? 0,
      medianMinutes: data.last?.parts[p] ?? 0,
      beforeMedian: data.before ? data.before.parts[p] : null,
      pct: ((sums.get(p) ?? 0) / grandTotal) * 100,
    }))
    .filter(s => s.totalMinutes > 0)
    .sort((a, b) => b.totalMinutes - a.totalMinutes)

  return { sampleCount: sample.length, totalMinutes: grandTotal, slices }
}

type ImprovementIdea = {
  key: string
  tone: Tone
  title: string
  detail: string
}

function computeImprovements(data: History, split: { sampleCount: number; totalMinutes: number; slices: PhaseSlice[] }): ImprovementIdea[] {
  const ideas: ImprovementIdea[] = []
  if (!data.quests.length) return ideas

  // 1. Biggest non-building time sink in the last 10 quests
  const waitParts: Part[] = ["owner", "room", "quest", "repairing", "other"]
  const topSink = split.slices
    .filter(s => waitParts.includes(s.part) && s.pct >= 8)
    .sort((a, b) => b.pct - a.pct)[0]

  if (topSink) {
    const pct = Math.round(topSink.pct)
    const med = fmtDuration(topSink.medianMinutes || topSink.totalMinutes / Math.max(1, split.sampleCount))
    if (topSink.part === "owner") {
      ideas.push({
        key: "sink-owner",
        tone: "you",
        title: `Cut wait for you (${pct}% of recent time)`,
        detail: `Waiting for your Go or push took ${med} per quest in the last ${split.sampleCount}. Auto-push or quicker approvals gives the biggest gain.`,
      })
    } else if (topSink.part === "room") {
      ideas.push({
        key: "sink-room",
        tone: "bad",
        title: `Servers are full (${pct}% spent waiting)`,
        detail: `Quests waited ${med} for a free server in the last ${split.sampleCount}. Adding or waking another machine cuts queue time directly.`,
      })
    } else if (topSink.part === "repairing") {
      ideas.push({
        key: "sink-repair",
        tone: "bad",
        title: `Repair loops take ${pct}% of quest time`,
        detail: `Repairing took ${med} per quest in the last ${split.sampleCount}. Stronger Leader skills or earlier checks can catch issues on round 1.`,
      })
    } else if (topSink.part === "quest") {
      ideas.push({
        key: "sink-quest",
        tone: "wait",
        title: `Overlapping quests wait on each other (${pct}%)`,
        detail: `Quests spent ${med} queued behind earlier quests touching the same files. Smaller, separate quests run side by side.`,
      })
    } else {
      ideas.push({
        key: "sink-other",
        tone: "wait",
        title: `${partWords[topSink.part]} takes ${pct}% of recent time`,
        detail: `Mostly model limits or git waits (${med} per quest). Adding fallback models keeps work moving.`,
      })
    }
  }

  // 2. Top recurring retry/loss cause
  const topReason = data.reasons[0]
  if (topReason && topReason.count >= 1) {
    const causeHint: Record<Reason["cause"], string> = {
      merge: "Rebasing or splitting shared-file quests reduces merge conflicts.",
      fault: "Adding a Leader skill from the repeated fault helps prevent a second round.",
      limit: "Adding a second allowed model avoids pausing when a model reaches its limit.",
      server: "Check machine health on the Servers page if one host drops often.",
      answer: "Switching the tier to a steadier model reduces unreadable replies.",
    }
    ideas.push({
      key: `cause-${topReason.cause}`,
      tone: "bad",
      title: `Top setback: ${causeWords[topReason.cause]} (${topReason.count} ${topReason.count === 1 ? "time" : "times"})`,
      detail: `${causeHint[topReason.cause]} Seen in ${topReason.quests.length} ${topReason.quests.length === 1 ? "quest" : "quests"}.`,
    })
  }

  // 3. Multi-round Angel overhead
  if (data.last && data.last.count > 0) {
    const avgRounds = data.last.rounds / data.last.count
    if (avgRounds >= 1.5) {
      ideas.push({
        key: "rounds",
        tone: "calm",
        title: `The Angel averages ${avgRounds.toFixed(1)} rounds per quest`,
        detail: `Tightening task checks before the Angel cuts repeat rounds.`,
      })
    }
  }

  if (!ideas.length) {
    const buildSlice = split.slices.find(s => s.part === "building")
    ideas.push({
      key: "clean",
      tone: "done",
      title: "Flow is healthy",
      detail: buildSlice
        ? `Building accounts for ${Math.round(buildSlice.pct)}% of recent quest time with no major wait bottlenecks.`
        : "No major delays or repeat setbacks detected in recent quests.",
    })
  }

  return ideas.slice(0, 3)
}

// ==========================================================================
// SVG PATTERNS & SWATCHES (accessible across dark, light, greyscale, high-contrast)
// ==========================================================================

function PatternDefs({ prefix }: { prefix: string }) {
  return (
    <svg className="hist-defs" aria-hidden="true" focusable="false">
      <defs>
        <pattern id={`${prefix}-planning`} width="8" height="8" patternUnits="userSpaceOnUse">
          <path d="M-2,10 L10,-2 M-2,2 L2,-2 M6,10 L10,6" stroke="var(--hist-planning)" strokeWidth="2.2" />
        </pattern>
        <pattern id={`${prefix}-preparing`} width="8" height="8" patternUnits="userSpaceOnUse">
          <path d="M4,1 L7,4 L4,7 L1,4 Z" fill="none" stroke="var(--hist-preparing)" strokeWidth="1.4" />
        </pattern>
        <pattern id={`${prefix}-building`} width="6" height="6" patternUnits="userSpaceOnUse">
          <rect width="6" height="6" fill="var(--hist-building)" />
        </pattern>
        <pattern id={`${prefix}-repairing`} width="8" height="8" patternUnits="userSpaceOnUse">
          <path d="M-2,-2 L10,10 M-2,6 L2,10 M6,-2 L10,2" stroke="var(--hist-repairing)" strokeWidth="3.2" />
        </pattern>
        <pattern id={`${prefix}-judging`} width="6" height="6" patternUnits="userSpaceOnUse">
          <path d="M0,3 H6 M3,0 V6" stroke="var(--hist-judging)" strokeWidth="1.4" />
        </pattern>
        <pattern id={`${prefix}-room`} width="6" height="6" patternUnits="userSpaceOnUse">
          <path d="M3,0 V6" stroke="var(--hist-room)" strokeWidth="2.4" />
        </pattern>
        <pattern id={`${prefix}-quest`} width="6" height="6" patternUnits="userSpaceOnUse">
          <path d="M0,3 H6" stroke="var(--hist-quest)" strokeWidth="2.4" />
        </pattern>
        <pattern id={`${prefix}-owner`} width="8" height="8" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1.7" fill="var(--hist-owner)" />
          <circle cx="6" cy="6" r="1.7" fill="var(--hist-owner)" />
        </pattern>
        <pattern id={`${prefix}-live`} width="8" height="10" patternUnits="userSpaceOnUse">
          <path d="M1.5,1 L5.5,5 L1.5,9" fill="none" stroke="var(--hist-live)" strokeWidth="1.9" strokeLinecap="square" />
        </pattern>
        <pattern id={`${prefix}-other`} width="8" height="8" patternUnits="userSpaceOnUse">
          <path d="M4,2 V6 M2,4 H6" stroke="var(--hist-other)" strokeWidth="1.4" />
        </pattern>
      </defs>
    </svg>
  )
}

function Swatch({ part, prefix }: { part: Part; prefix: string }) {
  return (
    <span className="hist-swatch" data-part={part} aria-hidden="true">
      {part !== "unknown" && (
        <svg width="100%" height="100%">
          <rect width="100%" height="100%" fill={`url(#${prefix}-${part})`} />
        </svg>
      )}
    </span>
  )
}

// ==========================================================================
// CHART 1: ARE WE GETTING FASTER? (Interactive SVG duration trend + medians)
// ==========================================================================

function SpeedTrendChart({
  data,
  selectedId,
  onPickQuest,
}: {
  data: History
  selectedId?: string
  onPickQuest: (q: Past) => void
}) {
  // Oldest -> newest across the last 20 finished quests so the eye reads time left-to-right.
  const series = useMemo(() => [...data.quests.slice(0, 20)].reverse(), [data.quests])
  const lastCount = Math.min(10, series.length)
  const splitIndex = Math.max(0, series.length - lastCount)

  const chartCeiling = useMemo(() => {
    if (!series.length) return 60
    const mins = series.map(q => q.minutes).sort((a, b) => a - b)
    const maxVal = mins[mins.length - 1] ?? 60
    const p85 = mins[Math.min(mins.length - 1, Math.floor(mins.length * 0.85))] ?? maxVal
    const med = data.last?.medianMinutes ?? p85
    const beforeMed = data.before?.medianMinutes ?? med
    const smartCap = Math.max(med * 2.1, beforeMed * 1.45, p85 * 1.2, 15)
    return maxVal <= smartCap * 1.25 ? Math.max(10, Math.ceil(maxVal * 1.1)) : Math.ceil(smartCap)
  }, [series, data.last, data.before])

  const W = 560
  const H = 186
  const padL = 42
  const padR = 14
  const padT = 18
  const padB = 26
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const yOf = (m: number) => padT + plotH - (Math.min(m, chartCeiling) / chartCeiling) * plotH
  const ticks = [0, Math.round(chartCeiling / 2), Math.round(chartCeiling)]
  const barStep = series.length ? plotW / series.length : plotW
  const barW = Math.max(10, Math.min(28, barStep * 0.68))

  const beforeY = data.before ? yOf(data.before.medianMinutes) : null
  const lastY = data.last ? yOf(data.last.medianMinutes) : null
  const splitX = splitIndex > 0 ? padL + splitIndex * barStep : null

  return (
    <div className="ghist-trend">
      <div className="ghist-svg-wrap">
        <svg
          className="ghist-svg"
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`Quest duration trend for the last ${series.length} finished quests. ${data.last ? `Recent median ${fmtDuration(data.last.medianMinutes)}.` : ""}`}
        >
          {/* Horizontal grid lines + minute ticks */}
          {ticks.map(t => {
            const y = yOf(t)
            return (
              <g key={t}>
                <line x1={padL} x2={W - padR} y1={y} y2={y} className="ghist-grid" />
                <text x={padL - 6} y={y + 3.5} textAnchor="end" className="ghist-axis-txt">
                  {t >= 60 ? `${(t / 60).toFixed(t % 60 === 0 ? 0 : 1)}h` : `${t}m`}
                </text>
              </g>
            )
          })}

          {/* Earlier vs Last 10 divider */}
          {splitX !== null && (
            <g>
              <line x1={splitX} x2={splitX} y1={padT - 4} y2={padT + plotH} className="ghist-split" />
              <text x={padL + (splitX - padL) / 2} y={11} textAnchor="middle" className="ghist-group-lbl">
                Earlier ({splitIndex})
              </text>
              <text x={splitX + (W - padR - splitX) / 2} y={11} textAnchor="middle" className="ghist-group-lbl ghist-group-now">
                Last {lastCount}
              </text>
            </g>
          )}

          {/* Bars for each quest */}
          {series.map((q, idx) => {
            const isRecent = idx >= splitIndex
            const isSel = q.id === selectedId
            const clipped = q.minutes > chartCeiling
            const cx = padL + idx * barStep + barStep / 2
            const x = cx - barW / 2
            const y = yOf(q.minutes)
            const h = Math.max(4, padT + plotH - y)
            const barClass = q.state === "stopped"
              ? "ghist-bar-stopped"
              : isRecent
                ? "ghist-bar-recent"
                : "ghist-bar-before"

            return (
              <g key={q.id}>
                <rect
                  x={x}
                  y={y}
                  width={barW}
                  height={h}
                  rx={1.5}
                  className={`ghist-bar ${barClass}${isSel ? " is-sel" : ""}`}
                />
                {clipped && (
                  <path
                    d={`M${x + 1},${y + 6} l${barW / 2 - 1},-4 l${barW / 2 - 1},4`}
                    className="ghist-clip-mark"
                  />
                )}
                {q.again.length > 0 && (
                  <circle cx={cx} cy={Math.max(padT + 3, y - 4)} r={2.3} className="ghist-retry-dot" />
                )}
                {(series.length <= 10 || idx === 0 || idx === series.length - 1 || (idx % 4 === 0 && idx < series.length - 2)) && (
                  <text x={cx} y={H - 7} textAnchor="middle" className="ghist-axis-txt">
                    #{q.n}
                  </text>
                )}
              </g>
            )
          })}

          {/* Earlier median line */}
          {beforeY !== null && splitX !== null && (() => {
            const lbl = fmtDuration(data.before!.medianMinutes)
            const w = Math.max(30, Math.round(lbl.length * 6.2 + 12))
            return (
              <g>
                <line x1={padL} x2={splitX - 3} y1={beforeY} y2={beforeY} className="ghist-med-before" />
                <rect
                  x={padL + 3}
                  y={Math.max(padT + 1, beforeY - 15)}
                  width={w}
                  height={14}
                  rx={2}
                  className="ghist-med-pill"
                />
                <text x={padL + 3 + w / 2} y={Math.max(padT + 11, beforeY - 5)} textAnchor="middle" className="ghist-med-txt-before">
                  {lbl}
                </text>
              </g>
            )
          })()}

          {/* Last-10 usual time line */}
          {lastY !== null && (() => {
            const lbl = `usually ${fmtDuration(data.last!.medianMinutes)}`
            const w = Math.max(64, Math.round(lbl.length * 6.0 + 12))
            return (
              <g>
                <line x1={splitX !== null ? splitX + 3 : padL} x2={W - padR} y1={lastY} y2={lastY} className="ghist-med-now" />
                <rect
                  x={W - padR - w - 2}
                  y={Math.max(padT + 1, lastY - 15)}
                  width={w}
                  height={14}
                  rx={2}
                  className="ghist-med-pill ghist-med-pill-now"
                />
                <text x={W - padR - 2 - w / 2} y={Math.max(padT + 11, lastY - 5)} textAnchor="middle" className="ghist-med-txt-now">
                  {lbl}
                </text>
              </g>
            )
          })()}
        </svg>

        {/* Accessible, touch-friendly transparent hit targets over each bar for kit Tip tooltips & click-to-inspect */}
        <div
          className="ghist-hit-row"
          style={{
            left: `${(padL / W) * 100}%`,
            right: `${(padR / W) * 100}%`,
          }}
        >
          {series.map(q => {
            const bd = allocateParts(q)
            const topTwo = [...bd.entries]
              .sort((a, b) => b.raw - a.raw)
              .slice(0, 2)
              .map(e => `${partLabel(e.part)} ${fmtDuration(e.minutes)}`)
              .join(", ")
            const retryInfo = q.again.length
              ? ` · ${q.again.length} ${q.again.length === 1 ? "second try" : "second tries"}`
              : " · passed cleanly"
            const smallInfo = q.small
              ? (q.wishToLive !== undefined ? ` · small, wish to live ${fmtDuration(q.wishToLive)}` : " · small")
              : ""
            const tipText = `${fmtDuration(q.minutes)}${smallInfo}${retryInfo}. ${topTwo}. Tap to open row below.`

            return (
              <Tip key={q.id} text={tipText} title={`#${q.n} · ${q.title}`} tone="calm">
                <button
                  type="button"
                  className="ghist-hit-btn"
                  aria-label={`Quest ${q.n}: ${q.title}, ${fmtDuration(q.minutes)}`}
                  aria-pressed={q.id === selectedId}
                  onClick={() => {
                    feel("open")
                    onPickQuest(q)
                  }}
                />
              </Tip>
            )
          })}
        </div>
      </div>

      <div className="ghist-chart-axis-ends">
        <span>Oldest</span>
        <span>Newest</span>
      </div>
      <div className="ghist-chart-foot">
        <span className="ghist-legend-inline">
          <span><i className="ghist-dot-recent" aria-hidden="true" />Last {lastCount}</span>
          {splitIndex > 0 && (
            <span><i className="ghist-dot-before" aria-hidden="true" />Earlier</span>
          )}
          <span><i className="ghist-dot-retry" aria-hidden="true" />Had a second try</span>
        </span>
      </div>
    </div>
  )
}

// ==========================================================================
// CHART 2: WHERE DOES THE TIME GO? (Proportional SVG bar + ranked phase list)
// ==========================================================================

function TimeSplitChart({
  split,
  prefix,
}: {
  split: { sampleCount: number; totalMinutes: number; slices: PhaseSlice[] }
  prefix: string
}) {
  if (!split.slices.length) {
    return <p className="ghist-dim">No recorded quest time yet.</p>
  }

  return (
    <div className="ghist-split-wrap">
      {/* Stacked proportional SVG bar */}
      <div className="ghist-stack-bar" role="img" aria-label={`Time distribution across last ${split.sampleCount} finished quests`}>
        {split.slices.map(s => (
          <span key={s.part} className="ghist-stack-slot" style={{ flex: `${s.pct} 1 0%` }}>
            <span className="ghist-stack-seg" data-part={s.part} title={`${partLabel(s.part)}: ${Math.round(s.pct)}%`}>
              {s.part !== "unknown" && (
                <svg width="100%" height="100%" aria-hidden="true">
                  <rect width="100%" height="100%" fill={`url(#${prefix}-${s.part})`} />
                </svg>
              )}
            </span>
          </span>
        ))}
      </div>

      {/* Ranked phase rows */}
      <ul className="ghist-phase-list">
        {split.slices.map(s => {
          const tip = s.beforeMedian !== null
            ? `Median per quest was ${fmtDuration(s.medianMinutes)} in this group and ${fmtDuration(s.beforeMedian)} in the earlier group.`
            : `${fmtDuration(s.totalMinutes)} total across ${split.sampleCount} finished quests.`
          return (
            <li key={s.part} className="ghist-phase-row">
              <Tip text={tip} title={partLabel(s.part)}>
                <div className="ghist-phase-main">
                  <span className="ghist-phase-name">
                    <Swatch part={s.part} prefix={prefix} />
                    <span>{partLabel(s.part)}</span>
                  </span>
                  <div className="ghist-phase-track" aria-hidden="true">
                    <span
                      className="ghist-phase-fill"
                      data-part={s.part}
                      style={{ transform: `scaleX(${s.pct / 100})` }}
                    />
                  </div>
                  <span className="ghist-phase-val gk-num">
                    <strong>{Math.round(s.pct)}%</strong>
                    <small>{fmtExactMin(s.totalMinutes)}</small>
                  </span>
                </div>
              </Tip>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

// ==========================================================================
// TIME BAR & TABLE (100% compatible with existing HistoryTable & SSR tests)
// ==========================================================================

export function TimeBar({ past: p, prefix }: { past: Past; prefix: string }) {
  const bd = useMemo(() => allocateParts(p), [p])
  const srText = useMemo(() => barSummaryText(bd), [bd])

  const topParts = useMemo(() => {
    const sorted = [...bd.entries].sort((a, b) => b.raw - a.raw || PARTS.indexOf(a.part) - PARTS.indexOf(b.part))
    const picked = sorted.slice(0, 2)
    const unk = bd.entries.find(e => e.part === "unknown")
    if (unk && !picked.some(e => e.part === "unknown")) picked.push(unk)
    return picked
  }, [bd])

  return (
    <div className="hist-bar-wrap">
      <div className="hist-bar" aria-hidden="true">
        {bd.entries.map(e => (
          <span
            key={e.part}
            className="hist-seg"
            data-part={e.part}
            style={{ flex: `${e.pct} 1 0%` }}
          >
            {e.part !== "unknown" ? (
              <svg width="100%" height="100%">
                <rect width="100%" height="100%" fill={`url(#${prefix}-${e.part})`} />
              </svg>
            ) : (
              e.pct >= 22 && <span className="hist-unknown-text">not known</span>
            )}
          </span>
        ))}
      </div>
      <p className="hist-bar-top">
        {topParts.map(e => (
          <span key={e.part}>
            <Swatch part={e.part} prefix={prefix} />
            {partLabel(e.part)} {fmtExactMin(e.minutes)}
          </span>
        ))}
      </p>
      <span className="sr-only hist-bar-sr">{srText}</span>
    </div>
  )
}

function summarizeRuns(p: Past, running: boolean): { models: string; servers: string } {
  const models: string[] = []
  const servers: string[] = []
  for (const r of p.runs) {
    const m = formatModelName(r.model)
    if (m && !models.includes(m)) models.push(m)
    if (r.server && !servers.includes(r.server)) servers.push(r.server)
  }
  const fmtList = (list: string[]) => (list.length <= 2 ? list.join(", ") : `${list.slice(0, 2).join(", ")} +${list.length - 2}`)
  if (!models.length && !servers.length) {
    return { models: running ? "None yet" : "Not recorded", servers: "" }
  }
  return {
    models: models.length ? fmtList(models) : "Model not recorded",
    servers: servers.length ? fmtList(servers) : "",
  }
}

function hasAttribution(
  rows: readonly QuestAttribution[] | undefined,
  users: readonly Pick<User, "id" | "name">[],
): boolean {
  if (!rows?.length || !users.length) return false
  const visibleIds = new Set<string>()
  for (const u of users) {
    if (u.name.trim()) visibleIds.add(u.id)
  }
  if (!visibleIds.size) return false
  return rows.some(row =>
    (row.role === "requester" || row.role === "creator" || row.role === "contributor")
    && visibleIds.has(row.by)
    && Number.isFinite(row.at)
    && !Number.isNaN(new Date(row.at).getTime()),
  )
}

export type HistoryTableProps = {
  projectId: string
  rows: Past[]
  questGroup?: ReadonlyMap<string, CountGroup>
  questHref?: (q: { id: string; project: string; n: number }) => string
  quests?: readonly Quest[]
  users?: readonly Pick<User, "id" | "name">[]
  now?: number
  prefix?: string
  initialShown?: number
  initialExpanded?: string[]
  selectedId?: string
  controlledExpanded?: Record<string, boolean>
  onToggleRow?: (id: string) => void
}

/** Real table of quests (not finished first, then finished newest first), ten at a time with expandable details. */
export function HistoryTable({
  projectId,
  rows,
  questGroup,
  questHref,
  quests,
  users,
  now = Date.now(),
  prefix,
  initialShown = PAGE_SIZE,
  initialExpanded = [],
  selectedId,
  controlledExpanded,
  onToggleRow,
}: HistoryTableProps) {
  const autoId = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  const patPrefix = prefix ?? `hp-${autoId}`
  const [shown, setShown] = useState(initialShown)
  const [localExpanded, setLocalExpanded] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {}
    for (const id of initialExpanded) init[id] = true
    return init
  })

  const expanded = controlledExpanded ?? localExpanded

  // Ensure selected row from chart click is visible in the paginated slice.
  const effectiveShown = useMemo(() => {
    if (!selectedId) return shown
    const idx = rows.findIndex(r => r.id === selectedId)
    return idx >= shown ? idx + 1 : shown
  }, [rows, selectedId, shown])

  const hrefOf = (r: Past) => (questHref ? questHref({ id: r.id, project: projectId, n: r.n }) : `#w/${projectId}/quest/${r.id}`)
  const visible = rows.slice(0, effectiveShown)
  const remaining = Math.max(0, rows.length - visible.length)

  const toggle = (id: string) => {
    const nextOpen = !expanded[id]
    feel(nextOpen ? "open" : "close")
    if (onToggleRow) onToggleRow(id)
    else setLocalExpanded(prev => ({ ...prev, [id]: nextOpen }))
  }

  const questById = useMemo(() => {
    const m = new Map<string, Quest>()
    for (const q of quests ?? []) {
      if (q.project === projectId) m.set(q.id, q)
    }
    return m
  }, [quests, projectId])
  const visibleUsers = users ?? []

  const fallbackGroup = useMemo(() => {
    if (questGroup) return questGroup
    const synthetic: Quest[] = rows.map(r => ({
      id: r.id,
      n: r.n,
      project: projectId,
      title: r.title,
      goal: "",
      state: r.state,
      round: r.rounds,
      at: r.at,
      ...(r.ended !== undefined ? { ended: r.ended } : {}),
    }))
    return counts({ projects: [], quests: synthetic, tasks: [], now }).questGroup
  }, [questGroup, rows, projectId, now])

  const captionText = rows.length === 1
    ? "1 quest, newest first. Select a row to open its full time breakdown, second tries and runs."
    : `${rows.length} quests, newest first. Not finished quests come first. Select any row to open its full breakdown.`

  return (
    <>
      {!prefix && <PatternDefs prefix={patPrefix} />}
      <div className="hist-table-wrap">
        <table className="hist-table" role="table">
          <caption>{captionText}</caption>
          <thead role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader" className="hist-col-quest">Quest</th>
              <th scope="col" role="columnheader" className="hist-col-long">How long</th>
              <th scope="col" role="columnheader" className="hist-col-bar">Where the time went</th>
              <th scope="col" role="columnheader" className="hist-col-again">Second tries and rounds</th>
              <th scope="col" role="columnheader" className="hist-col-runs">Models and servers</th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {visible.map(row => {
              const open = !!expanded[row.id]
              const quest = questById.get(row.id)
              const showAttribution = open && hasAttribution(quest?.attribution, visibleUsers)
              const unfinished = !isFinished(row.state)
              const group: CountGroup = fallbackGroup.get(row.id) ?? (unfinished ? "wait" : "done")
              const detailId = `hist-detail-${row.id}`
              const bd = allocateParts(row)
              const { models, servers } = summarizeRuns(row, unfinished)
              const againText = row.again.length === 0 ? "No second tries" : row.again.length === 1 ? "1 second try" : `${row.again.length} second tries`
              const roundsText = row.rounds === 0 ? "No Angel round" : row.rounds === 1 ? "1 Angel round" : `${row.rounds} Angel rounds`
              const mergesText = row.merges > 0 ? (row.merges === 1 ? "1 merge" : `${row.merges} merges`) : ""

              return (
                <Fragment key={row.id}>
                  <tr
                    id={`hist-row-${row.id}`}
                    className="hist-row"
                    role="row"
                    data-open={open || undefined}
                    data-selected={row.id === selectedId || undefined}
                    data-running={group === "run" || undefined}
                    data-group={group}
                    data-state={row.state}
                    onClick={e => {
                      if ((e.target as Element | null)?.closest?.("a, button")) return
                      toggle(row.id)
                    }}
                  >
                    <th scope="row" role="rowheader">
                      <div className="hist-quest-cell">
                        <button
                          type="button"
                          className="icon-button hist-toggle"
                          aria-expanded={open}
                          aria-controls={detailId}
                          aria-label={`${open ? "Hide" : "Show"} details for quest ${row.n}`}
                          onClick={() => toggle(row.id)}
                        >
                          <Glyph name="down" size={15} />
                        </button>
                        <div className="hist-quest-info">
                          <a className="hist-quest-link" href={hrefOf(row)}>Quest {row.n}: {row.title}</a>
                          <div className="hist-quest-meta">
                            {unfinished && group !== "done" && (
                              <span className="hist-badge" data-kind={group}>{groupLabel[group]}</span>
                            )}
                            {row.state === "stopped" && <span className="hist-badge" data-kind="stopped">{row.takenBack ? "Taken back" : "Stopped"}</span>}
                            {row.small && <span className="hist-badge" data-kind="small">Small</span>}
                            <span>{fmtShortDate(row.ended ?? row.at, now)}</span>
                          </div>
                        </div>
                      </div>
                    </th>

                    <td role="cell">
                      <span className="hist-label" aria-hidden="true">How long</span>
                      <div className="hist-duration-line">
                        <span className="hist-duration gk-num">{fmtDuration(row.minutes)}</span>
                        {unfinished && <span className="hist-sub">so far</span>}
                        {row.small && row.wishToLive !== undefined && (
                          <span className="hist-sub gk-num">wish to live {fmtDuration(row.wishToLive)}</span>
                        )}
                      </div>
                    </td>

                    <td role="cell">
                      <span className="hist-label" aria-hidden="true">Where the time went</span>
                      <TimeBar past={row} prefix={patPrefix} />
                      {row.partial && <p className="hist-partial-note">{partialNote}</p>}
                    </td>

                    <td role="cell">
                      <span className="hist-label" aria-hidden="true">Second tries and rounds</span>
                      <div className="hist-cell-lines">
                        <span>{againText}</span>
                        <span className="hist-cell-dim">{roundsText}{mergesText ? ` · ${mergesText}` : ""}</span>
                      </div>
                    </td>

                    <td role="cell">
                      <span className="hist-label" aria-hidden="true">Models and servers</span>
                      <div className="hist-cell-lines">
                        <span>{models}</span>
                        {servers && <span className="hist-cell-dim">{servers}</span>}
                      </div>
                    </td>
                  </tr>

                  {open && (
                    <tr id={detailId} className="hist-detail-row" role="row">
                      <td colSpan={5} role="cell">
                        <div className="hist-detail">
                          {showAttribution && (
                            <div className="hist-detail-block hist-detail-attrib">
                              <h3>Who</h3>
                              <QuestAttributionList rows={quest?.attribution} users={visibleUsers} />
                            </div>
                          )}

                          <div className="hist-detail-block">
                            <h3>Where the time went ({fmtExactMin(bd.total)})</h3>
                            <ul className="hist-parts-list">
                              {bd.entries.map(e => (
                                <li key={e.part}>
                                  <span className="hist-part-name">
                                    <Swatch part={e.part} prefix={patPrefix} />
                                    <span>{partLabel(e.part)}</span>
                                  </span>
                                  <span className="hist-part-val gk-num">
                                    {fmtExactMin(e.minutes)}{e.minutes >= 60 ? ` (${fmtDuration(e.minutes)})` : ""} · {Math.round(e.pct)}%
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>

                          <div className="hist-detail-block">
                            <h3>Second tries and lost runs ({row.again.length})</h3>
                            {!row.again.length ? (
                              <p className="hist-cell-dim">No second tries.</p>
                            ) : (
                              <ul className="hist-detail-list">
                                {row.again.map((a, idx) => (
                                  <li key={`${a.at}-${idx}`}>
                                    <div className="hist-detail-head">
                                      <b>{whoLabel(a.who, a.n)}</b>
                                      <span className="hist-cause-tag">{causeWords[a.cause]}</span>
                                      <span>{fmtWhen(a.at, now)}</span>
                                      {a.model && <span>{formatModelName(a.model)}</span>}
                                      {a.server && <span>{a.server}</span>}
                                    </div>
                                    <p className="hist-detail-why">{a.why || "No note recorded."}</p>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>

                          <div className="hist-detail-block">
                            <h3>Runs ({row.runs.length})</h3>
                            {!row.runs.length ? (
                              <p className="hist-cell-dim">No runs recorded.</p>
                            ) : (
                              <ul className="hist-detail-list">
                                {row.runs.map((r, idx) => (
                                  <li key={`${r.started}-${r.who}-${r.n ?? ""}-${idx}`}>
                                    <div className="hist-detail-head">
                                      <b>{whoLabel(r.who, r.n)}</b>
                                      <span>
                                        {r.ended !== undefined
                                          ? fmtDuration(Math.max(0, r.ended - r.started) / 60_000)
                                          : "Still running"}
                                      </span>
                                    </div>
                                    <div className="hist-detail-head">
                                      <span>{r.model ? formatModelName(r.model) : "Model not recorded"}</span>
                                      <span>·</span>
                                      <span>{r.server}</span>
                                    </div>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
      {remaining > 0 && (
        <div className="hist-more-wrap">
          <Button kind="quiet" onClick={() => setShown(s => s + PAGE_SIZE)}>
            Show older ({Math.min(PAGE_SIZE, remaining)} of {remaining} left)
          </Button>
        </div>
      )}
    </>
  )
}

function ReasonCard({
  reason,
  maxCount,
  projectId,
  questIdByN,
  questHref,
}: {
  reason: Reason
  maxCount: number
  projectId: string
  questIdByN: Map<number, string>
  questHref?: (q: { id: string; project: string; n: number }) => string
}) {
  const [showAll, setShowAll] = useState(false)
  const limit = 6
  const list = showAll ? reason.quests : reason.quests.slice(0, limit)
  const more = reason.quests.length - list.length
  const ratio = maxCount > 0 ? Math.max(0.08, reason.count / maxCount) : 0

  const linkOf = (n: number) => {
    const id = questIdByN.get(n)
    if (!id) return `#w/${projectId}/board`
    return questHref ? questHref({ id, project: projectId, n }) : `#w/${projectId}/quest/${id}`
  }

  return (
    <li className="ghist-reason">
      <div className="ghist-reason-top">
        <h3>{causeWords[reason.cause]}</h3>
        <span className="ghist-reason-count gk-num">
          {reason.count} {reason.count === 1 ? "time" : "times"}
        </span>
      </div>
      <div className="ghist-reason-track" aria-hidden="true">
        <span className="ghist-reason-fill" style={{ transform: `scaleX(${ratio})` }} />
      </div>
      {reason.example && <p className="ghist-reason-example">{reason.example}</p>}
      <div className="ghist-reason-quests">
        <span>In:</span>
        {list.map(n => (
          <a key={n} className="ghist-qlink" href={linkOf(n)}>
            Quest {n}
          </a>
        ))}
        {more > 0 && (
          <Button kind="quiet" size="sm" onClick={() => setShowAll(true)}>
            Show {more} more
          </Button>
        )}
      </div>
    </li>
  )
}

// ==========================================================================
// HISTORY VIEW & PAGE (4-question cockpit + single quests table below)
// ==========================================================================

export type HistoryViewProps = {
  projectId: string
  data: History
  running?: Past[]
  questGroup?: ReadonlyMap<string, CountGroup>
  questHref?: (q: { id: string; project: string; n: number }) => string
  now?: number
  initialExpanded?: string[]
  guest?: boolean
  /** Quests that the Angel passed at the first try. */
  firstTry?: ReadonlySet<string>
  notes?: readonly Tavern[]
  leaders?: readonly Leader[]
  quests?: readonly Quest[]
  users?: readonly Pick<User, "id" | "name">[]
  me?: User
  archived?: boolean
  noteTarget?: string
  jumpSeq?: number
  onSendNote?: (text: string) => boolean
  moreOnServer?: number
  loadingMore?: boolean
  onLoadMore?: () => void
  onLoadAll?: () => void
}

/** Pure body of the History page: 4-question SVG cockpit + notes without a quest + single quests table. */
export const HistoryView = memo(function HistoryView({
  projectId,
  data,
  running = [],
  questGroup,
  questHref,
  now = Date.now(),
  initialExpanded,
  guest,
  firstTry,
  notes,
  leaders = [],
  quests,
  users,
  me,
  archived,
  noteTarget,
  jumpSeq = 0,
  onSendNote,
  moreOnServer = 0,
  loadingMore = false,
  onLoadMore,
  onLoadAll,
}: HistoryViewProps) {
  const autoId = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  const patPrefix = `hv-${autoId}`
  const [filter, setFilter] = useState<"all" | "open" | "retried" | "stopped">("all")
  const [selectedQuestId, setSelectedQuestId] = useState<string | undefined>()
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {}
    for (const id of initialExpanded ?? []) init[id] = true
    return init
  })
  const [notesOpen, setNotesOpen] = useState<boolean>(() => !guest && !!noteTarget)
  const [flashedNote, setFlashedNote] = useState<string | undefined>()
  const questsHeading = useRef<HTMLHeadingElement>(null)
  const notesFoldRef = useRef<HTMLDetailsElement>(null)

  const rows = useMemo(() => [...running, ...data.quests], [running, data.quests])

  const looseNotes = useMemo(() => {
    if (guest || !notes?.length) return []
    const knownQuests = quests ?? rows.map(r => ({ id: r.id, project: projectId }))
    return historyNotes(notes, projectId, knownQuests)
  }, [guest, notes, quests, rows, projectId])

  useEffect(() => {
    if (guest || !noteTarget) return
    setNotesOpen(true)
    let timer: ReturnType<typeof setTimeout> | undefined
    let raf2 = 0
    let rafFlash = 0
    const focusNote = (attempt: number) => {
      const fold = notesFoldRef.current
      if (!fold) return
      if (!fold.open) fold.open = true
      if (noteTarget === "notes") {
        fold.scrollIntoView({ block: "start" })
        return
      }
      const el = fold.querySelector<HTMLElement>(`[data-note="${CSS.escape(noteTarget)}"]`)
      if (!el) {
        if (attempt < 3) {
          raf2 = requestAnimationFrame(() => focusNote(attempt + 1))
        } else {
          fold.scrollIntoView({ block: "start" })
        }
        return
      }
      el.scrollIntoView({ block: "center" })
      setFlashedNote(undefined)
      rafFlash = requestAnimationFrame(() => {
        setFlashedNote(noteTarget)
        timer = setTimeout(() => setFlashedNote(prev => (prev === noteTarget ? undefined : prev)), 2500)
      })
    }
    const raf = requestAnimationFrame(() => focusNote(0))
    return () => {
      cancelAnimationFrame(raf)
      cancelAnimationFrame(raf2)
      cancelAnimationFrame(rafFlash)
      clearTimeout(timer)
    }
  }, [guest, noteTarget, jumpSeq, looseNotes.length])

  const filteredRows = useMemo(() => {
    if (filter === "open") return running
    if (filter === "retried") return rows.filter(r => r.again.length > 0)
    if (filter === "stopped") return rows.filter(r => r.state === "stopped" && !r.takenBack)
    return rows
  }, [rows, running, filter])

  const questIdByN = useMemo(() => {
    const m = new Map<number, string>()
    for (const r of rows) m.set(r.n, r.id)
    return m
  }, [rows])

  const legendParts = useMemo(() => {
    const used = new Set<Part>()
    for (const r of rows) {
      const bd = allocateParts(r)
      for (const e of bd.entries) used.add(e.part)
    }
    const list = PARTS.filter(p => used.has(p))
    return list.length ? list : (["unknown"] as Part[])
  }, [rows])

  const speed = useMemo(() => computeSpeedVerdict(data), [data])
  const split = useMemo(() => computeTimeSplit(data), [data])
  const ideas = useMemo(() => computeImprovements(data, split), [data, split])

  if (guest) {
    return (
      <div className="ghist-column">
        <Empty
          title="History is for the workspace owner"
          text="Quest timings, server runs, and retry analytics are only visible to the owner."
        />
      </div>
    )
  }

  const totalDelivered = data.quests.filter(q => q.state === "delivered").length
  const firstTryDelivered = data.quests.filter(q => q.state === "delivered" && (firstTry ? firstTry.has(q.id) : q.again.length === 0 && q.rounds <= 1)).length
  const totalAgain = data.reasons.reduce((s, r) => s + r.count, 0)

  const pickQuestFromChart = (q: Past) => {
    setFilter("all")
    setSelectedQuestId(q.id)
    setExpanded(prev => ({ ...prev, [q.id]: true }))
    requestAnimationFrame(() => {
      document.getElementById(`hist-row-${q.id}`)?.scrollIntoView({ block: "center" })
    })
  }

  const maxReasonCount = data.reasons[0]?.count ?? 0

  return (
    <div className="ghist-column">
      <PatternDefs prefix={patPrefix} />

      {/* Compact ground header (<= 112px on phone): plain human summary, zero extra frames, zero gold */}
      <header className="ghist-topbar" aria-labelledby="hist-changes-head">
        <div className="ghist-topbar-row">
          <h2 id="hist-changes-head" className="ghist-hero-title">{speed.headline}</h2>
          <Tag tone={speed.tone} size="sm" shape="none">{speed.badge}</Tag>
        </div>
        <p className="ghist-topbar-nums gk-num">
          {data.last && <span>Usually {fmtDuration(data.last.medianMinutes)} now</span>}
          {data.before && <span>Earlier {fmtDuration(data.before.medianMinutes)}</span>}
          <span>{totalAgain} {totalAgain === 1 ? "second try" : "second tries"}</span>
          {totalDelivered > 0 && (
            <span className="ghist-pass-num">The Angel passed {firstTryDelivered} of {totalDelivered} at the first try</span>
          )}
        </p>
        <a
          className="gk-btn" data-kind="quiet" data-size="sm"
          href="#hist-quests-head"
          onClick={event => {
            event.preventDefault()
            questsHeading.current?.focus({ preventScroll: true })
            questsHeading.current?.scrollIntoView({ block: "start" })
          }}
        >
          Jump to quests
        </a>
      </header>

      {/* 4-Question Strategy Cockpit on clean hairline ground (zero nested boxes) */}
      {data.quests.length > 0 ? (
        <div className="ghist-cockpit">
          {/* Q1: Are we getting faster? */}
          <section className="ghist-panel" aria-labelledby="ghist-q1">
            <header className="ghist-panel-head">
              <div>
                <h2 id="ghist-q1">Are we getting faster?</h2>
                <p className="ghist-panel-sub">Time per finished quest, oldest to newest. Tap a bar to open it below.</p>
              </div>
              <span className="ghist-panel-meta gk-num">
                <CountUp value={Math.min(20, data.quests.length)} /> quests
              </span>
            </header>
            <SpeedTrendChart data={data} selectedId={selectedQuestId} onPickQuest={pickQuestFromChart} />
          </section>

          {/* Q2: Where does the time go? */}
          <section className="ghist-panel" aria-labelledby="ghist-q2">
            <header className="ghist-panel-head">
              <div>
                <h2 id="ghist-q2">Where does the time go?</h2>
                <p className="ghist-panel-sub">Share of real time across the last {split.sampleCount} finished quests.</p>
              </div>
              <span className="gk-num ghist-panel-meta">{fmtDuration(split.totalMinutes)} total</span>
            </header>
            <TimeSplitChart split={split} prefix={patPrefix} />
          </section>

          {/* Q3: What goes wrong most? (Silver & dim red — NEVER gold) */}
          <section className="ghist-panel" aria-labelledby="hist-reasons-head">
            <header className="ghist-panel-head">
              <div>
                <h2 id="hist-reasons-head">What goes wrong most?</h2>
                <p className="ghist-panel-sub">Most frequent reasons for a second try or lost run.</p>
              </div>
              <span className="ghist-panel-meta gk-num">{totalAgain} total</span>
            </header>
            {!data.reasons.length ? (
              <p className="ghist-dim">No second tries recorded in finished quests yet.</p>
            ) : (
              <ul className="ghist-reasons">
                {data.reasons.map(r => (
                  <ReasonCard
                    key={r.cause}
                    reason={r}
                    maxCount={maxReasonCount}
                    projectId={projectId}
                    questIdByN={questIdByN}
                    questHref={questHref}
                  />
                ))}
              </ul>
            )}
          </section>

          {/* Q4: What could be better? + What changed sentences */}
          <section className="ghist-panel" aria-labelledby="ghist-q4">
            <header className="ghist-panel-head">
              <div>
                <h2 id="ghist-q4">What could be better?</h2>
                <p className="ghist-panel-sub">From real delays, Angel rounds, and repeat setbacks.</p>
              </div>
            </header>
            <ul className="ghist-ideas">
              {ideas.map(idea => (
                <li key={idea.key} className="ghist-idea" data-tone={idea.tone}>
                  <strong>{idea.title}</strong>
                  <p>{idea.detail}</p>
                </li>
              ))}
            </ul>
            <div className="ghist-changes-box">
              <p className="ghist-changes-k">What changed</p>
              <ul className="ghist-changes-list">
                {data.changes.map((line, i) => (
                  <li key={i}>{angelWords(line)}</li>
                ))}
              </ul>
            </div>
          </section>
        </div>
      ) : (
        <section className="ghist-panel">
          <ul className="ghist-changes-list">
            {data.changes.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </section>
      )}

      {/* Notes without a quest (closed fold directly above Single quests, owner only) */}
      <details
        ref={notesFoldRef}
        className="gn-fold ghist-notes-fold"
        data-target="history-notes"
        open={notesOpen || undefined}
        onToggle={e => {
          const next = e.currentTarget.open
          if (next !== notesOpen) {
            setNotesOpen(next)
            feel(next ? "open" : "close")
          }
        }}
      >
        <summary className="gn-fold-head">
          <span className="gn-fold-left">
            <Glyph name="down" size={14} className="gn-fold-chev" />
            <span className="gn-fold-title">Notes without a quest</span>
          </span>
          <span className="gn-fold-count gk-num">{looseNotes.length}</span>
        </summary>
        {notesOpen && (
          <div className="gn-fold-body">
            <NoteComposer projectId={projectId} archived={archived} onSend={onSendNote} />
            <NotesList
              entries={looseNotes}
              leaders={leaders}
              quests={quests}
              me={me}
              chosen={noteTarget && noteTarget !== "notes" ? noteTarget : undefined}
              flashed={flashedNote}
              emptyText="No notes without a quest yet."
              ariaLabel="Notes without a quest"
            />
          </div>
        )}
      </details>

      {/* Single quests below */}
      <section className="hist-section" aria-labelledby="hist-quests-head">
        <div className="ghist-quests-head">
          <h2 id="hist-quests-head" ref={questsHeading} tabIndex={-1}>Single quests</h2>
          {rows.length > 0 && (
            <Tabs
              label="Filter quests"
              value={filter}
              onChange={v => setFilter(v as typeof filter)}
              items={[
                { id: "all", label: "All", count: rows.length },
                ...(running.length > 0 ? [{ id: "open", label: "Not finished", count: running.length, tone: "calm" as Tone }] : []),
                ...(rows.some(r => r.again.length > 0)
                  ? [{ id: "retried", label: "Second try", count: rows.filter(r => r.again.length > 0).length, tone: "calm" as Tone }]
                  : []),
                ...(rows.some(r => r.state === "stopped" && !r.takenBack)
                  ? [{ id: "stopped", label: "Stopped", count: rows.filter(r => r.state === "stopped" && !r.takenBack).length }]
                  : []),
              ]}
            />
          )}
        </div>

        {!rows.length ? (
          <Empty
            title="No quests yet"
            text="Tell the God what you want. Each quest and where its time went will appear here."
          />
        ) : (
          <>
            <div className="hist-legend-wrap">
              <p className="hist-scale-note">Each bar shows the full time of its quest (100%). Compare total length in the How long column.</p>
              <ul className="hist-legend" aria-label="Time bar legend">
                {legendParts.map(part => (
                  <li key={part}>
                    <Swatch part={part} prefix={patPrefix} />
                    <span>{partLabel(part)}</span>
                  </li>
                ))}
              </ul>
            </div>

            {!filteredRows.length ? (
              <Empty
                title="No quests match this filter"
                action={<Button kind="quiet" onClick={() => setFilter("all")}>Show all quests</Button>}
              />
            ) : (
              <HistoryTable
                projectId={projectId}
                rows={filteredRows}
                questGroup={questGroup}
                questHref={questHref}
                quests={quests}
                users={users}
                now={now}
                prefix={patPrefix}
                initialExpanded={initialExpanded}
                selectedId={selectedQuestId}
                controlledExpanded={expanded}
                onToggleRow={id => setExpanded(prev => ({ ...prev, [id]: !prev[id] }))}
              />
            )}
          </>
        )}
        {moreOnServer > 0 && onLoadMore && (
          <div className="hist-more" style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)", alignItems: "center", marginTop: "var(--space-3)" }}>
            <Button kind="quiet" size="sm" disabled={loadingMore} onClick={onLoadMore}>
              {loadingMore ? "Loading older…" : `Load older quests (${moreOnServer} more)`}
            </Button>
            {onLoadAll && moreOnServer > 25 && (
              <Button kind="quiet" size="sm" disabled={loadingMore} onClick={onLoadAll}>
                Load all ({moreOnServer})
              </Button>
            )}
          </div>
        )}
      </section>
    </div>
  )
})

export type HistoryPageProps = {
  project: Project
  quests: Quest[]
  tasks: Task[]
  notes?: readonly Tavern[]
  leaders?: readonly Leader[]
  users?: readonly Pick<User, "id" | "name">[]
  me?: User
  noteTarget?: string
  jumpSeq?: number
  onSendNote?: (text: string) => boolean
  now?: number
  onBack?: () => void
  questHref?: (q: { id: string; project: string; n: number }) => string
  picture?: ReactNode
  guest?: boolean
}

/** Full routed page `w/<project>/history` for the owner. Computes history() live with useMemo. */
export function HistoryPage({
  project,
  quests,
  tasks,
  notes,
  leaders,
  users,
  me,
  noteTarget,
  jumpSeq,
  onSendNote,
  now,
  onBack,
  questHref,
  picture,
  guest,
}: HistoryPageProps) {
  const stableNow = useRef(Date.now()).current
  const clockNow = now ?? stableNow
  const moreOnServer = useMoreQuests(project.id)
  const [loadingMore, setLoadingMore] = useState(false)
  const handleLoadMore = useCallback(() => {
    if (loadingMore) return
    setLoadingMore(true)
    void loadOlderQuests({ project: project.id }).finally(() => setLoadingMore(false))
  }, [loadingMore, project.id])
  const handleLoadAll = useCallback(() => {
    if (loadingMore) return
    setLoadingMore(true)
    void loadOlderQuests({ project: project.id, all: true }).finally(() => setLoadingMore(false))
  }, [loadingMore, project.id])

  const { data, running, questGroup, firstTry } = useMemo(() => {
    const data = history(quests, tasks, project.id, clockNow)
    const allCounts = counts({ projects: [project], quests, tasks, guest, now: clockNow })
    const scope = allCounts.forProject(project.id)
    const active = [...scope.youQuests, ...scope.runningQuests, ...scope.waitingQuests]
      .sort((a, b) => b.at - a.at || b.n - a.n)
    const byQuest = new Map<string, Task[]>()
    for (const t of tasks) {
      const list = byQuest.get(t.quest)
      if (list) list.push(t)
      else byQuest.set(t.quest, [t])
    }
    const running = active.map(q => past(q, byQuest.get(q.id) ?? [], clockNow))
    const firstTry = new Set(quests.filter(q => q.project === project.id && passedFirstTry(q)).map(q => q.id))
    return { data, running, questGroup: allCounts.questGroup, firstTry }
  }, [project, quests, tasks, guest, clockNow])

  return (
    <>
      <header className="bar-top">
        <Button
          size="sm"
          className="hist-back"
          aria-label="Back to the God"
          title="Back to the God"
          icon={<Glyph name="back" size={16} />}
          onClick={onBack}
        >
          {null}
        </Button>
        {picture}
        <div className="who">
          <h1>History</h1>
          <small>{project.name}</small>
        </div>
      </header>
      <div className="page hist-page">
        <style>{historyCss}</style>
        <style>{attributionCss}</style>
        <HistoryView
          projectId={project.id}
          data={data}
          running={running}
          questGroup={questGroup}
          firstTry={firstTry}
          questHref={questHref}
          now={clockNow}
          guest={guest}
          notes={guest ? undefined : notes}
          leaders={guest ? [] : leaders}
          quests={quests}
          users={users}
          me={guest ? undefined : me}
          archived={!!project.archived}
          noteTarget={guest ? undefined : noteTarget}
          jumpSeq={jumpSeq}
          onSendNote={onSendNote}
          moreOnServer={moreOnServer}
          loadingMore={loadingMore}
          onLoadMore={handleLoadMore}
          onLoadAll={handleLoadAll}
        />
      </div>
    </>
  )
}
