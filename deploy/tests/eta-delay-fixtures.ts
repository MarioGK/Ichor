import { asOf } from "../../src/eta.ts"
import { usual, type Usual } from "../../src/status.ts"
import type { Happened, Quest, Task } from "../../src/types.ts"

const M = 60_000
const start = Date.parse("2026-05-01T00:00:00Z")
const project = "eta-delay"
const reviewer = { server: "srv-b", model: "atelier/quill:high" }
const worker = { server: "srv-a", model: "atelier/spark:medium" }
// Structural extension so the same history can be replayed on the old checkout.
type Event = Happened & { repairSource?: "judge" | "check" | "merge" | "live" }

export type DelayCase = {
  name: string
  quest: Quest
  tasks: Task[]
  usualMap: Usual
  beforeAt: number
  afterAt: number
}

export type ReplayPhase = {
  now: number
  quest: Quest
  tasks: Task[]
  live: boolean
}

export type ReplayExpect = {
  revision: boolean | "auto"
  direction?: "later" | "earlier"
  bound?: "middleMin" | "upperMin"
  reason?: string | null
}

export type ReplayMode = "transition" | "repeat" | "hidden"

export type ReplayCase = {
  name: string
  mode: ReplayMode
  before: ReplayPhase
  after: ReplayPhase
  usualMap: Usual
  expect: ReplayExpect
}

function history(n: number, at: number, events: Event[]) {
  const id = project + n
  const quest: Quest = {
    id, n, project, at, events, state: "posted", round: 1,
    title: "Keep drafts across reloads", goal: "Restore a saved draft",
    plan: { summary: "Restore drafts", tests: [], risks: [], assumed: [], hard: 3 },
  }
  const tasks: Task[] = [
    { quest: id, id: id + "-1", n: 1, role: "builder", title: "Restore drafts", brief: "Build", after: [], state: "waiting", tries: 0 },
    { quest: id, id: id + "-2", n: 2, role: "repair", title: "Fix restore", brief: "Repair", after: [], state: "waiting", tries: 0 },
  ]
  return { quest, tasks }
}

function build(at: number, minutes: number): Event[] {
  return [
    { at, what: "posted" },
    { at: at + M, what: "leader", ...reviewer },
    { at: at + 4 * M, what: "planned" },
    { at: at + 4 * M, what: "begun", n: 1, ...worker },
    { at: at + (4 + minutes) * M, what: "done", n: 1 },
  ]
}

// As in eta.ts, train only on earlier deliveries. Repairs are rare and long
// so entering repair moves even the displayed upper bound by several steps.
function seededHistory(): { quests: Quest[]; tasks: Task[] } {
  const quests: Quest[] = [], tasks: Task[] = []
  let seed = 303
  for (let n = 1; n <= 40; n++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const at = start - (41 - n) * 120 * M
    const events = build(at, 9 + seed % 5)
    let t = events.at(-1)!.at
    events.push({ at: t, what: "judge", n: 1, ...reviewer })
    t += 8 * M
    if (n <= 3) {
      events.push(
        { at: t, what: "back", n: 1, cause: "fault", ...reviewer },
        { at: t, what: "begun", n: 2, ...worker },
        { at: t + 30 * M, what: "done", n: 2 },
        { at: t + 30 * M, what: "judge", n: 2, ...reviewer },
      )
      t += 38 * M
    }
    events.push({ at: t, what: "passed", n: n <= 3 ? 2 : 1 }, { at: t, what: "pushing" },
      { at: t + 2 * M, what: "delivered" })
    const raw = history(n, at, events)
    const delivered = asOf(raw.quest, raw.tasks, t + 2 * M)
    quests.push(delivered.quest)
    tasks.push(...delivered.tasks)
  }
  return { quests, tasks }
}

function seededForecast() {
  const { quests, tasks } = seededHistory()
  return usual(quests, tasks, project, { live: true })
}

// Same 40-quest delivery history plus one open blocker quest. The blocker has a
// small sequential chain of waiting tasks, so removing its wait moves an owner
// estimate clearly earlier without changing anything else in the seeded forecast.
function openBlockerForecast(openAt: number): Usual {
  const { quests, tasks } = seededHistory()
  const raw = history(42, start, [
    { at: start, what: "posted" },
    { at: start + M, what: "leader", ...reviewer },
    { at: start + 4 * M, what: "planned" },
  ])
  const steps: Task[] = [1, 2, 3, 4].map(n => ({
    quest: raw.quest.id,
    id: `${raw.quest.id}-${n}`,
    n,
    role: "builder",
    title: `Blocker step ${n}`,
    brief: "Block the dependent quest",
    after: n > 1 ? [n - 1] : [],
    state: "waiting",
    tries: 0,
  }))
  const open = asOf(raw.quest, steps, openAt)
  return usual([...quests, open.quest], [...tasks, ...open.tasks], project, { live: true })
}

