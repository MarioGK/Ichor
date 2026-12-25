/**
 * Replay of 39 real Ichor quests comparing the old rule (before quest 24), quest 24, and the new rule
 * (using the real functions of src/line.ts).
 *
 * Data source: quests 1..39 of Ichor. Quest 15 comes from its branch (its plan could not be read;
 * its tasks and hard are guessed); all other quests come from their Leaders' plans.
 * Files that only one plan names are not listed individually; made-up unique names belonging to that
 * quest alone are added until each quest has its exact plan file count, because the old rules look
 * at the size of a plan.
 */
import { cleanPath, covers, sharedFiles, touches } from "../src/leaders.ts"
import { commonFiles, decideLine, MIN_RUNNING, type LineQuest } from "../src/line.ts"

const RAW_PATHS = `
src/types.ts=7/35 README.md=3/13 src/main.ts=6/32 src/quests.ts=14/34 deploy/trial.ts=13/31 src/web/chat.tsx=9/12 src/god.ts=10/14 src/web/app.tsx=9/18 src/web/style.css=4/18 src/web/questpage.tsx=2/9 src/prompts.ts=4/13 src/web/quest.tsx=4/11 src/rooms.ts=6/11 src/web/ui.tsx=7/13 src/web/settings.tsx=8/17 src/web/index.html=3/6 src/web/rail.tsx=2/6 deploy/smoke.ts=1/10 src/web/board.tsx=3/7 src/push.ts=3/7 src/web/composer.tsx=1/1 src/status.ts=1/2 src/web/live.ts=5/10 deploy/push.ts=0/7 package.json=2/3 src/t3.ts=2/4 deploy/made-up.ts src/web/promises.tsx=1/5 deploy/tests/questpage.ts=0/3 deploy/tests/board.ts=0/2 src/servers.ts=1/2 src/web/sw.js src/web/promises.css=0/3 src/web/search.tsx deploy/tests/status.ts=1/2 deploy/ichor.ts=0/2 src/auth.ts=2/3 src/care.ts=2/2 src/web/notify.tsx=0/2 src/media.ts src/history.ts src/web/tasks.tsx=0/1 src/leaders.ts=0/2 src/web/outbox.ts src/models.ts deploy/tests/history.ts src/search.ts src/web/now.css deploy/notes.ts docs/god-prompt.md=1/1 deploy/tests/god-prompt.ts=1/1 deploy/tests/same-words.ts src/secret.ts src/web/share.tsx src/going.ts src/cleanup.ts=0/1 src/web/search.css=1/1 src/web/habits.tsx src/suggest.ts src/web/history.tsx src/web/history.css=0/1 src/elastic.ts=0/1 bun.lock deploy/tests/ui-fresh.ts src/speech.ts src/web/effects src/web/effects.css=0/2 src/web/way.tsx=0/1 src/webpush.ts src/web/app.webmanifest deploy/tests.ts src/schema.ts deploy/tests/habits.ts src/web/suggestion.tsx deploy/tests/suggest.ts deploy/shots.ts src/logo.ts deploy/tests/logo.ts src/git.ts=1/1 src/web/markdown.tsx=1/1 src/ask.ts src/web/question.tsx src/store.ts=0/1 src/web/agent.tsx src/web/changes.tsx src/web/diff.tsx src/web/places.ts src/web/dictation.tsx src/web/voice.css src/web/voice/take.ts src/web/voice/keep.ts deploy/tests/media-page.ts src/web/attach.ts src/web/picture.tsx src/reply.ts src/web/reply.tsx src/web/reply.css src/catalog.ts src/model-list.ts src/web/models.tsx src/web/models.css src/web/now.tsx deploy/tests/check-prompt.ts src/web/servers.tsx=0/2 src/web/atlas/model.ts deploy/tests/atlas-model.ts src/web/atlas/map.tsx deploy/tests/atlas-page.ts src/web/proof.tsx src/web/effects/prefs.ts=0/1 src/web/effects/stage.ts=0/1 deploy/tests/samples deploy/tests/samples/hearing.wav
`.trim()

