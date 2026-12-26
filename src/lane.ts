/**
 * Pure fast lane times: how long a delivered quest took from the wish to live, step by step, from
 * what Ichor recorded. What is missing stays missing. Imports only types and src/history.ts.
 */
import { past, PARTS, partWords } from "./history.ts"
import type { Quest, Task } from "./types.ts"

/** Minutes from the wish to live that a small change aims at. */
export const LANE_AIM = 10

export type LaneQuest = Quest & { small?: boolean; wished?: number }
export type LaneStep = { name: string; minutes: number }
export type LaneRow = {
  id: string
  n: number
  title: string
  project: string
  small: boolean
  commit?: string
  wished?: number
  posted: number
  live: number
  total?: number
  steps: LaneStep[]
  longest?: LaneStep
  over?: boolean
  /** Unknown when history is incomplete or a wait has no recorded cause. */
  waited?: number
  beside: number[]
  clashed: number[]
  pictures: number
}

/** Whether an agent of `q`, or its going live, is recorded between `from` and `to` while it was not paused. */
function active(q: Quest, from: number, to: number): boolean {
  const until = q.ended ?? to
  const spans = past(q, [], until).runs.map(r => [r.started, r.ended ?? until] as const)
  const paused: [number, number][] = []
  let pause: [number, number] | undefined, pushing: number | undefined
  for (const e of [...(q.events ?? [])].sort((a, b) => a.at - b.at)) {
    if (e.what === "paused") paused.push(pause = [e.at, Infinity])
    else if (e.what === "resumed" && pause) { pause[1] = e.at; pause = undefined }
    else if (e.what === "pushing") pushing = e.at
    else if (pushing !== undefined && (e.what === "delivered" || e.what === "back" || e.what === "judge" || e.what === "stuck" || e.what === "stopped")) {
      spans.push([pushing, e.at])
      pushing = undefined
    }
  }
  if (pushing !== undefined) spans.push([pushing, until])
  return spans.some(([a, b]) => {
    let at = Math.max(a, from)
    for (const [start, end] of paused) if (start <= at) at = Math.max(at, end)
    return at < Math.min(b, to)
  })
}

/** Whether `q` recorded between `from` and `to` that it had to join again: a merge conflict, or a join with no new work since its last one. */
function joinedAgain(q: Quest, from: number, to: number): boolean {
  const inside = (at: number) => at >= from && at < to
  if (past(q, [], q.ended ?? from).again.some(a => a.cause === "merge" && inside(a.at))) return true
  let joined = false
  for (const e of [...(q.events ?? [])].sort((a, b) => a.at - b.at)) {
    const join = e.what === "step" && e.step === "join" && e.n === undefined
    if (join && joined && inside(e.at)) return true
    if (join || e.what === "judge") joined = true
    else if (e.what === "done" || e.what === "resumed") joined = false
  }
  return false
}

/** The times of one delivered quest. `others` are the quests to compare with; `wished` counts when the quest has none. */
export function laneRow(q: LaneQuest, tasks: Task[], others: LaneQuest[], wished?: number): LaneRow | undefined {
  const live = q.ended
  if (q.state !== "delivered" || live === undefined) return undefined
  const asked = q.wished ?? wished
  const wish = asked === undefined ? undefined : Math.min(asked, q.at)
  const { parts, partial } = past(q, tasks, live)
  const unexplainedWait = q.events?.some(e => e.what === "waits" && !e.cause)

  const steps: LaneStep[] = []
  if (wish !== undefined && q.at > wish) steps.push({ name: "With the God", minutes: (q.at - wish) / 60_000 })
  for (const p of PARTS) if (parts[p] > 0) steps.push({ name: partWords[p], minutes: parts[p] })
  let longest: LaneStep | undefined
  for (const s of steps) if (!longest || s.minutes > longest.minutes) longest = s
  const total = wish === undefined ? undefined : (live - wish) / 60_000

  const mates = others.filter(o => o.id !== q.id && o.project === q.project)
  const open = mates.filter(o => o.at < live && (o.ended ?? Infinity) > q.at).sort((a, b) => a.n - b.n)
  const beside = open.filter(o => active(o, q.at, live))
  // Until the next quest of the project was delivered, joining again elsewhere came right after this one.
  const next = Math.min(...mates.flatMap(o => o.state === "delivered" && o.ended !== undefined && o.ended > live ? [o.ended] : []))
  const clashed = open.filter(o => joinedAgain(o, live, next))

  return {
    id: q.id,
    n: q.n,
    title: q.title,
    project: q.project,
    small: q.small === true,
    ...(q.commit && { commit: q.commit }),
    ...(wish !== undefined && { wished: wish }),
    posted: q.at,
    live,
    ...(total !== undefined && { total }),
    steps,
    ...(longest && { longest }),
    ...(q.small === true && total !== undefined && { over: total > LANE_AIM }),
    ...(!partial && !unexplainedWait && { waited: parts.quest }),
    beside: beside.map(o => o.n),
    clashed: clashed.map(o => o.n),
    pictures: q.shots?.length ?? 0,
  }
}

/** `45 s`, `8 min 12 s` or `1 h 5 min`; a part that is zero after a larger one is left out. */
function time(minutes: number): string {
  const seconds = Math.round(minutes * 60)
  if (seconds < 60) return `${seconds} s`
  if (seconds < 3600) return [`${Math.floor(seconds / 60)} min`, ...(seconds % 60 ? [`${seconds % 60} s`] : [])].join(" ")
  const whole = Math.round(minutes)
  return [`${Math.floor(whole / 60)} h`, ...(whole % 60 ? [`${whole % 60} min`] : [])].join(" ")
}

const numbers = (ns: number[]) => ns.map(n => `Q${n}`).join(", ")

function block(r: LaneRow, link?: (row: LaneRow) => string): string {
  return [
    r.total === undefined
      ? `Q${r.n} ${time((r.live - r.posted) / 60_000)} from posted to live, the time of the wish is not recorded: ${r.title}`
      : `Q${r.n} ${time(r.total)} from wish to live: ${r.title}`,
    ...r.steps.map(s => `  ${s.name} ${time(s.minutes)}`),
    ...(r.longest ? [`Longest: ${r.longest.name} ${time(r.longest.minutes)}`] : []),
    ...(r.over && r.total !== undefined ? [`Over the aim of ${LANE_AIM} minutes by ${time(r.total - LANE_AIM)}`] : []),
    `Ran beside: ${numbers(r.beside) || "none"}`,
    `Waited for other quests: ${r.waited === undefined ? "not recorded" : r.waited > 0 ? time(r.waited) : "no"}`,
    `Another quest had to join again right after it: ${numbers(r.clashed) || "none recorded"}`,
    `Pictures: ${r.pictures}`,
    `Commit: ${r.commit?.slice(0, 9) ?? "not recorded"}`,
    ...(link ? [link(r)] : []),
  ].join("\n")
}

/** The rows in plain text, the newest first. */
export function tellLane(rows: LaneRow[], link?: (row: LaneRow) => string): string {
  if (!rows.length) return "No small change is live yet."
  return [...rows].sort((a, b) => b.live - a.live).map(r => block(r, link)).join("\n\n")
}