const OPEN_BLOCKER_N = 42
const PUSH_AT = start + 20 * M
const AFTER_AT = PUSH_AT + 2 * M
const BEFORE_AT = AFTER_AT - 1

function pushingHistory() {
  return history(41, start, [
    { at: start, what: "posted" },
    { at: start + M, what: "leader", ...reviewer },
    { at: start + 4 * M, what: "planned" },
    { at: start + 4 * M, what: "begun", n: 1, ...worker },
    { at: start + 14 * M, what: "done", n: 1 },
    { at: start + 14 * M, what: "judge", n: 1, ...reviewer },
    { at: start + 15 * M, what: "passed", n: 1 },
    { at: PUSH_AT, what: "pushing" },
  ])
}

function pushingAt(raw: ReturnType<typeof history>, now: number): { quest: Quest; tasks: Task[] } {
  const snap = asOf(raw.quest, raw.tasks, now)
  return { quest: snap.quest, tasks: snap.tasks }
}

function askingAt(now: number, behind: boolean): { quest: Quest; tasks: Task[] } {
  const raw = history(41, start, [
    { at: start, what: "posted" },
    { at: start + M, what: "leader", ...reviewer },
    { at: start + 4 * M, what: "planned" },
  ])
  const snap = asOf(raw.quest, raw.tasks, now)
  return {
    quest: {
      ...snap.quest,
      state: "asking",
      ...(behind && { behind: [OPEN_BLOCKER_N] }),
    },
    tasks: snap.tasks,
  }
}

function delayPhase(c: DelayCase, phase: "before" | "after"): ReplayPhase {
  return {
    now: phase === "before" ? c.beforeAt : c.afterAt,
    quest: c.quest,
    tasks: c.tasks,
    live: Boolean(c.usualMap.live),
  }
}

function delayReplay(c: DelayCase, expect: ReplayExpect, mode: ReplayMode = "transition"): ReplayCase {
  return {
    name: c.name,
    mode,
    before: delayPhase(c, "before"),
    after: delayPhase(c, "after"),
    usualMap: c.usualMap,
    expect,
  }
}

export function delayCases(): DelayCase[] {
  const usualMap = seededForecast()
  const built = build(start, 10)
  const review: Event = { at: start + 14 * M, what: "judge", n: 1, ...reviewer }
  const at = start + 16 * M
  const fault: Event = { at, what: "back", n: 1, cause: "fault" }
  const angel: Event = { ...fault, ...reviewer, repairSource: "judge" }
  const late = start + 180 * M
  const cases: DelayCase[] = []
  function add(name: string, tail: Event[], afterAt = at, beforeAt = afterAt - 1, extra: Partial<Quest> = {}) {
    const events = [...built, ...tail]
    const raw = history(41, start, events)
    const snap = asOf(raw.quest, raw.tasks, afterAt)
    // Keep future records on the actual read to exercise eta's own cutoff.
    cases.push({ name, quest: { ...snap.quest, events, ...extra }, tasks: snap.tasks, usualMap, beforeAt, afterAt })
  }

  add("angel", [review, angel])
  add("unexplained", [review, fault])
  add("check", [{ at, what: "back", n: 1, cause: "fault", repairSource: "check" }])
  add("merge", [review, { ...fault, cause: "merge", from: "quest", repairSource: "merge" }])
  // Live recovery keeps the current round even though asOf counts every fault.
  add("live", [review, { at: at - M, what: "passed", n: 1 }, { at: at - M, what: "pushing" },
    { at, what: "back", n: 1, cause: "fault", repairSource: "live" }], at, at - 1, { round: 1 })
  add("legacy fault", [{ at, what: "back", n: 1, cause: "fault" }])
  add("missing review", [angel])
  add("mismatched round", [{ ...review, n: 2 }, angel])
  add("mismatched reviewer", [review, { ...angel, server: "srv-c" }])
  add("future return", [review, { ...angel, at: at + 1 }])
  add("competing returns", [review, angel, { ...fault, repairSource: "check" }])
  add("reversed competing returns", [review, { ...fault, repairSource: "check" }, angel])
  add("misleading why", [review, { at, what: "back", n: 1, why: "The Angel requested a fix because main moved on" }])
  add("stale return", [review, angel, { at: at + M, what: "begun", n: 2, ...worker },
    { at: at + 31 * M, what: "done", n: 2 }, { ...review, at: at + 31 * M, n: 2 },
    { ...fault, at: at + 33 * M, n: 2 }], at + 33 * M)
  add("generic retry", [review, { at: late, what: "again", who: "judge" }], late)
  add("elapsed overrun", [review], late, at)
  add("unsupported wants", [review], late, at, { wants: { tier: "party", model: worker.model, models: [] } })
  add("resolved dependency", [review, { at, what: "waits", cause: "quest", why: "After Quest 1" },
    { at: at + M, what: "on" }], late, at + M)
  add("unchanged", [review], at + 1, at)
  return cases
}

