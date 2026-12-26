/**
 * Checks for src/history.ts, GET /api/history, and `bun deploy/ichor.ts history`:
 * full events, no events, half events, legacy cause inference, paused in the middle, still running,
 * a limit, parallel building+repairing, comparisons (10 vs 10, 10 vs 3, none), and live API/CLI output.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { freePort } from "../side.ts"
import { bar, causeWords, history, inferCause, partialNote, PARTS, partMarks, partWords, past, tell, type Part } from "../../src/history.ts"
import type { Happened, Quest, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function near(actual: number, expected: number, what: string, eps = 1e-6) {
  if (Math.abs(actual - expected) > eps) throw new Error(`${what}: expected ${expected}, got ${actual}`)
}

function sumParts(parts: Record<Part, number>) {
  return PARTS.reduce((acc, p) => acc + parts[p], 0)
}

const M = 60_000
const T0 = Date.parse("2026-06-01T10:00:00Z")
const min = (n: number) => T0 + n * M

function mkQuest(over: Partial<Quest> & { id: string; n: number }): Quest {
  return {
    project: "p1",
    title: `Quest ${over.n}`,
    goal: `Goal ${over.n}`,
    state: "delivered",
    round: 1,
    at: min(0),
    ended: min(30),
    ...over,
  }
}

function mkTask(over: Partial<Task> & { id: string; quest: string; n: number }): Task {
  return {
    title: `Task ${over.n}`,
    brief: `Do task ${over.n}`,
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
    ...over,
  }
}

// 1. Full events: planning, owner(asking), quest wait, room wait, building, fault again,
//    repairing (second try), judging, merge back, repair task, judging, owner(push?), live.
{
  const events: Happened[] = [
    { at: min(0), what: "posted" },
    { at: min(0), what: "taken", who: "hero-1" },
    { at: min(0), what: "leader", who: "hero-1", server: "gamma", model: "claude/opus:high" },
    { at: min(5), what: "planned" }, // 5m planning; next is go -> asking
    { at: min(9), what: "go" }, // 4m owner (asking)
    { at: min(9), what: "waits", cause: "quest", why: "After quest 1: both change src/a.ts." },
    { at: min(15), what: "on" }, // 6m quest wait
    { at: min(15), what: "waits", cause: "room", why: "All servers are full." },
    { at: min(18), what: "on" }, // 3m room wait
    { at: min(18), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
    { at: min(26), what: "check", n: 1, server: "delta", model: "claude/haiku:low" },
    { at: min(28), what: "again", n: 1, server: "delta", model: "claude/haiku:low", cause: "fault", why: "Test failed: 41 != 42" }, // 10m building
    { at: min(28), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
    { at: min(32), what: "check", n: 1, server: "delta", model: "claude/haiku:low" },
    { at: min(34), what: "done", n: 1, server: "gamma" }, // 6m repairing (second try)
    { at: min(34), what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
    { at: min(39), what: "back", n: 1, server: "delta", model: "claude/opus:high", cause: "merge", why: "The branch no longer merges." }, // 5m judging
    { at: min(39), what: "begun", n: 2, server: "gamma", model: "claude/sonnet:medium" },
    { at: min(43), what: "done", n: 2, server: "gamma" }, // 4m repairing (repair task)
    { at: min(43), what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
    { at: min(47), what: "passed", n: 1, server: "delta", model: "claude/opus:high" }, // 4m judging
    // 3m owner (push?)
    { at: min(50), what: "pushing" },
    { at: min(52), what: "delivered" }, // 2m live
  ]
  const q = mkQuest({ id: "q-full", n: 10, title: "Full event quest", at: min(0), ended: min(52), round: 1, merges: 1, events })
  const tasks: Task[] = [
    mkTask({ id: "q-full-1", quest: "q-full", n: 1, role: "builder", tries: 2 }),
    mkTask({ id: "q-full-2", quest: "q-full", n: 2, role: "repair", tries: 1 }),
  ]
  const res = past(q, tasks)
  near(res.minutes, 52, "full minutes")
  near(sumParts(res.parts), res.minutes, "full parts sum")
  near(res.parts.planning, 5, "full planning")
  near(res.parts.owner, 7, "full owner (4 asking + 3 push?)")
  near(res.parts.quest, 6, "full quest wait")
  near(res.parts.room, 3, "full room wait")
  near(res.parts.building, 10, "full building")
  near(res.parts.repairing, 10, "full repairing (6 second try + 4 repair task)")
  near(res.parts.judging, 9, "full judging (5 + 4)")
  near(res.parts.live, 2, "full live")
  near(res.parts.other, 0, "full other")
  near(res.parts.unknown, 0, "full unknown")
  need(res.rounds === 1 && res.merges === 1, `Unexpected rounds/merges: ${res.rounds}/${res.merges}`)
  need(res.again.length === 2, `Expected 2 again entries, got ${res.again.length}`)
  need(res.again[0]!.cause === "fault" && res.again[0]!.who === "task" && res.again[0]!.n === 1, `Bad again[0]: ${JSON.stringify(res.again[0])}`)
  need(res.again[1]!.cause === "merge" && res.again[1]!.who === "judge", `Bad again[1]: ${JSON.stringify(res.again[1])}`)
  need(res.runs.length === 8, `Expected 8 runs (leader, 3 task, 2 check, 2 judge), got ${res.runs.length}`)
  need(res.runs.every(r => !!r.server && !!r.model && r.ended !== undefined), "Every finished run must carry server, model and ended.")
}

// 2. No events (old quests 1-6): uses run timestamps and puts all gaps into 'unknown'.
{
  const q = mkQuest({
    id: "q-old",
    n: 2,
    title: "Legacy quest without events",
    at: min(0),
    ended: min(40),
    leader: { server: "gamma", thread: "tl", link: "", model: "claude/opus:high", started: min(2), ended: min(8) },
    judge: { server: "delta", thread: "tj", link: "", model: "claude/opus:high", started: min(30), ended: min(35) },
  })
  const tasks: Task[] = [
    mkTask({
      id: "q-old-1",
      quest: "q-old",
      n: 1,
      run: { server: "gamma", thread: "t1", link: "", model: "claude/sonnet:medium", started: min(12), ended: min(24) },
    }),
  ]
  const res = past(q, tasks)
  near(res.minutes, 40, "old minutes")
  near(sumParts(res.parts), 40, "old parts sum")
  near(res.parts.planning, 6, "old planning")
  near(res.parts.building, 12, "old building")
  near(res.parts.judging, 5, "old judging")
  near(res.parts.unknown, 17, "old unknown (2 + 4 + 6 + 5)")
  near(res.parts.room + res.parts.quest + res.parts.owner + res.parts.other, 0, "old quest must not invent waits")
  need(res.runs.length === 3, `Expected 3 runs from docs, got ${res.runs.length}`)
  const txt = tell(history([q], tasks, "p1"))
  need(txt.includes(partWords.unknown) && txt.includes("?"), `tell() for old quest must show Not known and ?: ${txt}`)
  need(res.partial === true, "old quest without events must have partial: true")
  need(txt.includes(partialNote), `tell() for old quest must say early steps were not written down: ${txt}`)
}

// 3. Half events: events only cover the second half; first half comes from doc runs + unknown.
{
  const q = mkQuest({
    id: "q-half",
    n: 5,
    title: "Half event quest",
    at: min(0),
    ended: min(30),
    leader: { server: "gamma", thread: "tl", link: "", model: "claude/opus:high", started: min(2), ended: min(8) },
    events: [
      { at: min(20), what: "done", n: 1, server: "gamma" },
      { at: min(22), what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
      { at: min(28), what: "passed", n: 1, server: "delta", model: "claude/opus:high" },
      { at: min(28), what: "pushing" },
      { at: min(30), what: "delivered" },
    ],
  })
  const tasks: Task[] = [
    mkTask({
      id: "q-half-1",
      quest: "q-half",
      n: 1,
      run: { server: "gamma", thread: "t1", link: "", model: "claude/sonnet:medium", started: min(10), ended: min(20) },
    }),
  ]
  const res = past(q, tasks)
  near(res.minutes, 30, "half minutes")
  near(sumParts(res.parts), 30, "half parts sum")
  near(res.parts.planning, 6, "half planning")
  near(res.parts.building, 10, "half building")
  near(res.parts.judging, 6, "half judging")
  near(res.parts.live, 2, "half live")
  near(res.parts.unknown, 6, "half unknown (2 + 2 + 2)")
  need(res.runs.length === 3, `Expected 3 runs (doc leader, doc task, event judge), got ${res.runs.length}`)
  need(res.partial === true, "half-event quest not starting with posted must have partial: true")
  const halfTxt = tell(history([q], tasks, "p1"))
  need(halfTxt.includes(partialNote), `tell() for half-event quest must note missing early steps: ${halfTxt}`)
}

// 4. Legacy `again` and `back` events without `cause` infer from fixed quests.ts sentences.
{
  const q = mkQuest({
    id: "q-legacy-causes",
    n: 6,
    at: min(0),
    ended: min(20),
    events: [
      { at: min(0), what: "posted" },
      { at: min(1), what: "again", n: 1, why: "Your branch does not merge with origin/ichor/q6." },
      { at: min(2), what: "back", n: 1, why: "The branch origin/ichor/q6 no longer merges with origin/main." },
      { at: min(3), what: "again", n: 1, why: "gamma did not answer for three minutes." },
      { at: min(4), what: "again", n: 1, why: "It ended without a result." },
      { at: min(5), what: "again", n: 1, why: "A check did not pass: npm test failed." },
      { at: min(20), what: "delivered" },
    ],
  })
  const res = past(q, [])
  need(res.again.map(a => a.cause).join(",") === "merge,merge,server,answer,fault", `Wrong inferred causes: ${res.again.map(a => a.cause)}`)
  need(inferCause({ at: min(1), what: "again", why: "The branch moved on." }) === "merge", "exported inferCause merge")
  need(inferCause({ at: min(1), what: "again", cause: "limit" }) === "limit", "exported inferCause explicit")
}

// 4b. New "preparing" ("Getting ready") part after "step" events, with its own mark; parts still add up.
{
  const events: Happened[] = [
    { at: min(0), what: "posted" },
    { at: min(0), what: "step", step: "branch" },
    { at: min(2), what: "leader", who: "h1", server: "gamma", model: "m" }, // 2m preparing
    { at: min(6), what: "planned" }, // 4m planning
    { at: min(6), what: "step", step: "start" },
    { at: min(7), what: "waits", cause: "room", why: "All servers are full." }, // 1m preparing
    { at: min(10), what: "on" }, // 3m room wait (overrides preparing)
    { at: min(11), what: "begun", n: 1, server: "gamma", model: "m" }, // 1m preparing after wait ends
    { at: min(19), what: "done", n: 1, server: "gamma" }, // 8m building
    { at: min(19), what: "step", step: "join" },
    { at: min(21), what: "judge", n: 1, server: "delta", model: "m" }, // 2m preparing
    { at: min(25), what: "passed", n: 1, server: "delta", model: "m" }, // 4m judging
    { at: min(25), what: "pushing" },
    { at: min(25), what: "step", step: "send" },
    { at: min(27), what: "delivered" }, // 2m live (live overrides preparing)
  ]
  const q = mkQuest({ id: "q-prep", n: 24, title: "Preparing step timing", at: min(0), ended: min(27), events })
  const res = past(q, [mkTask({ id: "q-prep-1", quest: "q-prep", n: 1 })])
  near(res.minutes, 27, "preparing minutes")
  near(sumParts(res.parts), 27, "preparing parts sum")
  near(res.parts.preparing, 6, "preparing total (2 + 1 + 1 + 2)")
  near(res.parts.planning, 4, "preparing planning")
  near(res.parts.room, 3, "preparing room wait")
  near(res.parts.building, 8, "preparing building")
  near(res.parts.judging, 4, "preparing judging")
  near(res.parts.live, 2, "preparing live")
  near(res.parts.unknown, 0, "preparing unknown = 0")
  need(res.partial === undefined, "quest starting with posted must not be partial")
  need(partWords.preparing === "Getting ready", "preparing label")
  need(new Set(PARTS.map(p => partMarks[p])).size === PARTS.length, "every part must have its own unique mark")
  const txt = tell(history([q], [], "p1"))
  need(txt.includes("Getting ready") && txt.includes(partMarks.preparing), `tell() must show Getting ready and its mark:\n${txt}`)
  need(!txt.includes(partialNote), `tell() must not show partial note when first event is posted:\n${txt}`)
}

// 5. Paused in the middle: pause overrides running task, and a task finishing during pause stays done after resume.
{
  const q = mkQuest({
    id: "q-paused",
    n: 7,
    at: min(0),
    ended: min(30),
    events: [
      { at: min(0), what: "posted" },
      { at: min(0), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
      { at: min(5), what: "paused" }, // 5m building
      { at: min(15), what: "resumed" }, // 10m owner (paused while task 1 ran)
      { at: min(20), what: "done", n: 1, server: "gamma" }, // 5m building
      { at: min(20), what: "begun", n: 2, server: "gamma", model: "claude/sonnet:medium" },
      { at: min(22), what: "paused" }, // 2m building
      { at: min(24), what: "done", n: 2, server: "gamma" }, // finished while paused
      { at: min(26), what: "resumed" }, // 4m owner (22..26)
      { at: min(26), what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
      { at: min(30), what: "passed", n: 1, server: "delta", model: "claude/opus:high" },
      { at: min(30), what: "delivered" }, // 4m judging
    ],
  })
  const res = past(q, [
    mkTask({ id: "q-paused-1", quest: "q-paused", n: 1 }),
    mkTask({ id: "q-paused-2", quest: "q-paused", n: 2 }),
  ])
  near(res.minutes, 30, "paused minutes")
  near(sumParts(res.parts), 30, "paused parts sum")
  near(res.parts.building, 12, "paused building (5 + 5 + 2)")
  near(res.parts.owner, 14, "paused owner (10 + 4)")
  near(res.parts.judging, 4, "paused judging")
}

// 6. Still running: uses `now`, open run has no `ended`, excluded from `history()`.
{
  const q = mkQuest({
    id: "q-run",
    n: 8,
    state: "working",
    at: min(0),
    ended: undefined,
    events: [
      { at: min(0), what: "posted" },
      { at: min(0), what: "leader", who: "h1", server: "gamma", model: "claude/opus:high" },
      { at: min(4), what: "planned" },
      { at: min(4), what: "begun", n: 1, server: "delta", model: "claude/sonnet:medium" },
    ],
  })
  const res = past(q, [mkTask({ id: "q-run-1", quest: "q-run", n: 1, state: "running" })], min(25))
  near(res.minutes, 25, "running minutes")
  near(sumParts(res.parts), 25, "running parts sum")
  near(res.parts.planning, 4, "running planning")
  near(res.parts.building, 21, "running building")
  need(res.ended === undefined, "running quest must not invent ended")
  need(res.runs[1]?.ended === undefined, "open run must have ended undefined")
  const h = history([q], [], "p1", min(25))
  need(h.quests.length === 0, "history() must exclude still-running quests")
}

// 7. A limit: lost(limit) + waits(limit) -> other + fallback model continues as building (not repairing).
{
  const q = mkQuest({
    id: "q-limit",
    n: 9,
    at: min(0),
    ended: min(25),
    events: [
      { at: min(0), what: "posted" },
      { at: min(0), what: "begun", n: 1, server: "gamma", model: "claude/opus:medium" },
      { at: min(5), what: "lost", who: "task", n: 1, server: "gamma", model: "claude/opus:medium", cause: "limit", why: "The model claude/opus:medium has reached its limit." },
      { at: min(5), what: "waits", cause: "limit", why: "Every allowed model has reached its limit." },
      { at: min(12), what: "on" }, // 7m other (limit)
      { at: min(12), what: "waits", cause: "git", why: "Git waits: busy" },
      { at: min(14), what: "on" }, // 2m other (git)
      { at: min(14), what: "begun", n: 1, server: "delta", model: "claude/sonnet:medium" },
      { at: min(25), what: "done", n: 1, server: "delta" }, // 11m building (not repairing!)
      { at: min(25), what: "delivered" },
    ],
  })
  const res = past(q, [mkTask({ id: "q-limit-1", quest: "q-limit", n: 1, tries: 1 })])
  near(sumParts(res.parts), 25, "limit parts sum")
  near(res.parts.building, 16, "limit building (5 + 11)")
  near(res.parts.repairing, 0, "limit retry is not repairing")
  near(res.parts.other, 9, "limit + git waits go to other (7 + 2)")
  need(res.again.length === 1 && res.again[0]!.cause === "limit" && res.again[0]!.model === "claude/opus:medium", `Bad limit again: ${JSON.stringify(res.again)}`)
  need(res.runs.length === 2 && res.runs[0]!.model === "claude/opus:medium" && res.runs[1]!.model === "claude/sonnet:medium", "Both models must appear in runs")
}

// 8. Parallel tasks: building takes precedence while a first-try task runs alongside a repair task;
//    once only the repair task runs, part becomes repairing.
{
  const q = mkQuest({
    id: "q-par",
    n: 11,
    at: min(0),
    ended: min(20),
    events: [
      { at: min(0), what: "posted" },
      { at: min(0), what: "begun", n: 1, server: "gamma", model: "m" },
      { at: min(2), what: "begun", n: 2, server: "delta", model: "m" }, // task 2 is role=repair
      { at: min(10), what: "done", n: 1, server: "gamma" }, // 0..10 building
      { at: min(20), what: "done", n: 2, server: "delta" }, // 10..20 repairing
      { at: min(20), what: "delivered" },
    ],
  })
  const res = past(q, [
    mkTask({ id: "q-par-1", quest: "q-par", n: 1, role: "builder" }),
    mkTask({ id: "q-par-2", quest: "q-par", n: 2, role: "repair" }),
  ])
  near(res.parts.building, 10, "parallel building")
  near(res.parts.repairing, 10, "parallel repairing")
}

// 9. Comparisons: 10 against 10, 10 against 3, and against none (both 0 and 5 quests).
{
  const makeFinished = (count: number, minutesFor: (idx: number) => number, causeFor?: (idx: number) => "fault" | "merge" | undefined): Quest[] =>
    Array.from({ length: count }, (_, idx) => {
      const n = idx + 1
      const dur = minutesFor(idx)
      const base = T0 + idx * 1000 * M
      const cause = causeFor?.(idx)
      const events: Happened[] = [
        { at: base, what: "posted" },
        { at: base, what: "begun", n: 1, server: "gamma", model: "m" },
        ...(cause ? [{ at: base + Math.floor(dur / 2) * M, what: "again" as const, n: 1, server: "gamma", model: "m", cause, why: `Issue ${n}` }] : []),
        ...(cause ? [{ at: base + Math.floor(dur / 2) * M, what: "begun" as const, n: 1, server: "gamma", model: "m" }] : []),
        { at: base + dur * M, what: "done", n: 1, server: "gamma" },
        { at: base + dur * M, what: "delivered" },
      ]
      return mkQuest({ id: `cmp-${count}-${n}`, n, title: `Quest ${n}`, at: base, ended: base + dur * M, events })
    })

  // 10 vs 10 (older 10: median 63m with outlier 300m; newer 10: median 41m with outlier 200m)
  const older10 = [55, 58, 60, 61, 62, 64, 65, 66, 70, 300] // median = (62+64)/2 = 63
  const newer10 = [35, 37, 39, 40, 40, 42, 43, 45, 48, 200] // median = (40+42)/2 = 41
  const qs20 = makeFinished(20, i => (i < 10 ? older10[i]! : newer10[i - 10]!), i => (i % 4 === 0 ? "fault" : i % 5 === 0 ? "merge" : undefined))
  const h20 = history(qs20, [], "p1")
  need(h20.quests.length === 20 && h20.quests[0]!.n === 20 && h20.quests[19]!.n === 1, "history must be newest first")
  need(h20.last?.count === 10 && h20.before?.count === 10, "10 vs 10 counts mismatch")
  near(h20.last.medianMinutes, 41, "10 vs 10 last median")
  near(h20.before.medianMinutes, 63, "10 vs 10 before median")
  const joined20 = h20.changes.join(" ")
  need(joined20.includes("10") && joined20.includes("41 minutes") && joined20.includes("63 minutes"), `Bad 10 vs 10 changes: ${joined20}`)
  need(h20.reasons.length === 2 && h20.reasons[0]!.cause === "fault", `Bad reasons: ${JSON.stringify(h20.reasons)}`)

  // 10 vs 3
  const qs13 = makeFinished(13, i => (i < 3 ? 60 : 30))
  const h13 = history(qs13, [], "p1")
  need(h13.last?.count === 10 && h13.before?.count === 3, "10 vs 3 counts mismatch")
  near(h13.last.medianMinutes, 30, "10 vs 3 last median")
  near(h13.before.medianMinutes, 60, "10 vs 3 before median")
  need(h13.changes.join(" ").includes("last 10 quests with the 3 before"), `10 vs 3 must say how many were compared: ${h13.changes.join(" ")}`)

  // Against none (5 quests and 0 quests)
  const h5 = history(makeFinished(5, () => 20), [], "p1")
  need(h5.last?.count === 5 && h5.before === null, "5 quests must have before === null")
  need(/nothing earlier to compare/i.test(h5.changes.join(" ")), `5 quests changes wrong: ${h5.changes.join(" ")}`)

  const h0 = history([], [], "p1")
  need(h0.last === null && h0.before === null && h0.quests.length === 0, "0 quests must have null summaries")
  need(/nothing to compare/i.test(h0.changes.join(" ")), `0 quests changes wrong: ${h0.changes.join(" ")}`)

  // Bar length invariant & tell() check
  need(bar(h20.quests[0]!.parts, 20).length === 20, "bar width must be exact")
  const text = tell(h20)
  need(text.includes("Q20") && text.includes("Legend:") && text.includes(causeWords.fault) && text.includes("41 minutes"), `tell() missing sections:\n${text}`)
}

// 9b. Main moved on during pushing: both explicit `again` (who='judge', cause='merge') and legacy `pushing` -> `judge`.
{
  // New quest with explicit `again` event on `@moved`
  const qNew = mkQuest({
    id: "q-moved-new",
    n: 21,
    title: "Main moved on (new event)",
    at: min(0),
    ended: min(26),
    round: 1,
    events: [
      { at: min(0), what: "posted" },
      { at: min(0), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
      { at: min(10), what: "done", n: 1, server: "gamma" }, // 10m building
      { at: min(10), what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
      { at: min(14), what: "passed", n: 1, server: "delta", model: "claude/opus:high" }, // 4m judging
      { at: min(14), what: "pushing" },
      { at: min(15), what: "again", who: "judge", cause: "merge", why: "main moved on, so it is judged once more." },
      { at: min(15), what: "waits", cause: "room", why: "All servers are full." },
      { at: min(17), what: "on" }, // 2m room wait
      { at: min(18), what: "judge", n: 1, server: "gamma", model: "claude/opus:high" }, // 14..15 + 17..18 = 2m NOT live!
      { at: min(23), what: "passed", n: 1, server: "gamma", model: "claude/opus:high" }, // 5m judging
      { at: min(23), what: "pushing" },
      { at: min(26), what: "delivered" }, // 3m live
    ],
  })
  const pNew = past(qNew, [mkTask({ id: "q-moved-new-1", quest: "q-moved-new", n: 1 })])
  near(pNew.minutes, 26, "moved-new minutes")
  near(sumParts(pNew.parts), 26, "moved-new parts sum")
  near(pNew.parts.building, 10, "moved-new building")
  near(pNew.parts.judging, 9, "moved-new judging (4 + 5)")
  near(pNew.parts.room, 2, "moved-new room wait")
  near(pNew.parts.live, 3, "moved-new live (only final push, not wait before re-judge)")
  near(pNew.parts.unknown, 2, "moved-new gap before re-judge is unknown, not live")
  need(pNew.rounds === 1, `moved-new must stay at 1 round, got ${pNew.rounds}`)
  need(pNew.merges === 1, `moved-new must count 1 merge, got ${pNew.merges}`)
  need(pNew.again.length === 1 && pNew.again[0]!.who === "judge" && pNew.again[0]!.cause === "merge" && pNew.again[0]!.why?.includes("main moved on"),
    `moved-new again wrong: ${JSON.stringify(pNew.again)}`)
  need(pNew.runs.filter(r => r.who === "judge").length === 2, `moved-new must record 2 judge runs, got ${pNew.runs.filter(r => r.who === "judge").length}`)

  // Older quest without `again` event: `pushing` followed by `judge` (with gap + wait in between).
  const qOld = mkQuest({
    id: "q-moved-old",
    n: 22,
    title: "Main moved on (older quest)",
    at: min(100),
    ended: min(124),
    round: 1,
    events: [
      { at: min(100), what: "posted" },
      { at: min(100), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
      { at: min(108), what: "done", n: 1, server: "gamma" }, // 8m building
      { at: min(108), what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
      { at: min(112), what: "passed", n: 1, server: "delta", model: "claude/opus:high" }, // 4m judging
      { at: min(112), what: "pushing" },
      { at: min(113), what: "waits", cause: "room", why: "All servers are full." },
      { at: min(115), what: "on" }, // 2m room wait
      { at: min(117), what: "judge", n: 1, server: "gamma", model: "claude/opus:high" }, // 112..113 + 115..117 = 3m NOT live!
      { at: min(122), what: "passed", n: 1, server: "gamma", model: "claude/opus:high" }, // 5m judging
      { at: min(122), what: "pushing" },
      { at: min(124), what: "delivered" }, // 2m live
    ],
  })
  const pOld = past(qOld, [mkTask({ id: "q-moved-old-1", quest: "q-moved-old", n: 1 })])
  near(pOld.minutes, 24, "moved-old minutes")
  near(sumParts(pOld.parts), 24, "moved-old parts sum")
  near(pOld.parts.building, 8, "moved-old building")
  near(pOld.parts.judging, 9, "moved-old judging (4 + 5)")
  near(pOld.parts.room, 2, "moved-old room wait")
  near(pOld.parts.live, 2, "moved-old live (only final push, not wait before re-judge)")
  near(pOld.parts.unknown, 3, "moved-old gap before re-judge is unknown, not live")
  need(pOld.rounds === 1, `moved-old must stay at 1 round, got ${pOld.rounds}`)
  need(pOld.merges === 1, `moved-old must count 1 merge, got ${pOld.merges}`)
  need(pOld.again.length === 1 && pOld.again[0]!.who === "judge" && pOld.again[0]!.cause === "merge",
    `moved-old again wrong: ${JSON.stringify(pOld.again)}`)

  // History reasons & comparison include both new and old moved-on re-judges.
  const olderClean = Array.from({ length: 10 }, (_, idx) => {
    const base = min(1000 + idx * 100)
    return mkQuest({
      id: `q-clean-${idx}`, n: idx + 1, at: base, ended: base + 10 * M,
      events: [{ at: base, what: "posted" }, { at: base, what: "begun", n: 1, server: "gamma", model: "m" }, { at: base + 10 * M, what: "delivered" }],
    })
  })
  const newerWithMoved = [
    ...Array.from({ length: 8 }, (_, idx) => {
      const base = min(3000 + idx * 100)
      return mkQuest({
        id: `q-newer-${idx}`, n: 11 + idx, at: base, ended: base + 10 * M,
        events: [{ at: base, what: "posted" }, { at: base, what: "begun", n: 1, server: "gamma", model: "m" }, { at: base + 10 * M, what: "delivered" }],
      })
    }),
    { ...qNew, at: min(4000), ended: min(4026), events: qNew.events!.map(e => ({ ...e, at: e.at + 4000 * M })) },
    { ...qOld, at: min(4100), ended: min(4124), events: qOld.events!.map(e => ({ ...e, at: e.at + 4000 * M })) },
  ]
  const hMoved = history([...olderClean, ...newerWithMoved], [], "p1")
  need(hMoved.reasons.length === 1 && hMoved.reasons[0]!.cause === "merge" && hMoved.reasons[0]!.count === 2, `Expected merge reason count 2, got ${JSON.stringify(hMoved.reasons)}`)
  need(hMoved.last?.again === 2 && hMoved.last?.merges === 2 && hMoved.last?.byCause.merge === 2, `Expected last summary to count both moved-on merges: ${JSON.stringify(hMoved.last)}`)
  need(hMoved.before?.again === 0 && hMoved.changes.some(c => c.includes("0.2 per quest now, 0 before")), `Comparison must reflect moved-on retries: ${JSON.stringify(hMoved.changes)}`)

  // Control: pushing -> stuck -> resumed -> judge must NOT fabricate a moved-on merge retry.
  const qStuckPush = mkQuest({
    id: "q-stuck-push",
    n: 23,
    at: min(0),
    ended: min(20),
    events: [
      { at: min(0), what: "posted" },
      { at: min(0), what: "judge", n: 1, server: "delta", model: "m" },
      { at: min(4), what: "passed", n: 1, server: "delta", model: "m" },
      { at: min(4), what: "pushing" },
      { at: min(8), what: "stuck", why: "Push failed: network error" }, // 4m live
      { at: min(12), what: "resumed" }, // 4m owner (stuck)
      { at: min(12), what: "judge", n: 1, server: "delta", model: "m" },
      { at: min(18), what: "passed", n: 1, server: "delta", model: "m" }, // 6m judging
      { at: min(18), what: "pushing" },
      { at: min(20), what: "delivered" }, // 2m live
    ],
  })
  const pStuck = past(qStuckPush, [])
  need(pStuck.again.length === 0 && pStuck.merges === 0, `pushing->stuck->resumed->judge must not count as merge: ${JSON.stringify(pStuck.again)}`)
  near(pStuck.parts.live, 6, "stuck-push live (4 + 2)")
  near(pStuck.parts.owner, 4, "stuck-push owner")
  near(sumParts(pStuck.parts), 20, "stuck-push parts sum")
}

// 9c. Small quests: carry `small` and `wishToLive` (from `wished`, else `at`, to `ended`, only when delivered),
//     and tell() appends "(small, wish to live 8 min)" (or "(small)" when stopped).
{
  const qSmallWished = mkQuest({
    id: "q-small-wished",
    n: 50,
    title: "Fix header typo",
    small: true,
    wished: min(0),
    at: min(2),
    ended: min(8),
    events: [
      { at: min(2), what: "posted" },
      { at: min(2), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
      { at: min(5), what: "done", n: 1, server: "gamma" },
      { at: min(5), what: "judge", n: 1, server: "delta", model: "claude/opus:medium" },
      { at: min(7), what: "passed", n: 1, server: "delta", model: "claude/opus:medium" },
      { at: min(7), what: "pushing" },
      { at: min(8), what: "delivered" },
    ],
  })
  const pWished = past(qSmallWished, [mkTask({ id: "q-small-wished-1", quest: qSmallWished.id, n: 1 })])
  need(pWished.small === true, "delivered small quest must carry small: true")
  near(pWished.minutes, 6, "small quest duration is at..ended (6 min)")
  need(pWished.wishToLive !== undefined, "delivered small quest must carry wishToLive")
  near(pWished.wishToLive, 8, "small quest wishToLive uses wished..ended (8 min)")
  near(sumParts(pWished.parts), 6, "small quest parts sum")

  const qSmallNoWished = mkQuest({
    id: "q-small-no-wished",
    n: 51,
    title: "Swap footer link",
    small: true,
    at: min(10),
    ended: min(15),
    events: [
      { at: min(10), what: "posted" },
      { at: min(10), what: "begun", n: 1, server: "gamma", model: "m" },
      { at: min(13), what: "done", n: 1, server: "gamma" },
      { at: min(13), what: "judge", n: 1, server: "delta", model: "m" },
      { at: min(14), what: "passed", n: 1, server: "delta", model: "m" },
      { at: min(14), what: "pushing" },
      { at: min(15), what: "delivered" },
    ],
  })
  const pNoWished = past(qSmallNoWished, [mkTask({ id: "q-small-no-wished-1", quest: qSmallNoWished.id, n: 1 })])
  need(pNoWished.small === true && pNoWished.wishToLive !== undefined, "small quest without wished falls back to at")
  near(pNoWished.wishToLive, 5, "small quest fallback wishToLive is at..ended (5 min)")

  const qSmallStopped = mkQuest({
    id: "q-small-stopped",
    n: 52,
    title: "Stopped small change",
    small: true,
    wished: min(20),
    at: min(21),
    ended: min(24),
    state: "stopped",
    events: [
      { at: min(21), what: "posted" },
      { at: min(21), what: "begun", n: 1, server: "gamma", model: "m" },
      { at: min(24), what: "stopped" },
    ],
  })
  const pStopped = past(qSmallStopped, [])
  need(pStopped.small === true, "stopped small quest must carry small: true")
  need(pStopped.wishToLive === undefined, "stopped small quest must NOT carry wishToLive")

  const qSmallRunning = mkQuest({
    id: "q-small-running",
    n: 53,
    title: "Running small change",
    small: true,
    wished: min(30),
    at: min(31),
    ended: undefined,
    state: "working",
    events: [
      { at: min(31), what: "posted" },
      { at: min(31), what: "begun", n: 1, server: "gamma", model: "m" },
    ],
  })
  const pRunning = past(qSmallRunning, [], min(35))
  need(pRunning.small === true && pRunning.wishToLive === undefined, "running small quest must carry small without wishToLive")

  const qNormalWished = mkQuest({
    id: "q-normal-wished",
    n: 54,
    title: "Normal quest with wished",
    wished: min(40),
    at: min(42),
    ended: min(60),
    events: [
      { at: min(42), what: "posted" },
      { at: min(42), what: "begun", n: 1, server: "gamma", model: "m" },
      { at: min(60), what: "delivered" },
    ],
  })
  const pNormal = past(qNormalWished, [])
  need(pNormal.small === undefined && pNormal.wishToLive === undefined, "normal quest must not carry small or wishToLive")

  const out = tell(history([qSmallWished, qSmallNoWished, qSmallStopped, qNormalWished], [], "p1"))
  need(out.includes("Fix header typo (small, wish to live 8 min)"), `tell() missing small wish to live 8 min:\n${out}`)
  need(out.includes("Swap footer link (small, wish to live 5 min)"), `tell() missing fallback wish to live 5 min:\n${out}`)
  need(out.includes("Stopped small change (small)") && !out.includes("Stopped small change (small, wish to live"), `tell() stopped small wrong:\n${out}`)
  need(!out.includes("Normal quest with wished (small"), `tell() must not mark normal quest as small:\n${out}`)
}

// 9d. The "large" event ends open runs there and counts what follows as getting ready (zero unknown time).
{
  const qLargeFromBuilder = mkQuest({
    id: "q-large-builder",
    n: 55,
    title: "Started small, builder escalated",
    large: { why: "Touches auth.", branch: "ichor/q55-1", at: min(5) },
    at: min(0),
    ended: min(26),
    events: [
      { at: min(0), what: "posted" },
      { at: min(0), what: "step", step: "branch" },
      { at: min(1), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" }, // 1m preparing
      { at: min(5), what: "large", why: "Touches auth." }, // 4m building; open task run ends at min(5), next is preparing!
      { at: min(7), what: "leader", who: "h1", server: "delta", model: "claude/opus:high" }, // 2m preparing (no step event needed!)
      { at: min(11), what: "planned" }, // 4m planning
      { at: min(11), what: "step", step: "start" },
      { at: min(12), what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" }, // 1m preparing
      { at: min(20), what: "done", n: 1, server: "gamma" }, // 8m building
      { at: min(20), what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
      { at: min(24), what: "passed", n: 1, server: "delta", model: "claude/opus:high" }, // 4m judging
      { at: min(24), what: "pushing" },
      { at: min(26), what: "delivered" }, // 2m live
    ],
  })
  const pLarge = past(qLargeFromBuilder, [mkTask({ id: "q-large-builder-1", quest: qLargeFromBuilder.id, n: 1 })])
  near(pLarge.minutes, 26, "large-builder minutes")
  near(sumParts(pLarge.parts), 26, "large-builder parts sum")
  near(pLarge.parts.unknown, 0, "large-builder must leave zero unknown time")
  near(pLarge.parts.preparing, 4, "large-builder preparing (1 + 2 after large + 1)")
  near(pLarge.parts.building, 12, "large-builder building (4 + 8)")
  near(pLarge.parts.planning, 4, "large-builder planning")
  near(pLarge.parts.judging, 4, "large-builder judging")
  near(pLarge.parts.live, 2, "large-builder live")
  const firstRun = pLarge.runs.find(r => r.who === "task" && r.started === min(1))
  need(firstRun && firstRun.ended === min(5), `large event must end open task run at min(5), got ${JSON.stringify(firstRun)}`)

  // Also test "large" ending an open Angel run, followed by getting ready, a server wait, then getting ready again.
  const qLargeFromJudge = mkQuest({
    id: "q-large-judge",
    n: 56,
    title: "Started small, Angel escalated",
    large: { why: "Needs wider changes.", at: min(8) },
    at: min(0),
    ended: min(20),
    events: [
      { at: min(0), what: "posted" },
      { at: min(0), what: "begun", n: 1, server: "gamma", model: "m" },
      { at: min(4), what: "done", n: 1, server: "gamma" }, // 4m building
      { at: min(4), what: "judge", n: 1, server: "delta", model: "m" },
      { at: min(8), what: "large", why: "Needs wider changes." }, // 4m judging; open judge run ends at min(8)
      { at: min(9), what: "waits", cause: "room", why: "All servers are full." }, // 1m preparing
      { at: min(11), what: "on" }, // 2m room wait
      { at: min(12), what: "leader", who: "h1", server: "delta", model: "m" }, // 1m preparing
      { at: min(15), what: "planned" }, // 3m planning
      { at: min(15), what: "begun", n: 1, server: "gamma", model: "m" },
      { at: min(20), what: "delivered" }, // 5m building
    ],
  })
  const pLargeJudge = past(qLargeFromJudge, [mkTask({ id: "q-large-judge-1", quest: qLargeFromJudge.id, n: 1 })])
  near(pLargeJudge.minutes, 20, "large-judge minutes")
  near(sumParts(pLargeJudge.parts), 20, "large-judge parts sum")
  near(pLargeJudge.parts.unknown, 0, "large-judge must leave zero unknown time")
  near(pLargeJudge.parts.preparing, 2, "large-judge preparing (1 + 1)")
  near(pLargeJudge.parts.room, 2, "large-judge room wait")
  near(pLargeJudge.parts.judging, 4, "large-judge judging")
  near(pLargeJudge.parts.planning, 3, "large-judge planning")
  near(pLargeJudge.parts.building, 9, "large-judge building (4 + 5)")
  const judgeRun = pLargeJudge.runs.find(r => r.who === "judge" && r.started === min(4))
  need(judgeRun && judgeRun.ended === min(8), `large event must end open judge run at min(8), got ${JSON.stringify(judgeRun)}`)
}

// 10. Live HTTP /api/history and `bun deploy/ichor.ts history` CLI against a local isolated Ichor.
{
  const tmp = mkdtempSync("/tmp/ichor-history-cli-")
  const port = freePort()
  const url = `http://127.0.0.1:${port}`
  const cwd = join(import.meta.dir, "../..")
  const env = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: tmp,
    ICHOR_PORT: `${port}`,
    ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: url,
    ICHOR_OWNER: "owner@example.com",
    ICHOR_EMPTY: "1",
  }

  // Seed a project and two finished quests (one with full events, one old without events) into the local SQLite store before starting main.ts.
  const seed = Bun.spawnSync([process.execPath, "-e", `
    import { openStore, save } from "./src/store.ts"
    await openStore()
    const T = Date.parse("2026-06-01T12:00:00Z"), M = 60_000
    save("project", {
      id: "demo", name: "Demo", url: "https://example.invalid/demo.git", branch: "main",
      rule: "any", servers: [], push: "alone",
      models: { god: "a/b:low", leader: "a/b:low", party: "a/b:low", judge: "a/b:low", helper: "a/b:low" },
    })
    save("quest", {
      id: "q1", n: 1, project: "demo", title: "Old quest", goal: "g1", state: "delivered", round: 1,
      at: T, ended: T + 30 * M,
      leader: { server: "gamma", thread: "t1", link: "", model: "a/b:low", started: T + 5 * M, ended: T + 10 * M },
    })
    save("quest", {
      id: "q2", n: 2, project: "demo", title: "New quest", goal: "g2", state: "delivered", round: 1,
      at: T + 40 * M, ended: T + 55 * M,
      events: [
        { at: T + 40 * M, what: "posted" },
        { at: T + 40 * M, what: "leader", who: "h1", server: "gamma", model: "a/b:low" },
        { at: T + 43 * M, what: "planned" },
        { at: T + 43 * M, what: "begun", n: 1, server: "gamma", model: "a/b:low" },
        { at: T + 48 * M, what: "again", n: 1, server: "gamma", model: "a/b:low", cause: "fault", why: "Broken test" },
        { at: T + 48 * M, what: "begun", n: 1, server: "gamma", model: "a/b:low" },
        { at: T + 52 * M, what: "done", n: 1, server: "gamma" },
        { at: T + 52 * M, what: "judge", n: 1, server: "delta", model: "a/b:low" },
        { at: T + 54 * M, what: "passed", n: 1, server: "delta", model: "a/b:low" },
        { at: T + 54 * M, what: "pushing" },
        { at: T + 55 * M, what: "delivered" },
      ],
    })
  `], { cwd, env, stdout: "pipe", stderr: "pipe" })
  need(seed.exitCode === 0, `Seeding local store failed: ${new TextDecoder().decode(seed.stderr)}`)

  const app = Bun.spawn([process.execPath, "src/main.ts"], { cwd, env, stdout: "pipe", stderr: "pipe" })
  try {
    for (let i = 0; ; i++) {
      if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
      need(i < 600 && app.exitCode === null, "Local Ichor did not start for history CLI check.")
      await Bun.sleep(25)
    }
    const key = readFileSync(`${tmp}/key`, "utf8").trim()
    const headers = { authorization: `Bearer ${key}` }

    // Unauthorized request refused.
    need((await fetch(`${url}/api/history`)).status === 401, "/api/history must require bearer key")
    // All workspaces returns list.
    const allRes = await (await fetch(`${url}/api/history`, { headers })).json() as { project: { id: string }; history: { quests: { n: number }[] } }[]
    need(Array.isArray(allRes) && allRes.length === 1 && allRes[0]!.project.id === "demo" && allRes[0]!.history.quests.length === 2, `Bad /api/history list: ${JSON.stringify(allRes)}`)
    // Single workspace returns { project, history }.
    const oneRes = await (await fetch(`${url}/api/history?project=Demo`, { headers })).json() as { project: { id: string }; history: { quests: { n: number }[] } }
    need(oneRes.project.id === "demo" && oneRes.history.quests.length === 2, `Bad /api/history?project=Demo: ${JSON.stringify(oneRes)}`)

    // CLI text output
    const cliEnv = { PATH: process.env.PATH!, HOME: tmp, ICHOR_URL: url, ICHOR_KEY: key }
    const cli = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "history"], { cwd, env: cliEnv, stdout: "pipe", stderr: "pipe" })
    const out = new TextDecoder().decode(cli.stdout)
    need(cli.exitCode === 0, `ichor history failed: ${new TextDecoder().decode(cli.stderr)}`)
    need(out.includes("Demo") && out.includes("Q2") && out.includes("Q1") && out.includes("Not known") && out.includes("Real fault") && out.includes("Legend:") && out.includes("Comparison"), `Unexpected CLI output:\n${out}`)

    // CLI --json output for one workspace
    const cliJson = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "history", "demo", "--json"], { cwd, env: cliEnv, stdout: "pipe", stderr: "pipe" })
    need(cliJson.exitCode === 0, `ichor history --json failed: ${new TextDecoder().decode(cliJson.stderr)}`)
    const parsed = JSON.parse(new TextDecoder().decode(cliJson.stdout)) as { project: { id: string }; history: { quests: unknown[] } }
    need(parsed.project.id === "demo" && parsed.history.quests.length === 2, "CLI --json output invalid")

    // Help mentions history
    const help = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "help"], { cwd, env: cliEnv, stdout: "pipe", stderr: "pipe" })
    need(help.exitCode === 0 && new TextDecoder().decode(help.stdout).includes("ichor history"), "CLI help must list history")
  } finally {
    app.kill()
    await app.exited
    rmSync(tmp, { recursive: true, force: true })
  }
}

console.log("All history checks passed (full/none/half events, legacy causes, paused, running, limits, comparisons, API & CLI).")