const RAW_QUESTS = `
1:1:1:2:2,35
2:4:3:66:0,2,5,8,11,12,13,14,16,18,36,42
3:5:5:20:0,2,3,5,6,7,8,9,11,12,13,14,15,18,22,36,65,66,67
4:5:4:23:0,2,3,5,6,7,8,10,11,12,13,14,16,17,18,20,22,30,35,37,42,43,52
5:3:4:22:0,1,2,6,7,8,10,12,14,17,19,20,22,23,24,31,38,53,68,69
6:6:5:23:0,1,2,3,4,6,10,11,13,14,15,24,25,27,30,32,35,37,39,42,44,54
7:2:3:13:0,1,3,4,5,9,10,11,13,25,27,32,55
8:5:4:41:0,1,2,3,4,5,6,7,8,10,12,13,14,15,16,17,18,22,24,32,33,35,37,40,44,45,46,56,57,58,59,60,70,71,72,73,74
9:2:2:17:1,7,8,9,11,13,21,26,27,28,32,33,34,41,47,67,75
10:2:4:26:0,1,2,7,8,9,11,12,13,14,16,17,18,19,22,23,31,33,39,56,59,60,76,77
11:5:5:30:0,1,2,3,4,5,6,7,8,9,10,13,14,16,17,19,22,23,48,49,50,72,78,79
12:1:3:11:0,1,2,3,4,8,9,10,21,26,28
13:1:1:8:1,5,7,14,16,18,29,59
14:5:5:33:0,1,2,3,4,5,6,8,9,10,11,12,17,18,19,21,23,25,26,30,34,35,37,40,45,48,49,50,61,80,81
15:5:4:49:0,1,2,3,4,5,6,7,8,9,11,12,13,15,19,23,24,25,27,28,29,32,41,46,47,52,55,62,78,79,82,83,84,85,86
16:1:3:15:0,1,2,4,5,6,12,14,15,16,17,25,37
17:5:5:43:0,1,2,3,4,5,6,7,8,9,10,12,13,15,16,17,19,20,21,22,23,26,27,29,31,38,43,48,49,50,58,63,73,80,81
18:3:4:22:0,1,2,6,12,52,64,87,88,89,90
19:3:3:21:0,2,5,7,15,20,27,39,64,91,92,93
20:5:4:22:0,1,2,4,5,6,11,12,15,20,22,36,43,94,95,96
21:6:5:29:0,2,3,4,5,6,9,14,19,25,30,44,58,75,97,98,99,100,101
22:1:3:5:3,4,10,41,102
23:1:3:4:3,4,10
24:1:3:11:0,1,3,4,21,26,27,28,29,34,42
25:1:3:16:0,2,3,4,6,8,9,10,11,12,17,21,25,40
26:1:3:14:3,4,17,23,24,45,51,55,70,74,77,82
27:4:4:27:0,1,2,3,4,5,6,7,8,10,13,15,17,18,19,22,46,48,49,50,71
28:4:4:27:0,1,2,3,4,9,10,11,14,17,18,20,21,26,28,29,34,36,40,45,51,54
29:1:4:29:1,5,7,8,9,11,13,14,18,20,24,31,32,33,36,47,53,56,57,60,62,66,103
30:4:4:25:0,1,3,4,6,7,10,16,19,21,23,30,31,34,38,51,61,68
31:4:4:25:0,1,2,7,8,13,18,19,23,38,104,105,106,107
32:3:4:25:0,1,3,4,6,9,10,11,15,17,21,26,28,29,41,51,54,102,108
33:2:4:14:1,2,16
34:2:4:18:1,21,24,26,28,29,34,47,101,104,105,106,107
35:6:5:53:0,1,2,3,4,7,8,9,11,13,14,15,16,19,20,21,22,30,33,38,40,57,61,63,103,109,110
36:2:4:30:0,1,2,3,5,7,8,12,15,20,24,31,39,53,62,69,91,92,93,111
37:3:4:33:0,1,2,3,4,5,6,7,9,11,12,15,16,18,19,20,41,43,83,84,85,86,94,95,96,108
38:2:4:34:0,1,2,3,5,6,9,10,12,15,20,25,39,44,46,64,87,88,89,90,97,98,99,100,112
39:2:4:16:0,1,2,5,7,14,16,33,63,76
`.trim()

