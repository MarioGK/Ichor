/**
 * Static rendering assertions for board capacity warnings and removal of routine machine telemetry:
 * - No load readout, server availability, machine counts, or machine breakdowns in board telemetry/tooltips
 * - Idle and busy-without-delay fixtures emit no data-telem="capacity" item
 * - Confirmed scoped capacity delays emit exactly one data-telem="capacity" item with tone="bad"
 * - Guest views redact telemetry, capacity warnings, and issue alerts
 * - Other-workspace capacity delays never leak into the current workspace board
 * - Genuine issues (stuck, model limit, failed note) stay visible alongside the capacity warning
 * - Clearing the wait removes data-telem="capacity" while preserving agent activity, delivery metrics, and History
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message, Project, Quest, Server, Task } from "../../src/types.ts"
import { computeBoardTelemetry, QuestsView } from "../../src/web/game/board.tsx"
import { leaders, NOW, project } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function countMatches(html: string, re: RegExp): number {
  return [...html.matchAll(re)].length
}

const noopTell = () => true

const otherProject: Project = {
  ...project,
  id: "harbor",
  name: "Harbor",
}

const hotServers: Server[] = [
  { id: "north", ssh: null, on: true, load: { at: NOW, online: true, cores: 8, load1: 7.8, freeGb: 2, totalGb: 32, diskGb: 180, turns: 6 } },
  { id: "south", ssh: "south.internal", on: true, load: { at: NOW, online: true, cores: 8, load1: 7.6, freeGb: 3, totalGb: 32, diskGb: 240, turns: 5 } },
]

const offlineOnlyServers: Server[] = [
  { id: "moss-box", ssh: "moss.internal", on: true, load: { at: NOW, online: false, cores: 8, load1: 0, freeGb: 0, totalGb: 32, diskGb: 100, turns: 0, error: "SSH connection timed out" } },
]

const deliveredToday: Quest = {
  id: "q-cap-deliv",
  project: project.id,
  n: 10,
  title: "Faster search results",
  goal: "Return filtered results quickly.",
  state: "delivered",
  round: 1,
  at: NOW - 40 * 60_000,
  ended: NOW - 10 * 60_000,
  events: [
    { at: NOW - 40 * 60_000, what: "posted" },
    { at: NOW - 15 * 60_000, what: "passed", n: 1, server: "north", model: "atelier/quill:high" },
    { at: NOW - 10 * 60_000, what: "delivered" },
  ],
}

const runningQuest: Quest = {
  id: "q-cap-run",
  project: project.id,
  n: 11,
  title: "Keep board layout sharp",
  goal: "Refine spacing on phone.",
  state: "working",
  round: 1,
  hero: "lead-sable",
  at: NOW - 20 * 60_000,
  events: [{ at: NOW - 20 * 60_000, what: "posted" }],
}

const runningTask: Task = {
  id: "t-cap-run-1",
  quest: runningQuest.id,
  n: 1,
  title: "Tighten spacing",
  brief: "Keep wrapping clean at 360 px.",
  role: "builder",
  after: [],
  state: "running",
  tries: 1,
  run: {
    server: "north",
    thread: "thr-cap-run-1",
    link: "https://example.invalid/thr-cap-run-1",
    model: "atelier/spark:medium",
    started: NOW - 8 * 60_000,
  },
}

const capacityBlockedQuest: Quest = {
  id: "q-cap-blocked-1",
  project: project.id,
  n: 12,
  title: "Update release notes",
  goal: "Publish the summary.",
  state: "planning",
  round: 1,
  at: NOW - 15 * 60_000,
  why: "All servers are full.",
  wait: {
    n: 1,
    key: "server:full",
    cause: "room",
    group: "server:full",
    at: NOW - 5 * 60_000,
  },
  events: [
    { at: NOW - 15 * 60_000, what: "posted" },
    { at: NOW - 5 * 60_000, what: "waits", cause: "room", why: "All servers are full." },
  ],
}

const capacityBlockedSecond: Quest = {
  ...capacityBlockedQuest,
  id: "q-cap-blocked-2",
  n: 13,
  title: "Trim notification copy",
  goal: "Make alerts concise.",
}

const clearedCapacityQuest: Quest = {
  ...capacityBlockedQuest,
  why: undefined,
  wait: undefined,
  events: [
    { at: NOW - 15 * 60_000, what: "posted" },
    { at: NOW - 5 * 60_000, what: "waits", cause: "room", why: "All servers are full." },
    { at: NOW - 30_000, what: "on" },
  ],
}

const otherWorkspaceBlocked: Quest = {
  ...capacityBlockedQuest,
  id: "q-cap-other",
  project: otherProject.id,
  n: 99,
  title: "Other workspace blocked quest",
}

const stuckQuest: Quest = {
  id: "q-cap-stuck",
  project: project.id,
  n: 14,
  title: "Broken deploy script",
  goal: "Recover failed release.",
  state: "stuck",
  round: 1,
  at: NOW - 30 * 60_000,
  why: "Build failed twice.",
  events: [
    { at: NOW - 30 * 60_000, what: "posted" },
    { at: NOW - 2 * 60_000, what: "stuck", why: "Build failed twice.", cause: "error" },
  ],
}

const modelLimitQuest: Quest = {
  id: "q-cap-limit",
  project: project.id,
  n: 15,
  title: "Long refactor",
  goal: "Finish type cleanup.",
  state: "planning",
  round: 1,
  at: NOW - 25 * 60_000,
  wants: {
    tier: "leader",
    model: "atelier/quill:high",
    models: [{ model: "atelier/quill:high", until: NOW + 15 * 60_000 }],
  },
  events: [{ at: NOW - 25 * 60_000, what: "posted" }],
}

const failedNote: Message = {
  id: "m-cap-failed",
  project: project.id,
  from: "you",
  by: "owner",
  text: "Retry export summary.",
  at: NOW - 6 * 60_000,
  note: "open",
  state: "failed",
}

function makeTasksMap(list: readonly Task[]): Map<string, Task[]> {
  const map = new Map<string, Task[]>()
  for (const t of list) {
    const arr = map.get(t.quest) ?? []
    arr.push(t)
    map.set(t.quest, arr)
  }
  return map
}

function renderBoard({
  quests,
  allQuests,
  tasks = [],
  servers = hotServers,
  notes = [],
  guest = false,
}: {
  quests: Quest[]
  allQuests?: Quest[]
  tasks?: Task[]
  servers?: Server[]
  notes?: Message[]
  guest?: boolean
}): string {
  return renderToStaticMarkup(createElement(QuestsView, {
    quests,
    allQuests,
    tasks,
    leaders,
    projects: [project, otherProject],
    servers,
    project,
    notes,
    suggestions: [],
    chosen: "",
    guest,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))
}

function assertNoMachineTelemetry(telem: ReturnType<typeof computeBoardTelemetry>, label: string): void {
  need(!telem.items.some(i => i.key === "load"), `${label}: load item must be removed`)
  for (const it of telem.items) {
    const combined = `${it.text} ${it.title} ${it.tip}`
    need(!/\bload\s+\d+%/i.test(combined), `${label}: telemetry leaked load readout: ${combined}`)
    need(!/\bservers?\s+up\b|\bno servers\b/i.test(combined), `${label}: telemetry leaked server availability: ${combined}`)
    need(!/\bcores\b|\bGB free\b|\bnorth\b|\bsouth\b|\bmoss-box\b/i.test(combined), `${label}: telemetry leaked machine details: ${combined}`)
    need(!/\bon\s+\d+\s+servers?\b/i.test(combined), `${label}: telemetry leaked server count: ${combined}`)
  }
}

function assertNoLoadButton(html: string, label: string): void {
  need(!html.includes('data-telem="load"'), `${label}: rendered board must not contain data-telem="load"`)
  const devRegion = html.match(/<div class="gb-dev-line"[\s\S]*?<\/div>/)?.[0] ?? ""
  need(!/\bload\s+\d+%/i.test(devRegion) && !/\bservers?\s+up\b|\bno servers\b/i.test(devRegion),
    `${label}: telemetry line leaked machine availability/load: ${devRegion}`)
  need(!/\bnorth\b|\bsouth\b|\bmoss-box\b/i.test(devRegion),
    `${label}: telemetry line leaked server names: ${devRegion}`)
}

// 1. Idle fixture (including offline-only servers): no load readout, no capacity warning, preserves History & delivery metrics.
const idleTelem = computeBoardTelemetry({
  quests: [deliveredToday],
  tasksByQuest: makeTasksMap([]),
  servers: offlineOnlyServers,
  project,
  notes: [],
  now: NOW,
})
assertNoMachineTelemetry(idleTelem, "idle")
need(!idleTelem.items.some(i => i.key === "capacity"), "idle: must not emit capacity item")
need(idleTelem.items.find(i => i.key === "agents")?.text === "0 agents", "idle: expected 0 agents")
need(idleTelem.items.some(i => i.key === "today") && idleTelem.items.some(i => i.key === "first") && idleTelem.items.some(i => i.key === "median"),
  "idle: delivery metrics must remain")
const idleHtml = renderBoard({ quests: [deliveredToday], servers: offlineOnlyServers })
assertNoLoadButton(idleHtml, "idle")
need(!idleHtml.includes('data-telem="capacity"'), "idle: must not render capacity warning")
need(idleHtml.includes('data-telem="agents"') && idleHtml.includes('data-telem="today"') && idleHtml.includes('data-telem="first"') && idleHtml.includes('data-telem="median"'),
  "idle: agent and delivery telemetry items must render")
need(idleHtml.includes(">History<"), "idle: History button must remain")
need(!idleHtml.includes("gb-alert-inline"), "idle: no issue alert expected")

// 2. Busy without delay (even with high server load): active agent count without server names/counts, no capacity warning.
const busyTelem = computeBoardTelemetry({
  quests: [deliveredToday, runningQuest],
  tasksByQuest: makeTasksMap([runningTask]),
  servers: hotServers,
  project,
  notes: [],
  now: NOW,
})
assertNoMachineTelemetry(busyTelem, "busy")
need(!busyTelem.items.some(i => i.key === "capacity"), "busy: must not emit capacity item when not delayed")
const busyAgents = busyTelem.items.find(i => i.key === "agents")
need(busyAgents?.text === "1 agent active" && busyAgents.tip.includes("atelier/spark:medium"),
  `busy: expected agent activity with model tip and no server name, got ${JSON.stringify(busyAgents)}`)
const busyHtml = renderBoard({ quests: [deliveredToday, runningQuest], tasks: [runningTask], servers: hotServers })
assertNoLoadButton(busyHtml, "busy")
need(!busyHtml.includes('data-telem="capacity"'), "busy: must not render capacity warning")
need(busyHtml.includes("1 agent active"), "busy: must render active agent count")

// 3. Confirmed capacity-blocked fixture (two blocked quests -> exactly ONE warning item).
const blockedTelem = computeBoardTelemetry({
  quests: [deliveredToday, runningQuest, capacityBlockedQuest, capacityBlockedSecond],
  tasksByQuest: makeTasksMap([runningTask]),
  servers: hotServers,
  project,
  notes: [],
  now: NOW,
})
assertNoMachineTelemetry(blockedTelem, "blocked")
const capItems = blockedTelem.items.filter(i => i.key === "capacity")
need(capItems.length === 1, `blocked: expected exactly 1 capacity item, got ${capItems.length}`)
need(capItems[0]!.text === "Work is waiting for server capacity", `blocked: unexpected capacity text "${capItems[0]!.text}"`)
need(capItems[0]!.tone === "bad", `blocked: capacity tone must be "bad", got "${capItems[0]!.tone}"`)
need(capItems[0]!.tip.trim().length > 0 && !/\bnorth\b|\bsouth\b|\bcores\b|\bGB\b|\bload\b/i.test(capItems[0]!.tip),
  `blocked: capacity tip must be concise and free of machine details: "${capItems[0]!.tip}"`)
const blockedHtml = renderBoard({
  quests: [deliveredToday, runningQuest, capacityBlockedQuest, capacityBlockedSecond],
  tasks: [runningTask],
  servers: hotServers,
})
assertNoLoadButton(blockedHtml, "blocked")
need(countMatches(blockedHtml, /data-telem="capacity"/g) === 1, "blocked: rendered board must show exactly one data-telem=\"capacity\"")
need(blockedHtml.includes("Work is waiting for server capacity"), "blocked: rendered warning text missing")
need(/data-telem="capacity"[^>]*data-tone="bad"/.test(blockedHtml), "blocked: capacity warning button must have data-tone=\"bad\"")
need(blockedHtml.includes(">History<"), "blocked: History button must remain")

// 4. Guest redaction: no telemetry line, no capacity warning, no issue alerts, no History.
const guestHtml = renderBoard({
  quests: [deliveredToday, capacityBlockedQuest, stuckQuest],
  allQuests: [deliveredToday, capacityBlockedQuest, stuckQuest, otherWorkspaceBlocked],
  servers: hotServers,
  notes: [failedNote],
  guest: true,
})
need(!guestHtml.includes("gb-dev-line"), "guest: telemetry line must be hidden")
need(!guestHtml.includes('data-telem="capacity"'), "guest: capacity warning must be hidden")
need(!guestHtml.includes('data-telem="agents"'), "guest: agent telemetry must be hidden")
need(!guestHtml.includes("Work is waiting for server capacity"), "guest: capacity text must be redacted")
need(!guestHtml.includes("gb-alert-inline"), "guest: inline issue alerts must be hidden")
need(!guestHtml.includes(">History<"), "guest: History must be hidden")

// 5. Other-workspace exclusion: capacity delay in another workspace must never leak into this board.
const otherScopeTelem = computeBoardTelemetry({
  quests: [deliveredToday, otherWorkspaceBlocked],
  tasksByQuest: makeTasksMap([]),
  servers: hotServers,
  project,
  notes: [],
  now: NOW,
})
need(!otherScopeTelem.items.some(i => i.key === "capacity"), "other-workspace: computeBoardTelemetry must ignore other project quests")
const otherScopeHtml = renderBoard({
  quests: [deliveredToday],
  allQuests: [deliveredToday, otherWorkspaceBlocked],
  servers: hotServers,
})
need(!otherScopeHtml.includes('data-telem="capacity"'), "other-workspace: QuestsView must ignore allQuests for capacity warning")

// 6. Genuine issues alongside capacity delay: both issue alert and single capacity warning remain visible.
const issuesWithCapTelem = computeBoardTelemetry({
  quests: [deliveredToday, capacityBlockedQuest, stuckQuest, modelLimitQuest],
  tasksByQuest: makeTasksMap([]),
  servers: hotServers,
  project,
  notes: [failedNote],
  now: NOW,
})
need(issuesWithCapTelem.issues.stuck === 1 && issuesWithCapTelem.issues.modelLimits === 1 && issuesWithCapTelem.issues.failedNotes === 1 && issuesWithCapTelem.issues.total === 3,
  `issues+capacity: expected 3 genuine issues, got ${JSON.stringify(issuesWithCapTelem.issues)}`)
need(issuesWithCapTelem.items.filter(i => i.key === "capacity").length === 1,
  "issues+capacity: expected exactly 1 capacity warning alongside issues")
const issuesWithCapHtml = renderBoard({
  quests: [deliveredToday, capacityBlockedQuest, stuckQuest, modelLimitQuest],
  servers: hotServers,
  notes: [failedNote],
})
assertNoLoadButton(issuesWithCapHtml, "issues+capacity")
need(countMatches(issuesWithCapHtml, /data-telem="capacity"/g) === 1, "issues+capacity: expected 1 rendered capacity warning")
need(issuesWithCapHtml.includes("gb-alert-inline") && issuesWithCapHtml.includes("1 stuck") && issuesWithCapHtml.includes("1 at model limit") && issuesWithCapHtml.includes("1 note unanswered"),
  "issues+capacity: genuine issue alert summary must remain intact")
need(issuesWithCapHtml.includes(">History<") && issuesWithCapHtml.includes('data-telem="today"') && issuesWithCapHtml.includes('data-telem="first"') && issuesWithCapHtml.includes('data-telem="median"'),
  "issues+capacity: History and delivery metrics must remain")

// 7. Clearing the wait removes data-telem="capacity" while keeping delivery metrics and History.
const clearedTelem = computeBoardTelemetry({
  quests: [deliveredToday, runningQuest, clearedCapacityQuest],
  tasksByQuest: makeTasksMap([runningTask]),
  servers: hotServers,
  project,
  notes: [],
  now: NOW,
})
assertNoMachineTelemetry(clearedTelem, "cleared")
need(!clearedTelem.items.some(i => i.key === "capacity"), "cleared: capacity warning must clear when wait ends")
const clearedHtml = renderBoard({
  quests: [deliveredToday, runningQuest, clearedCapacityQuest],
  tasks: [runningTask],
  servers: hotServers,
})
assertNoLoadButton(clearedHtml, "cleared")
need(!clearedHtml.includes('data-telem="capacity"'), "cleared: rendered board must clear capacity warning")
need(clearedHtml.includes("1 agent active") && clearedHtml.includes(">History<") && clearedHtml.includes('data-telem="today"'),
  "cleared: agent activity, History, and delivery metrics must remain")

// 8. Empty-board header variant keeps TelemetryLine clean and preserves History.
const emptyHtml = renderBoard({ quests: [], servers: hotServers })
assertNoLoadButton(emptyHtml, "empty")
need(!emptyHtml.includes('data-telem="capacity"'), "empty: must not render capacity warning")
need(emptyHtml.includes(">History<"), "empty: History button must remain")

console.log("ok board-capacity-render")