export function replayCases(): ReplayCase[] {
  const delays = delayCases()
  const byName = (name: string) => {
    const found = delays.find(c => c.name === name)
    if (!found) throw new Error(`delayCases() is missing replay fixture "${name}".`)
    return found
  }
  const angel = byName("angel")
  const unexplained = byName("unexplained")

  const seeded = seededForecast()
  const openMap = openBlockerForecast(start + 4 * M + 1_000)
  const pushRaw = pushingHistory()
  const pushEarly = pushingAt(pushRaw, BEFORE_AT)
  const pushLate = pushingAt(pushRaw, AFTER_AT)
  const pushStart = pushingAt(pushRaw, PUSH_AT)
  const askEarly = askingAt(BEFORE_AT, true)
  const askLate = askingAt(AFTER_AT, false)

  const pushEarlyBlocked: ReplayPhase = {
    now: BEFORE_AT,
    quest: { ...pushEarly.quest, behind: [OPEN_BLOCKER_N] },
    tasks: pushEarly.tasks,
    live: true,
  }
  const pushLateOpen: ReplayPhase = {
    now: AFTER_AT,
    quest: pushLate.quest,
    tasks: pushLate.tasks,
    live: true,
  }

  const askingBlocked: ReplayPhase = {
    now: BEFORE_AT,
    quest: askEarly.quest,
    tasks: askEarly.tasks,
    live: true,
  }
  const askingOpen: ReplayPhase = {
    now: AFTER_AT,
    quest: askLate.quest,
    tasks: askLate.tasks,
    live: true,
  }
  const askingToDecision: ReplayPhase = {
    now: AFTER_AT,
    quest: {
      ...askEarly.quest,
      state: "working",
      wants: { tier: "party", model: worker.model, models: [] },
    },
    tasks: askEarly.tasks,
    live: true,
  }

  const countdownBefore: ReplayPhase = {
    now: PUSH_AT,
    quest: pushStart.quest,
    tasks: pushStart.tasks,
    live: true,
  }
  const countdownAfter: ReplayPhase = {
    now: PUSH_AT + M,
    quest: pushStart.quest,
    tasks: pushStart.tasks,
    live: true,
  }

  const repeatPhase = delayPhase(angel, "before")
  const hiddenAngel = delayReplay(angel, {
    revision: true,
    direction: "later",
    reason: "the Angel requested a fix",
  }, "hidden")
  hiddenAngel.name = "hidden angel"

  const stale = delays.filter(c =>
    !["angel", "unexplained", "check", "merge", "live"].includes(c.name)
  ).map(c => delayReplay(c, { revision: "auto", reason: null }))

  return [
    delayReplay(angel, { revision: true, direction: "later", reason: "the Angel requested a fix" }),
    delayReplay(unexplained, { revision: true, direction: "later", reason: null }),
    ...stale,
    {
      name: "earlier",
      mode: "transition",
      before: pushEarlyBlocked,
      after: pushLateOpen,
      usualMap: openMap,
      expect: { revision: true, direction: "earlier", reason: null },
    },
    {
      name: "countdown",
      mode: "transition",
      before: countdownBefore,
      after: countdownAfter,
      usualMap: seeded,
      expect: { revision: false, reason: null },
    },
    {
      name: "repeat",
      mode: "repeat",
      before: repeatPhase,
      after: repeatPhase,
      usualMap: angel.usualMap,
      expect: { revision: false, reason: null },
    },
    {
      name: "conditional same",
      mode: "transition",
      before: askingBlocked,
      after: askingOpen,
      usualMap: openMap,
      expect: { revision: true, direction: "earlier", reason: null },
    },
    {
      name: "conditional start",
      mode: "transition",
      before: askingBlocked,
      after: askingToDecision,
      usualMap: openMap,
      expect: { revision: false, reason: null },
    },
    {
      name: "target change",
      mode: "transition",
      before: pushEarlyBlocked,
      after: { ...pushLateOpen, live: false },
      usualMap: openMap,
      expect: { revision: false, reason: null },
    },
    hiddenAngel,
  ]
}