export type PathStat = { path: string; conflicts?: number; merges?: number }

export const PATHS: PathStat[] = RAW_PATHS.split(/\s+/).map(entry => {
  const eq = entry.indexOf("=")
  if (eq < 0) return { path: entry }
  const path = entry.slice(0, eq)
  const [c, m] = entry.slice(eq + 1).split("/").map(Number)
  return { path, conflicts: c, merges: m }
})

const DEFAULT_CONFLICT_RATE = 144 / 404
const RATE_BY_PATH = new Map<string, number>()
for (const p of PATHS) {
  if (p.merges !== undefined && p.merges >= 4 && p.conflicts !== undefined) {
    RATE_BY_PATH.set(cleanPath(p.path), p.conflicts / p.merges)
  }
}

export type ReplayQuest = {
  n: number
  tasks: number
  hard: number
  fileCount: number
  files: string[]
  duration: number
}

export const QUESTS: ReplayQuest[] = RAW_QUESTS.split(/\r?\n/).map(line => {
  const [nStr, tasksStr, hardStr, countStr, idxStr] = line.split(":")
  const n = Number(nStr), tasks = Number(tasksStr), hard = Number(hardStr), fileCount = Number(countStr)
  const idxs = idxStr ? idxStr.split(",").map(Number) : []
  const files = idxs.map(i => {
    const entry = PATHS[i]
    if (!entry) throw new Error(`Unknown path index ${i} in quest ${n}`)
    return entry.path
  })
  for (let k = 1; files.length < fileCount; k++) files.push(`src/q${n}-only-${k}.ts`)
  return { n, tasks, hard, fileCount, files, duration: 4 + 2 * tasks }
})

const README = /(?:^|\/)readme[^/]*$/i

/** All shared paths between two plans (folder rule, deeper path), leaving README out. */
function sharedForConflict(a: readonly string[], b: readonly string[]): string[] {
  const clean = (xs: readonly string[]) => [...new Set(xs.map(cleanPath).filter(p => p && p !== "." && !README.test(p)))]
  const left = clean(a), right = clean(b)
  if (!left.length || !right.length) return []
  return [...new Set([
    ...left.filter(x => right.some(y => covers(y, x))),
    ...right.filter(y => left.some(x => x !== y && covers(x, y))),
  ])]
}

function conflictRate(path: string): number {
  return RATE_BY_PATH.get(path) ?? DEFAULT_CONFLICT_RATE
}

/** Estimated conflict probability for one join pair: low = max rate, high = 1 - prod(1 - rate). */
export function pairConflictEstimate(a: readonly string[], b: readonly string[]): { low: number; high: number } {
  const shared = sharedForConflict(a, b)
  if (!shared.length) return { low: 0, high: 0 }
  let low = 0
  let noConflict = 1
  for (const f of shared) {
    const r = conflictRate(f)
    if (r > low) low = r
    noConflict *= 1 - r
  }
  return { low, high: 1 - noConflict }
}

/**
 * Old rule (before quest 24): waits for every earlier open quest (waiting or not) when shared files
 * are at least half of the smaller plan AND (at least 3 or at least a quarter of the larger). Nothing is ignored.
 */
export function oldRuleOverlaps(a: readonly string[], b: readonly string[]): boolean {
  const clean = (xs: readonly string[]) => [...new Set(xs.map(cleanPath).filter(p => p && p !== "."))]
  const left = clean(a), right = clean(b)
  if (!left.length || !right.length) return false
  const [small, large] = left.length <= right.length ? [left, right] : [right, left]
  const inSmall = small.filter(x => large.some(y => touches(x, y)))
  const inLarge = large.filter(y => small.some(x => touches(x, y)))
  return inSmall.length * 2 >= small.length && (inLarge.length >= 3 || inLarge.length * 4 >= large.length)
}

