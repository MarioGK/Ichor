/**
 * Tests for deploy/join-replay.ts:
 * - several joins in one round collapse into one (with the longest duration)
 * - joins in two rounds stay two (and only Angel fault backs split rounds)
 * - `from: "task"` and `from: "clean"` merges are ignored
 * - missing runs, unfinished runs, leader/Angel runs, part-number matching, and no double-counting
 * - `--from` and `--to` windowing (pure API and CLI)
 * - "not clearly better" cases (joins threshold, minutes threshold, all-unknown minutes) and exact 1/3 pass
 * - no joins at all: nothing to compare, does not say "better"
 * - CLI reads JSON from standard input (both `{ project, history }` and list with `--workspace`) and from a file argument
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { joinsOf, replay, table, type Join, type Replay } from "../join-replay.ts"
import type { Again, History, Past, PastRun } from "../../src/history.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function near(actual: number, expected: number, what: string, eps = 1e-6) {
  if (Math.abs(actual - expected) > eps) throw new Error(`${what}: expected ${expected}, got ${actual}`)
}

const M = 60_000
const T0 = Date.parse("2026-12-25T10:00:00-03:00")
const min = (n: number) => T0 + n * M

const EMPTY_PARTS: Past["parts"] = {
  planning: 0,
  preparing: 0,
  building: 0,
  repairing: 0,
  judging: 0,
  room: 0,
  quest: 0,
  owner: 0,
  live: 0,
  other: 0,
  unknown: 0,
}

function mkPast(over: { id?: string; n: number; again?: Again[]; runs?: PastRun[]; rounds?: number }): Past {
  return {
    id: over.id ?? `q-${over.n}`,
    n: over.n,
    title: `Quest ${over.n}`,
    state: "delivered",
    at: min(0),
    ended: min(60),
    minutes: 60,
    parts: { ...EMPTY_PARTS },
    again: over.again ?? [],
    runs: over.runs ?? [],
    rounds: over.rounds ?? 1,
    merges: 0,
  }
}

function mkHistory(quests: Past[]): History {
  return { quests, reasons: [], last: null, before: null, changes: [] }
}

const scriptPath = join(import.meta.dir, "..", "join-replay.ts")

async function runCli(args: string[], stdinText?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, scriptPath, ...args], {
    stdin: stdinText !== undefined ? new TextEncoder().encode(stdinText) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

// 1. Several joins in one round become one with the longest duration.
{
  const q = mkPast({
    n: 11,
    again: [
      { at: min(10), who: "task", n: 1, cause: "merge", from: "quest" },
      { at: min(20), who: "task", n: 2, cause: "merge", from: "other" },
      { at: min(35), who: "judge", cause: "merge" }, // missing `from` counts as external
    ],
    runs: [
      { who: "task", n: 1, server: "s1", started: min(10), ended: min(14) }, // 4m
      { who: "task", n: 2, server: "s1", started: min(21), ended: min(31) }, // 10m
      { who: "task", n: 3, server: "s1", started: min(35), ended: min(41) }, // 6m
    ],
  })

  const joins: Join[] = joinsOf(q)
  need(joins.length === 3, `Expected 3 joins, got ${joins.length}`)
  need(joins.every(j => j.quest === 11 && j.round === 1), `Unexpected quest/round: ${JSON.stringify(joins)}`)
  near(joins[0]!.minutes, 4, "join 0 minutes")
  near(joins[1]!.minutes, 10, "join 1 minutes")
  near(joins[2]!.minutes, 6, "join 2 minutes")

  const r: Replay = replay([q])
  need(r.quests === 1, `Expected 1 quest, got ${r.quests}`)
  need(r.old.joins === 3 && r.new.joins === 1, `Expected 3 -> 1 joins, got ${r.old.joins} -> ${r.new.joins}`)
  near(r.old.minutes, 20, "old minutes")
  near(r.new.minutes, 10, "new minutes (longest in round)")
  need(r.better === true, "Expected better=true (67% fewer joins, 50% fewer minutes)")
  need(r.unknown === 0, `Expected 0 unknown, got ${r.unknown}`)

  const out = table(r)
  need(out.includes("| Way | Joins | Minutes |"), `Missing table header:\n${out}`)
  need(out.includes("| Old | 3 | 20 |"), `Missing Old row:\n${out}`)
  need(out.includes("| New | 1 | 10 |"), `Missing New row:\n${out}`)
  need(out.includes("| Saved | 2 (67%) | 10 (50%) |"), `Missing Saved row:\n${out}`)
  need(out.includes("Clearly better: keep the new way."), `Missing positive verdict:\n${out}`)
  need(!out.includes("no known minutes"), `Unexpected unknown note when unknown=0:\n${out}`)
  need(/estimate/i.test(out), `Missing estimate sentence:\n${out}`)
}

// 2. Joins in two rounds stay two; only Angel fault backs divide rounds; `back` merge's `n` is round, not part.
{
  const q = mkPast({
    n: 12,
    rounds: 2,
    again: [
      { at: min(5), who: "task", n: 1, cause: "merge", from: "quest" }, // round 1 (5m)
      { at: min(12), who: "task", n: 1, cause: "fault" }, // task fault does NOT start a new round
      { at: min(18), who: "task", n: 2, cause: "merge", from: "quest" }, // round 1 (3m)
      // Angel back for merge: in src/history.ts `n` is round (1), NOT task number; repair task is n=3 (8m)
      { at: min(25), who: "judge", n: 1, cause: "merge", from: "quest" }, // round 1 (8m), does NOT split round
      { at: min(40), who: "judge", n: 1, cause: "fault" }, // Angel fault -> starts round 2
      { at: min(45), who: "task", n: 4, cause: "merge", from: "other" }, // round 2 (6m)
      { at: min(52), who: "judge", cause: "limit" }, // judge limit does NOT split round
      { at: min(55), who: "judge", n: 2, cause: "merge", from: "quest" }, // round 2 (2m)
    ],
    runs: [
      { who: "task", n: 1, server: "s1", started: min(5), ended: min(10) }, // 5m
      { who: "task", n: 2, server: "s1", started: min(18), ended: min(21) }, // 3m
      { who: "judge", server: "s1", started: min(25), ended: min(29) }, // Angel run must be ignored
      { who: "task", n: 3, server: "s1", started: min(26), ended: min(34) }, // 8m (solves back merge)
      { who: "task", n: 4, server: "s1", started: min(45), ended: min(51) }, // 6m
      { who: "task", n: 5, server: "s1", started: min(55), ended: min(57) }, // 2m
    ],
  })

  const joins = joinsOf(q)
  need(joins.length === 5, `Expected 5 joins, got ${joins.length}`)
  need(
    joins.map(j => j.round).join(",") === "1,1,1,2,2",
    `Expected rounds 1,1,1,2,2, got ${joins.map(j => j.round).join(",")}`,
  )
  need(
    joins.map(j => j.minutes).join(",") === "5,3,8,6,2",
    `Expected minutes 5,3,8,6,2, got ${joins.map(j => j.minutes).join(",")}`,
  )

  const r = replay([q])
  need(r.old.joins === 5 && r.new.joins === 2, `Expected 5 -> 2 joins, got ${r.old.joins} -> ${r.new.joins}`)
  near(r.old.minutes, 24, "two-round old minutes")
  near(r.new.minutes, 14, "two-round new minutes (8 + 6)")
  need(r.better === true, "Expected better=true (60% fewer joins, 41.7% fewer minutes)")
  need(r.unknown === 0, `Expected 0 unknown, got ${r.unknown}`)
}

// 3. Joins of kind `task` and `clean` (and non-merge causes) are not counted.
{
  const q = mkPast({
    n: 13,
    again: [
      { at: min(5), who: "task", n: 1, cause: "merge", from: "task" },
      { at: min(10), who: "judge", cause: "merge", from: "clean" },
      { at: min(15), who: "task", n: 1, cause: "fault" },
      { at: min(20), who: "task", n: 1, cause: "server" },
      { at: min(25), who: "task", n: 1, cause: "merge", from: "quest" },
    ],
    runs: [
      { who: "task", n: 1, server: "s1", started: min(5), ended: min(9) },
      { who: "task", n: 1, server: "s1", started: min(25), ended: min(32) },
    ],
  })

  const joins = joinsOf(q)
  need(joins.length === 1, `Expected only 1 external merge join, got ${joins.length}: ${JSON.stringify(joins)}`)
  need(joins[0]!.at === min(25), `Expected join at min(25), got ${joins[0]!.at}`)
  near(joins[0]!.minutes, 7, "external merge minutes")
}

// 4. Missing run, unfinished run, leader/Angel runs skipped, part number matching, no double counting, round boundary.
{
  // 4a: Missing run + leader/judge runs must not match
  const qMissing = mkPast({
    n: 14,
    again: [
      { at: min(10), who: "task", n: 1, cause: "merge", from: "quest" },
    ],
    runs: [
      { who: "leader", server: "s1", started: min(10), ended: min(15) },
      { who: "judge", server: "s1", started: min(11), ended: min(16) },
      { who: "task", n: 2, server: "s1", started: min(12), ended: min(18) }, // wrong part number
    ],
  })
  const rMissing = replay([qMissing])
  need(rMissing.old.joins === 1 && rMissing.new.joins === 1, `Missing run should still count join: ${JSON.stringify(rMissing)}`)
  near(rMissing.old.minutes, 0, "missing run minutes")
  need(rMissing.unknown === 1, `Expected unknown=1, got ${rMissing.unknown}`)
  const outMissing = table(rMissing)
  need(outMissing.includes("1 join has no known minutes"), `Expected unknown note in table:\n${outMissing}`)

  // 4b: Unfinished run (no `ended`), part-number matching, and never counting one run twice
  const qDetails = mkPast({
    n: 15,
    again: [
      { at: min(10), who: "task", n: 2, cause: "merge", from: "quest" }, // matches n=2 (9m), skips n=1
      { at: min(10), who: "task", n: 2, cause: "merge", from: "quest" }, // same run already used -> unknown
      { at: min(25), who: "task", n: 3, cause: "merge", from: "other" }, // matched run has no ended -> unknown
    ],
    runs: [
      { who: "task", n: 1, server: "s1", started: min(10), ended: min(12) }, // different part
      { who: "task", n: 2, server: "s1", started: min(11), ended: min(20) }, // 9m
      { who: "task", n: 3, server: "s1", started: min(25) }, // no `ended`
    ],
  })
  const joinsDetails = joinsOf(qDetails)
  need(joinsDetails.length === 3, `Expected 3 joins, got ${joinsDetails.length}`)
  near(joinsDetails[0]!.minutes, 9, "part 2 run")
  near(joinsDetails[1]!.minutes, 0, "run not counted twice")
  near(joinsDetails[2]!.minutes, 0, "unfinished run minutes=0")
  const rDetails = replay([qDetails])
  need(rDetails.unknown === 2, `Expected unknown=2, got ${rDetails.unknown}`)
  need(table(rDetails).includes("2 joins have no known minutes"), `Expected plural unknown note:\n${table(rDetails)}`)

  // 4c: Missing run in round 1 must not steal round 2's repair run after an Angel fault
  const qCrossRound = mkPast({
    n: 16,
    rounds: 2,
    again: [
      { at: min(10), who: "judge", cause: "merge", from: "quest" }, // round 1, missing run
      { at: min(20), who: "judge", cause: "fault" }, // starts round 2
      { at: min(25), who: "judge", cause: "merge", from: "quest" }, // round 2, solved by task 2 (5m)
    ],
    runs: [
      { who: "task", n: 2, server: "s1", started: min(25), ended: min(30) },
    ],
  })
  const rCross = replay([qCrossRound])
  need(rCross.old.joins === 2 && rCross.new.joins === 2, `Expected 2 -> 2 joins across rounds: ${JSON.stringify(rCross)}`)
  near(rCross.old.minutes, 5, "cross-round old minutes")
  need(rCross.unknown === 1, `Expected 1 unknown for round 1 missing run, got ${rCross.unknown}`)
}

// 5. `--from` and `--to` keep only joins in that window while preserving round numbers.
{
  const q = mkPast({
    n: 17,
    rounds: 2,
    again: [
      { at: min(0), who: "task", n: 1, cause: "merge", from: "quest" }, // before `from`
      { at: min(5), who: "judge", cause: "fault" }, // round 2 starts before `from`
      { at: min(15), who: "task", n: 2, cause: "merge", from: "quest" }, // inside window (6m)
      { at: min(25), who: "task", n: 3, cause: "merge", from: "other" }, // inside window (4m)
      { at: min(50), who: "task", n: 4, cause: "merge", from: "quest" }, // after `to`
    ],
    runs: [
      { who: "task", n: 1, server: "s1", started: min(0), ended: min(3) },
      { who: "task", n: 2, server: "s1", started: min(15), ended: min(21) }, // 6m
      { who: "task", n: 3, server: "s1", started: min(25), ended: min(29) }, // 4m
      { who: "task", n: 4, server: "s1", started: min(50), ended: min(58) },
    ],
  })

  const r = replay([q], { from: min(10), to: min(30) })
  need(r.quests === 1, `Expected 1 quest in window, got ${r.quests}`)
  need(r.old.joins === 2 && r.new.joins === 1, `Expected 2 -> 1 joins in window, got ${r.old.joins} -> ${r.new.joins}`)
  near(r.old.minutes, 10, "window old minutes")
  near(r.new.minutes, 6, "window new minutes")
  need(r.better === true, "Expected better=true in window (50% fewer joins, 40% fewer minutes)")

  const rEmptyWindow = replay([q], { from: min(100), to: min(200) })
  need(rEmptyWindow.quests === 0 && rEmptyWindow.old.joins === 0 && rEmptyWindow.better === false, "Empty window must report 0 joins")
}

// 6. Not clearly better (fails joins threshold, fails minutes threshold, or all-unknown minutes) and exact 1/3 pass.
{
  // 6a: Fails joins threshold (4 -> 3 is 25% < 33.3%), even with >33.3% fewer minutes
  const q1 = mkPast({
    n: 21,
    again: [
      { at: min(1), who: "task", n: 1, cause: "merge", from: "quest" },
      { at: min(20), who: "task", n: 2, cause: "merge", from: "quest" },
    ],
    runs: [
      { who: "task", n: 1, server: "s1", started: min(1), ended: min(16) }, // 15m
      { who: "task", n: 2, server: "s1", started: min(20), ended: min(35) }, // 15m
    ],
  })
  const q2 = mkPast({
    n: 22,
    again: [{ at: min(1), who: "task", n: 1, cause: "merge", from: "quest" }],
    runs: [{ who: "task", n: 1, server: "s1", started: min(1), ended: min(2) }], // 1m
  })
  const q3 = mkPast({
    n: 23,
    again: [{ at: min(1), who: "task", n: 1, cause: "merge", from: "quest" }],
    runs: [{ who: "task", n: 1, server: "s1", started: min(1), ended: min(2) }], // 1m
  })
  const rFailJoins = replay([q1, q2, q3])
  need(rFailJoins.old.joins === 4 && rFailJoins.new.joins === 3, `Expected 4 -> 3 joins`)
  need(rFailJoins.better === false, "25% fewer joins must be better=false")
  need(table(rFailJoins).includes("Not clearly better: keep the old way."), "Missing negative verdict for joins threshold")

  // 6b: Fails minutes threshold (67% fewer joins, but only 17% fewer minutes: 12 -> 10)
  const qFailMin = mkPast({
    n: 24,
    again: [
      { at: min(1), who: "task", n: 1, cause: "merge", from: "quest" },
      { at: min(15), who: "task", n: 2, cause: "merge", from: "quest" },
      { at: min(20), who: "task", n: 3, cause: "merge", from: "quest" },
    ],
    runs: [
      { who: "task", n: 1, server: "s1", started: min(1), ended: min(11) }, // 10m
      { who: "task", n: 2, server: "s1", started: min(15), ended: min(16) }, // 1m
      { who: "task", n: 3, server: "s1", started: min(20), ended: min(21) }, // 1m
    ],
  })
  const rFailMin = replay([qFailMin])
  need(rFailMin.old.joins === 3 && rFailMin.new.joins === 1, `Expected 3 -> 1 joins`)
  near(rFailMin.old.minutes, 12, "fail-min old")
  near(rFailMin.new.minutes, 10, "fail-min new")
  need(rFailMin.better === false, "17% fewer minutes must be better=false")
  need(table(rFailMin).includes("Not clearly better: keep the old way."), "Missing negative verdict for minutes threshold")

  // 6c: Exact 1/3 fewer joins AND exact 1/3 fewer minutes -> better=true
  const qExactA = mkPast({
    n: 25,
    again: [
      { at: min(1), who: "task", n: 1, cause: "merge", from: "quest" },
      { at: min(15), who: "task", n: 2, cause: "merge", from: "quest" },
    ],
    runs: [
      { who: "task", n: 1, server: "s1", started: min(1), ended: min(11) }, // 10m
      { who: "task", n: 2, server: "s1", started: min(15), ended: min(25) }, // 10m
    ],
  })
  const qExactB = mkPast({
    n: 26,
    again: [{ at: min(1), who: "task", n: 1, cause: "merge", from: "quest" }],
    runs: [{ who: "task", n: 1, server: "s1", started: min(1), ended: min(11) }], // 10m
  })
  const rExact = replay([qExactA, qExactB])
  need(rExact.old.joins === 3 && rExact.new.joins === 2, "Expected 3 -> 2 joins")
  near(rExact.old.minutes, 30, "exact old minutes")
  near(rExact.new.minutes, 20, "exact new minutes")
  need(rExact.better === true, "Exact 1/3 fewer joins and 1/3 fewer minutes must be better=true")

  // 6d: All runs unknown (0 minutes saved out of 0) -> better=false
  const qAllUnknown = mkPast({
    n: 27,
    again: [
      { at: min(1), who: "task", n: 1, cause: "merge", from: "quest" },
      { at: min(5), who: "task", n: 2, cause: "merge", from: "quest" },
      { at: min(10), who: "task", n: 3, cause: "merge", from: "quest" },
    ],
    runs: [],
  })
  const rAllUnknown = replay([qAllUnknown])
  need(rAllUnknown.old.joins === 3 && rAllUnknown.new.joins === 1 && rAllUnknown.unknown === 3, "Expected 3 unknown joins")
  need(rAllUnknown.better === false, "0 known minutes must not claim better=true")
}

// 7. No joins at all: says there is nothing to compare and does not say "better".
{
  const qNone = mkPast({ n: 30, again: [{ at: min(5), who: "task", n: 1, cause: "fault" }] })
  const r = replay([qNone])
  need(r.quests === 0 && r.old.joins === 0 && r.new.joins === 0 && r.better === false && r.unknown === 0, `Bad empty replay: ${JSON.stringify(r)}`)
  const out = table(r)
  need(/nothing to compare/i.test(out), `Empty table must say nothing to compare: ${out}`)
  need(!/better/i.test(out), `Empty table must not say better: ${out}`)
}

// 8. CLI reads standard input (list with --workspace/--from/--to, single workspace, empty) and file argument.
{
  const ichorQuest = mkPast({
    n: 41,
    again: [
      { at: Date.parse("2026-12-25T10:00:00-03:00"), who: "task", n: 1, cause: "merge", from: "quest" }, // inside (6m)
      { at: Date.parse("2026-12-25T12:00:00-03:00"), who: "task", n: 2, cause: "merge", from: "other" }, // inside (4m)
      { at: Date.parse("2026-12-25T18:00:00-03:00"), who: "task", n: 3, cause: "merge", from: "quest" }, // after --to
    ],
    runs: [
      { who: "task", n: 1, server: "s1", started: Date.parse("2026-12-25T10:00:00-03:00"), ended: Date.parse("2026-12-25T10:06:00-03:00") },
      { who: "task", n: 2, server: "s1", started: Date.parse("2026-12-25T12:00:00-03:00"), ended: Date.parse("2026-12-25T12:04:00-03:00") },
      { who: "task", n: 3, server: "s1", started: Date.parse("2026-12-25T18:00:00-03:00"), ended: Date.parse("2026-12-25T18:20:00-03:00") },
    ],
  })
  const otherQuest = mkPast({
    n: 42,
    again: [
      { at: Date.parse("2026-12-25T11:00:00-03:00"), who: "task", n: 1, cause: "merge", from: "quest" },
    ],
    runs: [
      { who: "task", n: 1, server: "s1", started: Date.parse("2026-12-25T11:00:00-03:00"), ended: Date.parse("2026-12-25T11:50:00-03:00") },
    ],
  })

  // 8a: List of workspaces piped via stdin, filtered by --workspace, --from, --to
  const listJson = JSON.stringify([
    { project: { id: "p-ichor", name: "Ichor" }, history: mkHistory([ichorQuest]) },
    { project: { id: "p-other", name: "Other" }, history: mkHistory([otherQuest]) },
  ])
  const resList = await runCli(
    ["--workspace", "Ichor", "--from", "2026-12-25T00:00:00-03:00", "--to", "2026-12-25T17:38:44-03:00"],
    listJson,
  )
  need(resList.code === 0, `CLI stdin list failed (${resList.code}): ${resList.stderr}`)
  need(resList.stdout.includes("| Way | Joins | Minutes |"), `CLI missing header:\n${resList.stdout}`)
  need(resList.stdout.includes("| Old | 2 | 10 |"), `CLI wrong Old row:\n${resList.stdout}`)
  need(resList.stdout.includes("| New | 1 | 6 |"), `CLI wrong New row:\n${resList.stdout}`)
  need(resList.stdout.includes("| Saved | 1 (50%) | 4 (40%) |"), `CLI wrong Saved row:\n${resList.stdout}`)
  need(resList.stdout.includes("Clearly better: keep the new way."), `CLI missing verdict:\n${resList.stdout}`)

  // 8b: Single `{ project, history }` object piped via stdin
  const singleJson = JSON.stringify({ project: { id: "p-ichor", name: "Ichor" }, history: mkHistory([ichorQuest]) })
  const resSingle = await runCli([], singleJson)
  need(resSingle.code === 0, `CLI stdin single failed (${resSingle.code}): ${resSingle.stderr}`)
  need(resSingle.stdout.includes("| Old | 3 | 30 |"), `CLI single wrong Old row:\n${resSingle.stdout}`)
  need(resSingle.stdout.includes("| New | 1 | 20 |"), `CLI single wrong New row:\n${resSingle.stdout}`)
  need(resSingle.stdout.includes("Clearly better: keep the new way."), `CLI single missing verdict:\n${resSingle.stdout}`)

  // 8c: File path passed as first argument
  const tmp = mkdtempSync("/tmp/ichor-join-replay-")
  try {
    const file = join(tmp, "history.json")
    writeFileSync(file, listJson, "utf8")
    const resFile = await runCli([file, "--workspace", "Other"])
    need(resFile.code === 0, `CLI file arg failed (${resFile.code}): ${resFile.stderr}`)
    need(resFile.stdout.includes("| Old | 1 | 50 |"), `CLI file wrong Old row:\n${resFile.stdout}`)
    need(resFile.stdout.includes("| New | 1 | 50 |"), `CLI file wrong New row:\n${resFile.stdout}`)
    need(resFile.stdout.includes("Not clearly better: keep the old way."), `CLI file wrong verdict:\n${resFile.stdout}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  // 8d: CLI with no joins
  const emptyJson = JSON.stringify({ project: { id: "p-empty", name: "Empty" }, history: mkHistory([]) })
  const resEmpty = await runCli([], emptyJson)
  need(resEmpty.code === 0, `CLI empty failed (${resEmpty.code}): ${resEmpty.stderr}`)
  need(/nothing to compare/i.test(resEmpty.stdout), `CLI empty must say nothing to compare:\n${resEmpty.stdout}`)
  need(!/better/i.test(resEmpty.stdout), `CLI empty must not say better:\n${resEmpty.stdout}`)
}

console.log("All join-replay.ts checks passed.")
