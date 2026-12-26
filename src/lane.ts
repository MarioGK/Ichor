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
  waited: number
  beside: number[]
  clashed: number[]
  pictures: number
}

/** Whether an agent of `o` was at work between `from` and `to`. A quest that is only open, or paused, ran beside nothing. */
function atWork(o: LaneQuest, from: number, to: number): boolean {
  const pauses: { a: number; b: number }[] = []
  let since: number | undefined
  for (const e of [...(o.events ?? [])].sort((a, b) => a.at - b.at)) {
    if (e.what === "paused") since ??= e.at
    else if ((e.what === "resumed" || e.what === "stopped") && since !== undefined) {
      pauses.push({ a: since, b: e.at })
      since = undefined
    }
  }
  if (since !== undefined) pauses.push({ a: since, b: Infinity })
  return past(o, [], to).runs.some(r => {
    let a = Math.max(r.started, from)
    const b = Math.min(r.ended ?? o.ended ?? to, to)
    for (const p of pauses) if (p.a <= a && p.b > a) a = p.b
    return a < b
  })
}

/** The times of one delivered quest. `others` are the quests to compare with; `wished` counts when the quest has none. */
export function laneRow(q: LaneQuest, tasks: Task[], others: LaneQuest[], wished?: number): LaneRow | undefined {
  const live = q.ended
  if (q.state !== "delivered" || live === undefined) return undefined
  const asked = q.wished ?? wished
  const wish = asked === undefined ? undefined : Math.min(asked, q.at)
  const { parts } = past(q, tasks, live)

  const steps: LaneStep[] = []
  if (wish !== undefined && q.at > wish) steps.push({ name: "With the God", minutes: (q.at - wish) / 60_000 })
  for (const p of PARTS) if (parts[p] > 0) steps.push({ name: partWords[p], minutes: parts[p] })
  let longest: LaneStep | undefined
  for (const s of steps) if (!longest || s.minutes > longest.minutes) longest = s
  const total = wish === undefined ? undefined : (live - wish) / 60_000

  const mates = others.filter(o => o.id !== q.id && o.project === q.project)
  const open = mates.filter(o => o.at < live && (o.ended ?? Infinity) > q.at).sort((a, b) => a.n - b.n)
  const beside = open.filter(o => atWork(o, q.at, live))
  // Until the next quest of the project was delivered, a merge conflict elsewhere came right after this one.
  const next = Math.min(...mates.flatMap(o => o.state === "delivered" && o.ended !== undefined && o.ended > live ? [o.ended] : []))
  const clashed = open.filter(o => past(o, [], o.ended ?? live).again.some(a => a.cause === "merge" && a.at >= live && a.at < next))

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
    waited: parts.quest,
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
    `Waited for other quests: ${r.waited > 0 ? time(r.waited) : "no"}`,
    `Merge conflict in another quest right after it: ${numbers(r.clashed) || "none recorded"}`,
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