/**
 * Quest 24 rule: waits for every earlier open quest (waiting or not) when sharedFiles() says much;
 * one-task hard-1 quests do not wait.
 */
export function quest24Waits(q: ReplayQuest, earlier: ReplayQuest): boolean {
  if (q.tasks === 1 && q.hard === 1) return false
  return sharedFiles(q.files, earlier.files).much
}

export type RuleKind = "old" | "q24" | "new"

export type ReplayResult = {
  label: string
  rule: RuleKind
  places: number | null
  arrivalStep: number
  startAtOnce: number
  most: number
  average: number
  doneAt: number
  joins: number
  conflictLow: number
  conflictHigh: number
  leftWaiting: number
}

type SimState = {
  q: ReplayQuest
  arrivedAt: number
  state: "unarrived" | "waiting" | "running" | "delivered"
  startedAt?: number
  endsAt?: number
}

function toLineQuest(s: SimState): LineQuest {
  return {
    id: `q-${s.q.n}`,
    n: s.q.n,
    project: "ichor",
    state: s.state === "delivered" ? "delivered" : "working",
    at: s.arrivedAt * 60_000,
    ready: s.arrivedAt * 60_000,
    ended: s.state === "delivered" ? (s.endsAt ?? 0) * 60_000 : undefined,
    files: s.q.files,
    tasks: s.q.tasks,
    hard: s.q.hard,
    begun: s.state === "running" || s.state === "delivered",
    liveAgent: s.state === "running",
  }
}

export function simulate(opts: {
  label: string
  rule: RuleKind
  places: number | null
  arrivalStep: number
  quests?: readonly ReplayQuest[]
}): ReplayResult {
  const list = opts.quests ?? QUESTS
  const states: SimState[] = list.map((q, idx) => ({
    q,
    arrivedAt: idx * opts.arrivalStep,
    state: idx * opts.arrivalStep === 0 ? "waiting" : "unarrived",
  }))

  let t = 0
  let startAtOnce = 0
  let most = 0
  let activeQuestUnits = 0
  let joins = 0
  let conflictLow = 0
  let conflictHigh = 0

  const admitAt = (now: number) => {
    const waiting = states.filter(s => s.state === "waiting")
    if (!waiting.length) return
    if (opts.rule === "old" || opts.rule === "q24") {
      const open = states.filter(s => s.state === "waiting" || s.state === "running")
      for (const s of waiting) {
        const earlier = open.filter(o => o.q.n < s.q.n)
        const blocked = opts.rule === "old"
          ? earlier.some(o => oldRuleOverlaps(s.q.files, o.q.files))
          : earlier.some(o => quest24Waits(s.q, o.q))
        if (!blocked) {
          s.state = "running"
          s.startedAt = now
          s.endsAt = now + s.q.duration
        }
      }
      return
    }
    // New rule: use the REAL decideLine() function of src/line.ts.
    const allLine = states.filter(s => s.state !== "unarrived").map(toLineQuest)
    const runningNow = states.filter(s => s.state === "running").length
    const limit = opts.places ?? Infinity
    const fit = limit <= MIN_RUNNING ? 0 : Math.max(0, (limit - runningNow) * 2)
    const byId = new Map(states.map(s => [`q-${s.q.n}`, s]))
    for (const d of decideLine(allLine, { now: now * 60_000, agentsFit: () => fit })) {
      if (d.action !== "admit") continue
      const s = byId.get(d.id)!
      s.state = "running"
      s.startedAt = now
      s.endsAt = now + s.q.duration
    }
  }

  admitAt(0)
  startAtOnce = states.filter(s => s.state === "running").length

  const MAX_STEPS = 10_000
  for (let guard = 0; guard < MAX_STEPS; guard++) {
    const runningNow = states.filter(s => s.state === "running")
    if (runningNow.length > most) most = runningNow.length

    const nextFinish = runningNow.length ? Math.min(...runningNow.map(s => s.endsAt!)) : Infinity
    const unarrived = states.filter(s => s.state === "unarrived")
    const nextArrival = unarrived.length ? Math.min(...unarrived.map(s => s.arrivedAt)) : Infinity
    const nextT = Math.min(nextFinish, nextArrival)
    if (!Number.isFinite(nextT)) break

    activeQuestUnits += runningNow.length * (nextT - t)
    t = nextT

    // Land quests finishing at t, in quest-number order; each landing quest joins against others still at work.
    const finishing = states.filter(s => s.state === "running" && s.endsAt === t).sort((a, b) => a.q.n - b.q.n)
    for (const done of finishing) {
      done.state = "delivered"
      const othersAtWork = states.filter(s => s.state === "running")
      for (const other of othersAtWork) {
        joins++
        const est = pairConflictEstimate(done.q.files, other.q.files)
        conflictLow += est.low
        conflictHigh += est.high
      }
    }

    for (const s of states) if (s.state === "unarrived" && s.arrivedAt <= t) s.state = "waiting"
    admitAt(t)
  }

  const leftWaiting = states.filter(s => s.state !== "delivered").length
  return {
    label: opts.label,
    rule: opts.rule,
    places: opts.places,
    arrivalStep: opts.arrivalStep,
    startAtOnce,
    most,
    average: t > 0 ? activeQuestUnits / t : 0,
    doneAt: t,
    joins,
    conflictLow,
    conflictHigh,
    leftWaiting,
  }
}

