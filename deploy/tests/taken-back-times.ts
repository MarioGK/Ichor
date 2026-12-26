/**
 * A quest that was taken back: its minutes end when it went live, its date is the day it was taken back.
 * Pure: no server and no browser.
 */
import * as clock from "../../src/clock.ts"
import { history, past, PARTS } from "../../src/history.ts"
import { buildTimeline as buildQuestTimeline, matchesTimeline, type TimelineItem } from "../../src/quest-timeline.ts"
import { WAIT_PLACE } from "../../src/status.ts"
import type { Happened, Leader, Quest, Task, User } from "../../src/types.ts"
import type { State } from "../../src/web/live.ts"
import { buildTimeline } from "../../src/web/game/quest.tsx"
import { buildLocalEntries } from "../../src/web/game/search.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const M = 60_000, DAY = 24 * 60 * M
const T0 = Date.parse("2026-06-01T10:00:00Z")
const min = (n: number) => T0 + n * M
const LIVE = min(40), BACK = LIVE + 3 * DAY

const events: Happened[] = [
  { at: min(0), what: "posted" },
  { at: min(1), what: "leader", server: "north" },
  { at: min(8), what: "planned" },
  { at: min(9), what: "begun", n: 1, server: "north" },
  { at: min(25), what: "done", n: 1 },
  { at: min(26), what: "judge", server: "north" },
  { at: min(35), what: "passed" },
  { at: min(35), what: "pushing" },
  { at: LIVE, what: "delivered" },
  { at: BACK, what: "stopped", why: "Taken back." },
]

const taken: Quest = {
  id: "q1", n: 1, project: "p1", title: "Zulu", goal: "Write zulu", state: "stopped", round: 1,
  at: min(0), ended: LIVE, events, undo: { state: "taken", at: BACK },
}

// The history comes first: on old code this fails on a wrong day, not on a missing export.
const row = past(taken, [], BACK + DAY)
need(row.ended === BACK, `The date must be the day it was taken back, got ${row.ended === undefined ? "none" : new Date(row.ended).toISOString()}`)
need(row.takenBack, "It must say that it was taken back.")
need(Math.abs(row.minutes - 40) < 1e-6, `40 minutes to go live, got ${row.minutes}`)
const sum = PARTS.reduce((all, p) => all + row.parts[p], 0)
need(Math.abs(sum - 40) < 1e-6, `The parts must add up to 40, got ${sum}`)
need(row.runs.length > 0 && row.runs.every(r => r.ended === undefined || r.ended <= LIVE), `No run may end after minute 40: ${JSON.stringify(row.runs)}`)

// A stored run that was only closed when it was taken back is cut where the quest went live.
const late = past({ ...taken, events: [], judge: { server: "north", thread: "th", link: "", model: "claude/opus:high", started: min(26), ended: BACK } }, [], BACK)
need(late.runs.length === 1 && late.runs[0]!.ended === LIVE, `The run must be cut at minute 40: ${JSON.stringify(late.runs)}`)

// The order of the list goes by the day it was over.
const between: Quest = { id: "q2", n: 2, project: "p1", title: "Yankee", goal: "Write yankee", state: "delivered", round: 1, at: min(0), ended: T0 + 2 * DAY }
const order = history([between, taken], [], "p1", BACK + DAY).quests.map(q => q.n).join()
need(order === "1,2", `The quest taken back on day three must stand first, got ${order}`)

// Taken back before this change: `ended` is the time of taking back, and the minutes stay as they were.
const old = past({ ...taken, ended: BACK }, [], BACK + DAY)
need(old.ended === BACK && Math.abs(old.minutes - (BACK - T0) / M) < 1e-6, `An old one keeps its minutes, got ${old.minutes}`)

const again: Happened[] = [...events, { at: BACK + M, what: "stopped", why: "Taken back." }]
need(clock.overAt({ ...taken, events: again }) === BACK + M, "The last stopped event wins.")
need(clock.overAt({ ...taken, events: undefined }) === BACK, "Without events it is undo.at.")
need(clock.overAt({ ...taken, undo: { state: "bringing", at: BACK + DAY } }) === BACK, "A later undo.at must not move the day.")
need(clock.overAt({ ...taken, state: "delivered" }) === LIVE, "A delivered quest was over when it went live.")
need(clock.overAt({ ...taken, undo: undefined }) === LIVE, "A stopped quest that was not taken back keeps ended.")

const live = {
  state: "open", me: { id: "u1", name: "Owner", email: "owner@example.com", role: "owner", at: T0 },
  project: [{ id: "p1", name: "Lantern" }], quest: [taken], leader: [], server: [], user: [], message: [],
} as unknown as State
const found = buildLocalEntries({ query: "zulu", live, searchAll: true, onNavigate: () => {}, onOrder: () => true })
  .find(e => e.id === "local:quest:q1")
