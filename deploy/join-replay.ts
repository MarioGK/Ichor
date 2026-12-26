#!/usr/bin/env bun
/**
 * Replays the joins of a day by the old and the new rule from Ichor's history JSON
 * and prints one small Markdown table. Read-only: never modifies any file or store.
 *
 * Usage:
 *   ichor history --json | bun deploy/join-replay.ts --workspace Ichor --from 2026-12-25T00:00:00-03:00 --to 2026-12-25T17:38:44-03:00
 *   bun deploy/join-replay.ts history.json [--workspace NAME] [--from ISO] [--to ISO]
 */
import { readFileSync } from "node:fs"
import type { Again, History, Past, PastRun } from "../src/history.ts"

export type Join = { quest: number; at: number; minutes: number; round: number }

export type Replay = {
  quests: number
  old: { joins: number; minutes: number }
  new: { joins: number; minutes: number }
  better: boolean
  unknown: number
}

type MeasuredJoin = Join & { unknown: boolean }

type WorkspaceProject = { id?: string; name?: string; archived?: number }
type WorkspaceEntry = { project?: WorkspaceProject; history: History | Past[] }

const USAGE = `Usage:
  ichor history --json | bun deploy/join-replay.ts --workspace Ichor --from 2026-12-25T00:00:00-03:00 --to 2026-12-25T17:38:44-03:00
  bun deploy/join-replay.ts [FILE] [--workspace NAME] [--from ISO] [--to ISO]`

const isExternalMerge = (a: Again): boolean =>
  a.cause === "merge" && (a.from === undefined || a.from === "quest" || a.from === "other")

const isFaultBack = (a: Again): boolean =>
  a.who === "judge" && a.cause === "fault"

const isPartRun = (r: PastRun): boolean =>
  r.who === "task" || r.who === "check"

/**
 * Extracts all external-merge joins of one quest with their round number and solving-run minutes.
 * In src/history.ts, `n` is a part number only for `task`/`check` entries (`back` stores the round number in `n`).
 */
function measureJoins(p: Past): MeasuredJoin[] {
  const again = [...p.again].sort((a, b) => a.at - b.at)
  const runs = [...p.runs].sort(
    (a, b) => a.started - b.started || (a.who === "task" ? 0 : 1) - (b.who === "task" ? 0 : 1),
  )

  const faultTimes: number[] = []
  for (const a of again) {
    if (isFaultBack(a)) faultTimes.push(a.at)
  }

  const used = new Set<number>()
  const out: MeasuredJoin[] = []
  let round = 1
  let faultIdx = 0

  for (const a of again) {
    if (isFaultBack(a)) {
      round++
      faultIdx++
      continue
    }
    if (!isExternalMerge(a)) continue

    const nextFaultAt = faultTimes[faultIdx] ?? Infinity
    const partN = a.who === "task" || a.who === "check" ? a.n : undefined

    let foundIdx = -1
    for (let i = 0; i < runs.length; i++) {
      if (used.has(i)) continue
      const r = runs[i]!
      if (!isPartRun(r)) continue
      if (r.started < a.at) continue
      if (r.started >= nextFaultAt) break
      if (partN !== undefined && r.n !== partN) continue
      foundIdx = i
      break
    }

    if (foundIdx < 0) {
      out.push({ quest: p.n, at: a.at, minutes: 0, round, unknown: true })
      continue
    }

    used.add(foundIdx)
    const run = runs[foundIdx]!
    if (run.ended === undefined) {
      out.push({ quest: p.n, at: a.at, minutes: 0, round, unknown: true })
      continue
    }

    const minutes = Math.max(0, (run.ended - run.started) / 60_000)
    out.push({ quest: p.n, at: a.at, minutes, round, unknown: false })
  }

  return out
}

/** Pure join extractor for a single quest's history entry. */
export function joinsOf(p: Past): Join[] {
  return measureJoins(p).map(({ quest, at, minutes, round }) => ({ quest, at, minutes, round }))
}

/** Replays old vs new join rules over a list of quests, optionally bounded to joins in [from, to]. */
export function replay(list: Past[], opts?: { from?: number; to?: number }): Replay {
  const from = opts?.from
  const to = opts?.to

  let quests = 0
  let oldJoins = 0
  let oldMinutes = 0
  let newJoins = 0
  let newMinutes = 0
  let unknown = 0

  for (const p of list) {
    const joins = measureJoins(p).filter(
      j => (from === undefined || j.at >= from) && (to === undefined || j.at <= to),
    )
    if (!joins.length) continue

    quests++
    const byRound = new Map<number, MeasuredJoin[]>()
    for (const j of joins) {
      oldJoins++
      oldMinutes += j.minutes
      if (j.unknown) unknown++
      const bucket = byRound.get(j.round)
      if (bucket) bucket.push(j)
      else byRound.set(j.round, [j])
    }

    for (const group of byRound.values()) {
      newJoins++
      let longest = 0
      for (const j of group) {
        if (j.minutes > longest) longest = j.minutes
      }
      newMinutes += longest
    }
  }

  const better =
    oldJoins > 0
    && oldMinutes > 0
    && (oldJoins - newJoins) * 3 >= oldJoins
    && (oldMinutes - newMinutes) * 3 >= oldMinutes * (1 - 1e-9)

  return {
    quests,
    old: { joins: oldJoins, minutes: oldMinutes },
    new: { joins: newJoins, minutes: newMinutes },
    better,
    unknown,
  }
}