export function runReplay() {
  const runs = (arrivalStep: number): ReplayResult[] => [
    simulate({ label: "old rule (before q24)", rule: "old", places: null, arrivalStep }),
    simulate({ label: "quest 24", rule: "q24", places: null, arrivalStep }),
    simulate({ label: "new rule (6 places)", rule: "new", places: 6, arrivalStep }),
    simulate({ label: "new rule (12 places)", rule: "new", places: 12, arrivalStep }),
  ]
  const allAtOnce = runs(0)
  const everyTwo = runs(2)
  const common = [...commonFiles(
    QUESTS.map(q => ({ project: "ichor", state: "working" as const, files: q.files, at: 0, n: q.n })),
    "ichor",
  )].sort()
  return { allAtOnce, everyTwo, common }
}

export function formatReplay(data = runReplay()): string {
  const pad = (s: string, w: number) => s.padEnd(w)
  const rpad = (s: string, w: number) => s.padStart(w)
  const renderTable = (title: string, rows: ReplayResult[]) => {
    const header = `${pad("Rule", 24)} ${rpad("Start", 5)} ${rpad("Most", 5)} ${rpad("Avg", 5)} ${rpad("Done", 5)} ${rpad("Joins", 6)} ${rpad("Est. conflicts (low-high)", 26)}`
    const sep = "-".repeat(header.length)
    const lines = rows.map(r =>
      `${pad(r.label, 24)} ${rpad(String(r.startAtOnce), 5)} ${rpad(String(r.most), 5)} ${rpad(r.average.toFixed(1), 5)} ${rpad(String(r.doneAt), 5)} ${rpad(String(r.joins), 6)} ${rpad(`${r.conflictLow.toFixed(1)} - ${r.conflictHigh.toFixed(1)}`, 26)}`,
    )
    return [title, header, sep, ...lines].join("\n")
  }
  return [
    `Common files found by counting across all 39 quests (${data.common.length}): ${data.common.join(", ")}`,
    "",
    renderTable("All 39 quests open at once (duration = 4 + 2*tasks):", data.allAtOnce),
    "",
    renderTable("New quest arriving every 2 units (duration = 4 + 2*tasks):", data.everyTwo),
    "",
    "Note: Joins with conflicts are an estimate (per-path measured conflict rate where merges >= 4, else 144/404; README left out).",
    "Checked against reality: this estimator gives 43 to 62 conflicts for those 154 real merges, where 51 really had conflicts.",
    "Rule E (keeping pairs apart after two consecutive real conflicts in the same file) is not applied in this deterministic replay.",
  ].join("\n")
}

if (import.meta.main) {
  console.log(formatReplay())
}