need(found?.at === BACK, `The search must give the day of taking back, got ${found?.at}`)

const entry: TimelineItem | undefined = buildTimeline({ ...taken, events: undefined }, [], [], []).items.find(i => i.text === "Taken back")
need(entry?.at === BACK, `The timeline must put "Taken back" at undo.at, got ${entry?.at}`)
need(buildTimeline === buildQuestTimeline, "Quest page must re-export buildTimeline from src/quest-timeline.ts.")

// Shared timeline wording and matchesTimeline checks: current events, skipped steps, Markdown vs plain notes, and legacy runs.
{
  const sable: Leader = {
    id: "lead-sable", project: "p1", name: "Sable", field: "frontend", avatar: 1, xp: 10, level: 2,
    delivered: 3, memory: [], skills: [], at: T0,
  }
  const nora: User = { id: "user-nora", name: "Nora", email: "", role: "member", at: T0 }
  const t1: Task = {
    id: "q-tl-1", quest: "q-tl", n: 1, title: "Wire hall search input", brief: "Add search input",
    after: [], state: "done", tries: 2,
  }
  const currentEvents: Happened[] = [
    { at: min(0), what: "posted" },
    { at: min(1), what: "taken", who: sable.id },
    { at: min(2), what: "leader", who: sable.id, server: "north", model: "claude/opus:high" },
    { at: min(3), what: "step", step: "branch", server: "step-only-srv", model: "step-only-model", why: "Hidden step detail 7741" },
    { at: min(4), what: "planned" },
    { at: min(5), what: "added", who: nora.id, why: "Keep [literal link](https://visible.example/note) and **stars** as written." },
    { at: min(6), what: "added", who: nora.id, why: "Support dark scrollbars too." },
    { at: min(7), what: "begun", n: 1, server: "west", model: "spark/medium" },
    { at: min(8), what: "waits", cause: "room", why: WAIT_PLACE },
    {
      at: min(9), what: "again", who: "judge", cause: "merge", from: "clean", server: "east",
      why: "Check [the release note](https://hidden.example/secret-target) and https://ichor.example/live for **bold** and `code_bit`.\n\n```typescript\nconst fontPx = 16\n```",
    },
    { at: min(10), what: "back", n: 2, cause: "fault", why: "Fix [the header spec](https://hidden.example/header-secret) before retry." },
    { at: min(12), what: "done", n: 1, server: "west" },
    { at: min(15), what: "passed", n: 2, server: "east" },
  ]
  const currentQuest: Quest = {
    id: "q-tl", n: 7, project: "p1", title: "Hall search", goal: "Add search", state: "working", round: 2, at: min(0),
    better: [{ at: min(6) + 1_000, text: "Dark scrollbars", words: "Support dark scrollbars too.", by: nora.id }],
    events: currentEvents,
    // Legacy fields present on the same quest must NOT leak into the timeline when events exist.
    leader: { server: "legacy-leader-srv", thread: "th-leg-lead", link: "", model: "legacy-model", started: min(1), ended: min(4) },
    found: ["Legacy undated finding 9912 that must stay hidden when events exist."],
  }

  const built = buildQuestTimeline(currentQuest, [t1], [sable], [nora], sable)
  need(!built.legacy && built.undatedFound.length === 0, "Event-backed timeline must not use legacy mode.")
  need(!built.items.some(i => i.kind === "step"), "Skipped step events must be omitted from timeline items.")

  for (const good of [
    "Quest posted",
    "Sable took the quest",
    "on north",
    "on north\nSable started planning",
    "Nora added a note",
    "Nora added a note:\nKeep [literal link](https://visible.example/note) and **stars** as written.",
    "visible.example/note",
    "Improved by Nora:\nSupport dark scrollbars too.",
    "on west\nPart #1, Wire hall search input began",
    "Part #1, Wire hall search input is done",
    "Waiting for a server",
    WAIT_PLACE,
    "Trial by the Angel runs again",
    "Other work was added meanwhile, so a short check runs.",
    "Check the release note and ichor.example/live for bold and code_bit.",
    "const fontPx = 16",
    "Check the release note [...] const fontPx = 16",
    "Check the release note\n[...]\nconst fontPx = 16",
    "on east   Trial by the Angel runs again   Other work was added meanwhile, so a short check runs.",
    "The Angel sent it back, round 2",
    "The Angel found a problem, so the work is being repaired.",
    "Fix the header spec before retry.",
    "The Angel passed it, round 2",
  ]) {
    need(matchesTimeline(good, currentQuest, [t1], [sable], [nora], sable), `Expected current timeline to match: ${JSON.stringify(good)}`)
  }

  for (const bad of [
    "",
    "   ",
    " [...] ",
    "Hidden step detail 7741",
    "step-only-srv",
    "on step-only-srv",
    "step-only-model",
    "hidden.example/secret-target",
    "https://hidden.example/secret-target",
    "secret-target",
    "hidden.example/header-secret",
    "https://ichor.example/live",
    "typescript",
    "**bold**",
    "`code_bit`",
    "Keep literal link and stars as written.",
    "claude/opus:high",
    "spark/medium",
    "lead-sable",
    "user-nora",
    "Legacy undated finding 9912",
    "legacy-leader-srv",
    "on legacy-leader-srv",
    "Quest posted\nSable took the quest",
    "Quest posted [...] The Angel passed it, round 2",
    "const fontPx = 16 [...] Check the release note",
    "Invented timeline sentence",
  ]) {
    need(!matchesTimeline(bad, currentQuest, [t1], [sable], [nora], sable), `Expected current timeline to refuse: ${JSON.stringify(bad)}`)
  }

  // Event array containing only skipped step events still stays in events mode (does not fall back to legacy).
  const stepOnlyQuest: Quest = {
    ...currentQuest,
    events: [{ at: min(1), what: "step", step: "join", server: "step-only-srv", why: "Only step 1122" }],
  }
  need(!matchesTimeline("Only step 1122", stepOnlyQuest, [t1], [sable], [nora], sable), "Step-only events must not match skipped step text.")
  need(!matchesTimeline("Quest posted", stepOnlyQuest, [t1], [sable], [nora], sable), "Step-only events must not fall back to legacy runs.")
  need(!matchesTimeline("Legacy undated finding 9912", stepOnlyQuest, [t1], [sable], [nora], sable), "Step-only events must not expose legacy undated findings.")

  // Legacy quest (no events): reconstructed runs, task stuck/ended wording, Angel wording, and legacy undated findings.
  const legacyTask: Task = {
    id: "q-leg-1", quest: "q-leg", n: 1, title: "Fix mobile header", brief: "Adjust header",
    after: [], state: "stuck", tries: 2,
    why: "See [failure log](https://hidden.example/leg-log) and **timeout** in `check_header`.",
    run: { server: "gamma", thread: "th-secret-task", link: "https://t3.invalid/task", model: "spark/high", branch: "ichor/q-leg-1", started: min(4), ended: min(12) },
  }
  const legacyQuest: Quest = {
    id: "q-leg", n: 8, project: "p1", title: "Mobile header", goal: "Fix header", state: "delivered", round: 2,
    at: min(0), ended: min(30),
    large: { at: min(1), why: "Touches [auth guard](https://hidden.example/leg-auth)." },
    leader: { server: "alpha", thread: "th-secret-lead", link: "https://t3.invalid/lead", model: "claude/opus:high", branch: "ichor/q-leg-plan", started: min(2), ended: min(3) },
    judge: { server: "beta", thread: "th-secret-judge", link: "https://t3.invalid/judge", model: "claude/opus:high", started: min(20), ended: min(25) },
    evidence: ["Checked mobile sheet."],
    found: [
      "Round 1 found [broken nav](https://hidden.example/leg-nav) with **overlap**.",
      "Round 2 found clipped footer.",
    ],
  }

  for (const good of [
    "Quest posted",
    "Not small after all: a Leader takes over",
    "Touches auth guard.",
    "on alpha\nSable started planning",
    "Sable finished planning",
    "on gamma\nPart #1, Fix mobile header began",
    "Part #1, Fix mobile header got stuck",
    "Something went wrong and the quest could not continue.",
    "See failure log and timeout in check_header.",
    "on beta\nTrial by the Angel began, round 2",
    "The Angel passed it, round 2",
    "Delivered",
    "Round 1 found broken nav with overlap.",
    "Round 1 found [...] overlap.",
    "Round 2 found clipped footer.",
  ]) {
    need(matchesTimeline(good, legacyQuest, [legacyTask], [sable], [nora], sable), `Expected legacy timeline to match: ${JSON.stringify(good)}`)
  }

  for (const bad of [
    "hidden.example/leg-auth",
    "hidden.example/leg-log",
    "hidden.example/leg-nav",
    "**timeout**",
    "**overlap**",
    "th-secret-lead",
    "th-secret-task",
    "th-secret-judge",
    "t3.invalid/lead",
    "claude/opus:high",
    "spark/high",
    "ichor/q-leg-1",
    "Quest posted\nSable started planning",
    "Sable started planning [...] Delivered",
    "Round 1 found broken nav with overlap.\nRound 2 found clipped footer.",
    "Delivered\nRound 1 found broken nav",
  ]) {
    need(!matchesTimeline(bad, legacyQuest, [legacyTask], [sable], [nora], sable), `Expected legacy timeline to refuse: ${JSON.stringify(bad)}`)
  }
}

console.log("OK: a quest that was taken back counts its minutes to live and carries the day of taking back.")