function fmtMinutes(m: number): string {
  const clean = Math.abs(m) < 1e-9 ? 0 : m
  const rounded = Math.round(clean * 10) / 10
  return Number.isInteger(rounded) ? `${rounded}` : rounded.toFixed(1)
}

/** Formats a Replay result as a small Markdown table with verdict and estimate note. */
export function table(r: Replay): string {
  if (r.old.joins === 0) {
    return "No joins found, so there is nothing to compare."
  }

  const savedJoins = r.old.joins - r.new.joins
  const savedMinutes = r.old.minutes - r.new.minutes
  const joinPct = Math.round((savedJoins / r.old.joins) * 100)
  const minPct = r.old.minutes > 0 ? Math.round((savedMinutes / r.old.minutes) * 100) : 0

  const lines: string[] = [
    "| Way | Joins | Minutes |",
    "| --- | ---: | ---: |",
    `| Old | ${r.old.joins} | ${fmtMinutes(r.old.minutes)} |`,
    `| New | ${r.new.joins} | ${fmtMinutes(r.new.minutes)} |`,
    `| Saved | ${savedJoins} (${joinPct}%) | ${fmtMinutes(savedMinutes)} (${minPct}%) |`,
    "",
    r.better ? "Clearly better: keep the new way." : "Not clearly better: keep the old way.",
  ]

  if (r.unknown > 0) {
    lines.push(`${r.unknown} ${r.unknown === 1 ? "join has" : "joins have"} no known minutes (counted as 0).`)
  }

  lines.push("Estimate: the new way counts all joins in one round of a quest as one join with the minutes of the longest of them.")
  return lines.join("\n")
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x)
}

function isWorkspaceEntry(x: unknown): x is WorkspaceEntry {
  if (!isRecord(x) || !("history" in x)) return false
  const h = x.history
  return Array.isArray(h) || (isRecord(h) && Array.isArray(h.quests))
}

function matchWorkspace(entries: WorkspaceEntry[], workspace: string): WorkspaceEntry[] {
  const byId = entries.filter(e => e.project?.id === workspace)
  if (byId.length) return byId
  const low = workspace.toLowerCase()
  const active = entries.filter(e => !e.project?.archived && e.project?.name?.toLowerCase() === low)
  if (active.length) return active
  return entries.filter(e => e.project?.name?.toLowerCase() === low)
}

function extractPast(raw: unknown, workspace?: string): Past[] {
  let entries: WorkspaceEntry[]
  if (Array.isArray(raw)) {
    if (!raw.length) return []
    if (raw.every(x => isWorkspaceEntry(x))) {
      entries = raw as WorkspaceEntry[]
    } else {
      throw new Error("Expected `ichor history --json` output: { project, history } or a list of them.")
    }
  } else if (isWorkspaceEntry(raw)) {
    entries = [raw]
  } else {
    throw new Error("Expected `ichor history --json` output: { project, history } or a list of them.")
  }

  const kept = workspace ? matchWorkspace(entries, workspace) : entries
  const out: Past[] = []
  for (const entry of kept) {
    const quests = Array.isArray(entry.history) ? entry.history : entry.history.quests
    for (const q of quests) out.push(q)
  }
  return out
}

type CliOptions = {
  file?: string
  workspace?: string
  from?: number
  to?: number
  help?: boolean
}

function parseIso(flag: string, value: string | undefined): number {
  if (!value) throw new Error(`Missing ISO date after ${flag}.`)
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO date for ${flag}: ${value}`)
  return ms
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {}
  let positionalOnly = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!positionalOnly && arg === "--") {
      positionalOnly = true
      continue
    }
    if (!positionalOnly && (arg === "--help" || arg === "-h")) {
      opts.help = true
      return opts
    }
    if (!positionalOnly && (arg === "--from" || arg.startsWith("--from="))) {
      const val = arg === "--from" ? argv[++i] : arg.slice("--from=".length)
      opts.from = parseIso("--from", val)
      continue
    }
    if (!positionalOnly && (arg === "--to" || arg.startsWith("--to="))) {
      const val = arg === "--to" ? argv[++i] : arg.slice("--to=".length)
      opts.to = parseIso("--to", val)
      continue
    }
    if (!positionalOnly && (arg === "--workspace" || arg.startsWith("--workspace="))) {
      const val = arg === "--workspace" ? argv[++i] : arg.slice("--workspace=".length)
      if (!val) throw new Error("Missing name after --workspace.")
      opts.workspace = val
      continue
    }
    if (!positionalOnly && arg.startsWith("-") && arg !== "-") {
      throw new Error(`Unknown option: ${arg}`)
    }
    if (opts.file !== undefined) {
      throw new Error(`Unexpected extra argument: ${arg}`)
    }
    opts.file = arg
  }

  return opts
}

async function main(argv: string[]) {
  let opts: CliOptions
  try {
    opts = parseArgs(argv)
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    console.error(USAGE)
    process.exit(2)
  }

  if (opts.help) {
    console.log(USAGE)
    process.exit(0)
  }

  let text: string
  try {
    text = opts.file && opts.file !== "-"
      ? readFileSync(opts.file, "utf8")
      : await Bun.stdin.text()
  } catch (e) {
    console.error(`Could not read input: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (e) {
    console.error(`Input is not valid JSON: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }

  let list: Past[]
  try {
    list = extractPast(raw, opts.workspace)
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }

  const res = replay(list, {
    ...(opts.from !== undefined && { from: opts.from }),
    ...(opts.to !== undefined && { to: opts.to }),
  })
  console.log(table(res))
}

if (import.meta.main) await main(process.argv.slice(2))
