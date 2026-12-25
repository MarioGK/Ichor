/**
 * Comprehensive SSR + real-Chromium tests for the forged Quest Board (src/web/game/board.tsx & board.css):
 * 1. Every quest state in deploy/made-up.ts (owner full/small + strict guest redaction)
 * 2. All owner actions (Go, Put it live / Add it to the project, Try again, Resume, Start anyway,
 *    model choice + Other models, Change something, Add something, Pause, Stop, Open the quest,
 *    Thread links, Details, History, Show older)
 * 3. Dependency chain collapsing ("8 wait for Quest 11") + Today's wins row + folded Older done
 * 4. Developer telemetry strip (agents by server & model, server load, today live, 1st try %, median, ETA, alerts)
 * 5. Suggestion cards (model, servers, wish, offline, done, declined) & Open notes
 * 6. Real Chromium browser tests across 360, 390, 1440 px, dark & light themes:
 *    - zero horizontal overflow, >= 16px inputs, >= 44px phone tap targets
 *    - search filter, state counter filter, Leader filter, j/k/Enter/? keyboard navigation
 *    - localized live change highlight without scroll jump
 *    - 60 quests smooth under 4x CPU throttling (Emulation.setCPUThrottlingRate)
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { say, usual, usualWords } from "../../src/status.ts"
import type { Message, Project, Quest, Server, Task } from "../../src/types.ts"
import {
  buildChainGroups,
  computeBoardTelemetry,
  QuestCardView,
  QuestsView,
  SuggestionCardView,
} from "../../src/web/game/board.tsx"
import { findChromium } from "../logo-shots.ts"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function hasText(html: string, text: string): boolean {
  return html.includes(text) || html.includes(escapeHtml(text))
}

function countMatches(html: string, re: RegExp): number {
  return [...html.matchAll(re)].length
}

function stripClosedDetails(html: string, label: string): string {
  need(!/<details class="[^"]*quest-details[^"]*"[^>]*\bopen\b/.test(html), `${label}: quest-details must be closed at first`)
  return html.replace(/<details class="[^"]*quest-details[^"]*">[\s\S]*?<\/details>/g, "")
}

const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualAll = usual(quests, tasks, project.id)
const noopTell = () => true

const sampleServers: Server[] = [
  { id: "north", ssh: null, on: true, load: { at: NOW, online: true, cores: 8, load1: 2.4, freeGb: 20, totalGb: 32, diskGb: 180, turns: 4 } },
  { id: "south", ssh: "south.internal", on: true, load: { at: NOW, online: true, cores: 8, load1: 1.6, freeGb: 24, totalGb: 32, diskGb: 240, turns: 2 } },
]

// ==========================================================================
// PART 1: PURE SSR CHECKS (every state, actions, guest, chains, telemetry, suggestions)
// ==========================================================================

for (const q of quests) {
  const qTasks = tasks.filter(t => t.quest === q.id)
  const hero = q.hero ? leaderById.get(q.hero) : undefined
  const ownerStatus = say(q, qTasks, { ask: true, live: true, title: titleOf, now: NOW })
  const guestStatus = say(q, qTasks, { guest: true, ask: true, live: true, title: titleOf, now: NOW })

  for (const full of [true, false]) {
    const tag = `${q.id}[owner,${full ? "full" : "small"}]`
    const html = renderToStaticMarkup(createElement(QuestCardView, {
      q,
      tasks: qTasks,
      hero,
      project,
      usualMap: usualAll,
      titleOf,
      owner: true,
      full,
      tell: noopTell,
      now: NOW,
    }))

    need(hasText(html, ownerStatus.now), `${tag}: missing say().now`)
    need(hasText(html, ownerStatus.next), `${tag}: missing say().next`)
    need(hasText(html, ownerStatus.you), `${tag}: missing say().you`)
    need(html.includes('data-way=""'), `${tag}: missing data-way`)
    need(html.includes('data-way-start=""'), `${tag}: missing data-way-start`)
    need(html.includes('data-goal=""'), `${tag}: missing data-goal`)
    need(html.includes(`data-quest="${q.id}"`), `${tag}: missing data-quest`)
    need(html.includes(`data-state="${q.state}"`), `${tag}: missing data-state`)
    need(html.includes("face"), `${tag}: missing .face anchor`)
    for (const stepLabel of ["Plan", "Build", "Check", "Judge", "Live"]) {
      need(html.includes(`>${stepLabel}<`), `${tag}: missing step ${stepLabel}`)
    }

    const mainButtons = countMatches(html, /data-main-button=""/g)
    need(mainButtons <= 1, `${tag}: found ${mainButtons} main buttons`)
    if (ownerStatus.act) {
      need(mainButtons === 1, `${tag}: expected 1 main button for ${ownerStatus.act.what}`)
      need(hasText(html, ownerStatus.act.label), `${tag}: main button missing label "${ownerStatus.act.label}"`)
    } else {
      need(mainButtons === 0, `${tag}: expected 0 main buttons, got ${mainButtons}`)
    }

    const outsideDetails = stripClosedDetails(html, tag)
    if (q.why && q.why.length >= 16) {
      need(!hasText(outsideDetails, q.why), `${tag}: raw q.why leaked outside closed Details`)
      need(hasText(html, q.why), `${tag}: raw q.why should stay reachable inside closed Details`)
    }
    need(html.includes(`href="#w/${project.id}/quest/${q.id}"`), `${tag}: missing quest link`)
    need(html.includes("Open the quest"), `${tag}: missing Open the quest link`)
  }

  // Guest redaction check
  const gTag = `${q.id}[guest]`
  const guestHtml = renderToStaticMarkup(createElement(QuestCardView, {
    q,
    tasks: qTasks,
    hero,
    project,
    usualMap: usualAll,
    titleOf,
    owner: false,
    full: true,
    tell: noopTell,
    now: NOW,
  }))
  need(hasText(guestHtml, guestStatus.now), `${gTag}: missing guest say().now`)
  need(hasText(guestHtml, guestStatus.next), `${gTag}: missing guest say().next`)
  need(hasText(guestHtml, guestStatus.you), `${gTag}: missing guest say().you`)
  need(!guestHtml.includes("<button"), `${gTag}: guest must see no buttons`)
  need(!guestHtml.includes("Open the quest"), `${gTag}: guest must see no Open the quest link`)
  need(!guestHtml.includes(`#w/${project.id}/quest/`), `${gTag}: guest must see no quest link`)
  need(!guestHtml.includes("quest-details"), `${gTag}: guest must see no Details`)
  need(!guestHtml.includes("gk-sigil"), `${gTag}: guest must see no Leader sigil`)
  need(!guestHtml.includes("gb-step-time"), `${gTag}: guest must see no step times`)
  need(!guestHtml.includes("gb-usual"), `${gTag}: guest must see no usual times`)
  need(!guestHtml.includes("gb-age"), `${gTag}: guest must see no age`)
  need(!guestHtml.includes("Thread"), `${gTag}: guest must see no thread links`)
  need(!guestHtml.includes("Taken for granted") && !guestHtml.includes("What the Judge saw"), `${gTag}: guest must see no owner review lists`)
  if (q.why && q.why.length >= 16) {
    need(!hasText(guestHtml, q.why), `${gTag}: guest leaked raw q.why`)
  }
  for (const leaked of ["anvil", "spark", "quill", "reed", "north", "south", "west", "sable", "kestrel", "bramble", "vesper"]) {
    need(!guestHtml.toLowerCase().includes(leaked), `${gTag}: guest leaked owner detail "${leaked}"`)
  }
}

// Verify state-specific owner actions
{
  const renderCard = (key: string, over: { project?: Project; usualMap?: typeof usualAll; hideBuilt?: boolean } = {}) => {
    const q = byKey[key]!
    return renderToStaticMarkup(createElement(QuestCardView, {
      q,
      tasks: tasks.filter(t => t.quest === q.id),
      hero: q.hero ? leaderById.get(q.hero) : undefined,
      project: over.project ?? project,
      usualMap: over.usualMap ?? usualAll,
      titleOf,
      owner: true,
      full: true,
      hideBuilt: over.hideBuilt,
      tell: noopTell,
      now: NOW,
    }))
  }

  const askHtml = renderCard("asking")
  need(askHtml.includes(">Go<"), "asking: missing Go")
  need(askHtml.includes(">Change something<"), "asking: missing Change something")
  need(askHtml.includes(">Stop<"), "asking: missing Stop")
  need(askHtml.includes("Taken for granted") && askHtml.includes("What can go wrong"), "asking: missing review blocks")
  need(askHtml.includes(usualWords(usualAll.plan)!), "asking: missing usual range")

  const pushLive = renderCard("push_ask")
  need(pushLive.includes(">Put it live<") && pushLive.includes("What the Judge saw"), "push? (live): missing Put it live / Judge saw")

  const pushNoLive = renderCard("push_ask", { project: { ...project, live: undefined } })
  need(pushNoLive.includes(">Add it to the project<"), "push? (no live): missing Add it to the project")

  const stuckHtml = renderCard("stuck_rounds")
  need(stuckHtml.includes(">Try again<") && stuckHtml.includes(">Change something<") && stuckHtml.includes(">Stop<"), "stuck: missing actions")

  const pausedHtml = renderCard("paused_working")
  need(pausedHtml.includes(">Resume<") && pausedHtml.includes(">Add something<") && pausedHtml.includes(">Stop<"), "paused: missing actions")

  const stoppedHtml = renderCard("stopped")
  need(stoppedHtml.includes(">Try again<") && countMatches(stoppedHtml, /data-main-button=""/g) === 0, "stopped: wrong actions")

  const behindHtml = renderCard("working_behind")
  need(behindHtml.includes(">Start anyway<") && behindHtml.includes(">Pause<"), "working_behind: missing Start anyway / Pause")

  const wantsHtml = renderCard("working_wants")
  need(wantsHtml.includes(">Use anvil (high)<") && wantsHtml.includes("Other models") && wantsHtml.includes("at limit until"), "working_wants: missing model choice UI")

  const delivHtml = renderCard("delivered")
  need(hasText(delivHtml, byKey.delivered!.built!) && delivHtml.includes("Thread"), "delivered: missing built / Thread")
}

// Verify dependency chains ("8 wait for Quest 11"), Today's wins, Older done fold, Telemetry & Suggestions
{
  const chainedQuests: Quest[] = Array.from({ length: 8 }, (_, i) => ({
    id: `q-ch-${i}`,
    n: 100 + i,
    project: project.id,
    title: `Chained feature ${i + 1}`,
    goal: `Goal ${i + 1}`,
    state: "working",
    behind: [11, 14, 15],
    round: 1,
    at: NOW - (30 - i) * 60_000,
    events: [{ at: NOW - (30 - i) * 60_000, what: "posted" }, { at: NOW - (29 - i) * 60_000, what: "waits", cause: "quest" }],
  }))
  const todayWin: Quest = {
    ...byKey.delivered!,
    id: "q-win-today",
    n: 99,
    title: "Shipped today win",
    at: NOW - 40 * 60_000,
    ended: NOW - 10 * 60_000,
  }
  const allBoardQuests = [...quests, ...chainedQuests, todayWin]

  const chains = buildChainGroups(chainedQuests, allBoardQuests)
  need(chains.length === 1 && chains[0]!.kind === "chain" && chains[0]!.blockerN === 11 && chains[0]!.quests.length === 8,
    `Expected 1 chain of 8 behind Quest 11, got ${JSON.stringify(chains.map(c => c.kind))}`)

  const tasksByQ = new Map<string, Task[]>()
  for (const t of tasks) {
    const arr = tasksByQ.get(t.quest) ?? []
    arr.push(t)
    tasksByQ.set(t.quest, arr)
  }
  const telem = computeBoardTelemetry({
    quests: allBoardQuests,
    tasksByQuest: tasksByQ,
    servers: sampleServers,
    project,
    notes: [],
    usualMap: usualAll,
    now: NOW,
  })
  need(telem.activeAgents > 0, `Expected active agents > 0, got ${telem.activeAgents}`)
  need(telem.todayLiveCount === 1, `Expected 1 today live win, got ${telem.todayLiveCount}`)
  need(telem.firstTryPct === 100, `Expected 100% 1st try, got ${telem.firstTryPct}`)
  need(telem.medianMs !== undefined && telem.medianMs > 0, "Expected real median duration")
  need(telem.nextLive !== undefined, "Expected nextLive ETA from real usual()")
  need(telem.issues.stuck > 0 && telem.issues.modelLimits > 0, "Expected stuck and modelLimits issue counts")

  const openSuggestion: Message = {
    id: "m-sug-1",
    project: project.id,
    from: "god",
    text: "Use a stronger model for Judge.",
    at: NOW - 12 * 60_000,
    suggest: {
      key: "sug-judge",
      kind: "model",
      tier: "judge",
      was: "atelier/spark:medium",
      model: "atelier/quill:high",
      why: "Fewer round-2 retries.",
      state: "open",
    },
  }
  const openNote: Message = {
    id: "m-note-1",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Check print layout on mobile.",
    at: NOW - 5 * 60_000,
    note: "open",
  }

  const boardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: allBoardQuests,
    tasks,
    leaders,
    servers: sampleServers,
    project,
    notes: [openNote],
    suggestions: [openSuggestion],
    inRoom: false,
    chosen: "",
    guest: false,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))

  need(boardHtml.includes("gb-telemetry"), "owner board missing developer telemetry bar")
  need(boardHtml.includes("wait for Quest 11"), "owner board missing collapsed chain '8 wait for Quest 11'")
  need(boardHtml.includes("Show all 8"), "chain with 8 quests must offer Show all 8")
  need(boardHtml.includes("Live today") && boardHtml.includes("Shipped today win"), "owner board missing Live today row")
  need(boardHtml.includes('data-group="done" aria-expanded="false"'), "Older done must stay folded by default")
  need(boardHtml.includes("Model of the Judge") && boardHtml.includes(">Do it<"), "owner board missing open suggestion in Needs you")
  need(boardHtml.includes("Check print layout on mobile."), "owner board missing open note")
  need(boardHtml.includes("board-history") && boardHtml.includes(">History<"), "owner board missing History button")

  // Guest board redaction
  const guestBoardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: allBoardQuests,
    tasks,
    leaders,
    servers: sampleServers,
    project,
    notes: [],
    suggestions: [openSuggestion],
    inRoom: true,
    chosen: "",
    guest: true,
    now: NOW,
    tell: noopTell,
  }))
  need(!guestBoardHtml.includes("gb-telemetry"), "guest board must NOT show developer telemetry")
  need(!guestBoardHtml.includes("Model of the Judge"), "guest board must NOT show owner suggestions")
  need(!guestBoardHtml.includes("All Leaders"), "guest board must NOT show Leader filter")
  need(guestBoardHtml.includes("Waits for the owner"), "guest board must read Waits for the owner")
  need(!guestBoardHtml.includes("board-history"), "guest board must NOT show History button")

  // SuggestionCardView all kinds + offline + done/declined
  const wishSug: Message = {
    id: "m-sug-2",
    project: project.id,
    from: "god",
    text: "",
    at: NOW,
    suggest: { key: "w1", kind: "wish", target: "Ichor", text: "Add voice cues", why: "Helps hands-free.", state: "open" },
  }
  const srvSug: Message = {
    id: "m-sug-3",
    project: project.id,
    from: "god",
    text: "",
    at: NOW,
    suggest: { key: "s1", kind: "servers", rule: "only", servers: ["north"], wasRule: "any", wasServers: [], why: "Faster local cache.", state: "done", result: "Applied." },
  }
  const wishOfflineHtml = renderToStaticMarkup(createElement(SuggestionCardView, { m: wishSug, project, connected: false }))
  need(wishOfflineHtml.includes("Waiting for connection"), "offline suggestion missing waiting notice")
  const srvDoneHtml = renderToStaticMarkup(createElement(SuggestionCardView, { m: srvSug, project, connected: true }))
  need(srvDoneHtml.includes("Applied.") && srvDoneHtml.includes("Only north"), "done server suggestion missing diff/outcome")

  // Empty board
  const emptyHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: [],
    tasks: [],
    leaders: [],
    servers: sampleServers,
    project,
    notes: [],
    inRoom: false,
    chosen: "",
    guest: false,
    now: NOW,
    onHistory: () => {},
    tell: noopTell,
  }))
  need(emptyHtml.includes("The board is empty") && emptyHtml.includes(">History<"), "empty board missing empty state or History")
}

console.log("SSR checks passed (all states, guest redaction, chains, today wins, telemetry, suggestions).")

// ==========================================================================
// PART 2: REAL HEADLESS CHROMIUM TESTS (360 / 390 / 1440, dark & light,
//         filters, keyboard j/k/Enter/?, localized change, 60 quests @ 4x CPU)
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in game-board.ts.")
  process.exit(0)
}

const REPO = resolve(import.meta.dir, "../..")
const SHOTS_DIR = process.env.ICHOR_BOARD_SHOTS?.trim()
if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true })

const tmp = mkdtempSync("/tmp/ichor-game-board-")
const procs: Bun.Subprocess[] = []

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once("error", rej)
    s.listen(0, "127.0.0.1", () => {
      const a = s.address()
      const p = typeof a === "object" && a ? a.port : 0
      s.close(() => res(p))
    })
  })
}

// Build a standalone browser harness bundle importing src/web/game/board.tsx directly (zero edits to app.tsx/index.html!)
symlinkSync(join(REPO, "node_modules"), join(tmp, "node_modules"))
const harnessEntry = join(tmp, "harness.tsx")
writeFileSync(harnessEntry, `
import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { QuestsView } from ${JSON.stringify(join(REPO, "src/web/game/board.tsx"))}
import { KeysHelp, TipAnnouncer } from ${JSON.stringify(join(REPO, "src/web/game/kit.tsx"))}
import { byKey, leaders, NOW, project, quests as baseQuests, tasks as baseTasks } from ${JSON.stringify(join(REPO, "deploy/made-up.ts"))}

const M = 60_000

function makeDataset(mode: "small" | "busy60" | "empty") {
  if (mode === "empty") {
    return { quests: [], tasks: [], notes: [], suggestions: [] }
  }
  if (mode === "small") {
    const qs = [
      byKey.asking!,
      byKey.working_tasks!,
      { ...byKey.delivered!, id: "q-today-s1", n: 90, title: "Clean mobile reading header", at: NOW - 45 * M, ended: NOW - 15 * M },
    ]
    const ids = new Set(qs.map(q => q.id))
    return {
      quests: qs,
      tasks: baseTasks.filter(t => ids.has(t.quest)),
      notes: [],
      suggestions: [],
    }
  }
  // Realistic 60-quest board: ~20 open (2 needs-you + 5 running + 10 chained behind #11 + 3 other waits) + 4 today wins + 36 older done
  const openPick = [
    byKey.asking!,
    byKey.push_ask!,
    byKey.working_tasks!,
    byKey.working_checks_only!,
    byKey.judging_round2!,
    byKey.planning!,
    byKey.going!,
    byKey.posted_wait_room!,
    byKey.planning_wait_limit!,
    byKey.paused_working!,
  ]
  const chains = Array.from({ length: 10 }, (_, i) => ({
    id: "q-chain-11-" + i,
    n: 40 + i,
    project: project.id,
    title: [
      "Group bookmarks by tag and reading time",
      "Sync highlight colors across devices",
      "Export annotated quotes to markdown",
      "Remember sort order per reading folder",
      "Add keyboard shortcut for quick archive",
      "Show estimated reading minutes on cards",
      "Pin favorite study lists to the top",
      "Compact print stylesheet for study notes",
      "Warn before deleting a folder with notes",
      "Auto-save draft annotations offline",
    ][i]!,
    goal: "Follow-up improvement after quest 11.",
    state: "working" as const,
    behind: i < 8 ? [11, 14, 15] : [14],
    round: 1,
    at: NOW - (35 - i) * M,
    events: [{ at: NOW - (35 - i) * M, what: "posted" as const }, { at: NOW - (34 - i) * M, what: "waits" as const, cause: "quest" as const }],
  }))
  const todayWins = [
    { ...byKey.delivered!, id: "q-today-1", n: 35, title: "Offline draft autosave for notes", at: NOW - 180 * M, ended: NOW - 150 * M, events: undefined, pushed: NOW - 153 * M },
    { ...byKey.delivered!, id: "q-today-2", n: 36, title: "Quick keyboard search jump", at: NOW - 130 * M, ended: NOW - 95 * M, events: undefined, pushed: NOW - 98 * M },
    { ...byKey.delivered!, id: "q-today-3", n: 37, title: "Dark contrast pass on tabs", at: NOW - 75 * M, ended: NOW - 40 * M, events: undefined, pushed: NOW - 43 * M },
  ]
  const olderDone = [
    byKey.delivered_1!,
    byKey.delivered_2!,
    byKey.delivered_3!,
    byKey.delivered_4!,
    byKey.delivered_5!,
    byKey.delivered!,
    byKey.stopped!,
    ...Array.from({ length: 30 }, (_, i) => ({
      ...byKey.delivered!,
      id: "q-old-" + i,
      n: 100 + i,
      title: "Earlier shipped polish #" + (100 + i),
      hero: leaders[i % leaders.length]!.id,
      at: NOW - (1500 + i * 90) * M,
      ended: NOW - (1465 + i * 90) * M,
      events: undefined,
      pushed: NOW - (1468 + i * 90) * M,
    })),
  ]
  const allQ = [...openPick, ...chains, ...todayWins, ...olderDone]
  const notes = [
    { id: "m-n1", project: project.id, from: "you" as const, by: "owner", text: "Add weekly CSV export for study logs.", at: NOW - 6 * M, note: "open" as const },
  ]
  const suggestions = [
    {
      id: "m-s1",
      project: project.id,
      from: "god" as const,
      text: "",
      at: NOW - 14 * M,
      suggest: {
        key: "s-judge",
        kind: "model" as const,
        tier: "judge" as const,
        was: "atelier/spark:medium",
        model: "atelier/quill:high",
        why: "Cuts round-2 judge retries on UI quests.",
        state: "open" as const,
      },
    },
  ]
  return { quests: allQ, tasks: baseTasks, notes, suggestions }
}

const servers = [
  { id: "north", ssh: null, on: true, load: { at: NOW, online: true, cores: 8, load1: 2.2, freeGb: 19, totalGb: 32, diskGb: 160, turns: 3 } },
  { id: "south", ssh: "south.internal", on: true, load: { at: NOW, online: true, cores: 8, load1: 1.5, freeGb: 24, totalGb: 32, diskGb: 210, turns: 2 } },
]

function Harness() {
  const [mode, setMode] = useState<"small" | "busy60" | "empty">("busy60")
  const [guest, setGuest] = useState(false)
  const [data, setData] = useState(() => makeDataset("busy60"))
  const [opened, setOpened] = useState<string[]>([])
  const [orders, setOrders] = useState<string[]>([])

  useEffect(() => {
    ;(window as any).__boardTest = {
      setMode: (m: "small" | "busy60" | "empty", asGuest = false) => {
        setMode(m)
        setGuest(asGuest)
        setData(makeDataset(m))
      },
      mutateQuest: (id: string, nextState: string) => {
        setData(cur => ({
          ...cur,
          quests: cur.quests.map(q => q.id === id ? { ...q, state: nextState as any, round: q.round + 1 } : q),
        }))
      },
      getOpened: () => opened,
      getOrders: () => orders,
    }
  }, [opened, orders])

  return (
    <div className="gb-shell" style={{ height: "100dvh" }}>
      <header className="gb-topbar bar-top">
        <h2 className="gb-topbar-title">Lantern — Quests ({mode}{guest ? ", guest" : ""})</h2>
      </header>
      <div className="gb-panel panel">
        <QuestsView
          quests={data.quests}
          tasks={data.tasks}
          leaders={leaders}
          servers={servers}
          project={project}
          notes={data.notes}
          suggestions={data.suggestions}
          inRoom={guest}
          chosen=""
          guest={guest}
          now={NOW}
          onHistory={() => setOrders(o => [...o, "history"])}
          onOpenQuest={q => setOpened(o => [...o, q.id])}
          onSuggest={(id, what) => { setOrders(o => [...o, "suggest:" + id + ":" + what]); return true }}
          tell={(id, what) => { setOrders(o => [...o, id + ":" + what]); return true }}
        />
      </div>
      <TipAnnouncer />
      <KeysHelp />
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<Harness />)
`)

const built = await Bun.build({
  entrypoints: [harnessEntry],
  outdir: join(tmp, "dist"),
  target: "browser",
  format: "esm",
  publicPath: "/assets/",
})
need(built.success, `Failed to build browser harness: ${built.logs.map(l => l.message).join("\n")}`)

const distDir = join(tmp, "dist")
const styleCss = readFileSync(join(REPO, "src/web/style.css"), "utf8")
const kitCss = readFileSync(join(REPO, "src/web/game/kit.css"), "utf8")
const boardCss = readFileSync(join(REPO, "src/web/game/board.css"), "utf8")
const htmlPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Board Test</title><style>${styleCss}\n${kitCss}\n${boardCss}</style></head><body><div id="app"></div><script type="module" src="/assets/harness.js"></script></body></html>`

const port = await freePort()
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(req) {
    const p = new URL(req.url).pathname
    if (p.startsWith("/assets/")) {
      const f = Bun.file(join(distDir, p.slice("/assets/".length)))
      return new Response(f)
    }
    return new Response(htmlPage, { headers: { "content-type": "text/html; charset=utf-8" } })
  },
})

async function cleanup() {
  srv.stop(true)
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(200)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

try {
  const profileDir = join(tmp, "chrome")
  mkdirSync(profileDir, { recursive: true })
  const isHeadlessShell = basename(chromeBin).includes("headless")
  const chrome = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars",
    `--user-data-dir=${profileDir}`,
  ], { stdout: "pipe", stderr: "pipe" })
  procs.push(chrome)

  const wsUrl = await new Promise<string>((res, rej) => {
    let buf = ""
    const dec = new TextDecoder()
    const timer = setTimeout(() => rej(new Error("CDP timeout")), 15_000)
    ;(async () => {
      const reader = chrome.stderr.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value)
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) { clearTimeout(timer); res(m[1]!); return }
      }
      clearTimeout(timer); rej(new Error(`Chrome exited: ${buf}`))
    })()
  })

  const ws = new WebSocket(wsUrl)
  let nextId = 1
  const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  const pageErrors: string[] = []
  ws.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (m.method === "Runtime.exceptionThrown") {
      pageErrors.push(m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text ?? "exception")
    }
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.fail(new Error(m.error.message))
      else p.ok(m.result)
    }
  }
  await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error("WS failed")) })
  const send = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> =>
    new Promise((ok, fail) => { const id = nextId++; pending.set(id, { ok, fail }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) })

  const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
  const cdp = <T = any>(m: string, p: Record<string, unknown> = {}) => send<T>(m, p, sessionId)
  await cdp("Page.enable")
  await cdp("Runtime.enable")

  const evalPage = async <T = any>(expression: string): Promise<T> => {
    const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result?.value as T
  }
  const waitFor = async (expr: string, label: string, ms = 10_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await evalPage<boolean>(`Boolean(${expr})`)) return
      await Bun.sleep(35)
    }
    throw new Error(`Timeout waiting for ${label}${pageErrors.length ? `; pageErrors=${pageErrors.join(" | ")}` : ""}`)
  }
  const setViewport = async (w: number, h: number, mobile: boolean, theme: "dark" | "light") => {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile })
    await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
    await cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "no-preference" }],
    })
    await evalPage(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`)
    await Bun.sleep(220)
    await evalPage(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
  }
  const pressKey = async (key: string, code = key) => {
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, text: key.length === 1 ? key : "" })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code })
    await Bun.sleep(40)
  }
  const maybeShot = async (name: string) => {
    if (!SHOTS_DIR) return
    const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
    writeFileSync(join(SHOTS_DIR, name), Buffer.from(data, "base64"))
  }

  await setViewport(390, 844, true, "dark")
  await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/` })
  await waitFor(`document.querySelector(".gb-root")`, "board root")
  await Bun.sleep(120)

  // A. Check 360, 390, 1440 in dark & light: zero sideways overflow, >= 16px inputs, >= 44px phone targets
  for (const [w, h, mobile] of [[360, 800, true], [390, 844, true], [1440, 900, false]] as const) {
    for (const theme of ["dark", "light"] as const) {
      await setViewport(w, h, mobile, theme)
      const audit = await evalPage<{
        overflow: string[]
        smallInputs: string[]
        smallTargets: string[]
        chainVisible: boolean
        telemVisible: boolean
        aboveFoldOk: boolean
      }>(`(() => {
        const overflow = [];
        for (const el of [document.documentElement, document.body, document.querySelector(".gb-shell"), document.querySelector(".gb-panel"), document.querySelector(".gb-root")]) {
          if (!el) continue;
          if (el.scrollWidth > el.clientWidth + 1) {
            const culprits = [...el.querySelectorAll("*")].filter(c => c.getBoundingClientRect().right > el.getBoundingClientRect().right + 1).slice(0, 4).map(c => c.tagName + "." + c.className + "(" + Math.round(c.getBoundingClientRect().right) + ")");
            overflow.push(el.className + "(" + el.scrollWidth + ">" + el.clientWidth + "; " + culprits.join(",") + ")");
          }
        }
        const smallInputs = [];
        for (const el of document.querySelectorAll("input, select, textarea")) {
          const fs = parseFloat(getComputedStyle(el).fontSize);
          if (fs < 16) smallInputs.push(el.tagName + ":" + fs);
        }
        const smallTargets = [];
        if (${mobile}) {
          for (const el of document.querySelectorAll(".gb-counter, .gb-search, .gb-select, .gb-done-toggle, .gb-card [data-main-button]")) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.height < 43.5) smallTargets.push(el.className + ":" + Math.round(r.height));
          }
        }
        const hud = document.querySelector(".gb-hud-bar")?.getBoundingClientRect();
        const firstCard = document.querySelector(".gb-card")?.getBoundingClientRect();
        return {
          overflow,
          smallInputs,
          smallTargets,
          chainVisible: document.body.textContent.includes("wait for Quest 11"),
          telemVisible: Boolean(document.querySelector(".gb-telemetry")),
          aboveFoldOk: Boolean(hud && hud.top < ${h} && firstCard && firstCard.top < ${h}),
        };
      })()`)
      need(!audit.overflow.length, `${w}x${h} ${theme}: horizontal overflow: ${audit.overflow.join(", ")}`)
      need(!audit.smallInputs.length, `${w}x${h} ${theme}: inputs < 16px: ${audit.smallInputs.join(", ")}`)
      need(!audit.smallTargets.length, `${w}x${h} ${theme}: phone targets < 44px: ${audit.smallTargets.join(", ")}`)
      need(audit.chainVisible, `${w}x${h} ${theme}: chain 'wait for Quest 11' missing`)
      need(audit.telemVisible, `${w}x${h} ${theme}: developer telemetry missing`)
      need(audit.aboveFoldOk, `${w}x${h} ${theme}: HUD + first priority card must appear above the fold`)

      if (w === 390 || w === 1440) {
        await maybeShot(`after-60-${w}-${theme}.png`)
      }
    }
  }

  // Capture small & guest views too if SHOTS_DIR requested
  if (SHOTS_DIR) {
    await evalPage(`window.__boardTest.setMode("small", false)`)
    await Bun.sleep(100)
    await setViewport(390, 844, true, "dark")
    await maybeShot("after-small-390-dark.png")
    await setViewport(1440, 900, false, "dark")
    await maybeShot("after-small-1440-dark.png")

    await evalPage(`window.__boardTest.setMode("busy60", true)`)
    await Bun.sleep(100)
    await setViewport(390, 844, true, "dark")
    await maybeShot("after-guest-390-dark.png")
  }

  // B. Guest mode in browser: zero telemetry, zero quest buttons
  await evalPage(`window.__boardTest.setMode("busy60", true)`)
  await Bun.sleep(100)
  const guestAudit = await evalPage<{ hasTelem: boolean; cardBtns: number; hasForOwner: boolean }>(`(() => ({
    hasTelem: Boolean(document.querySelector(".gb-telemetry")),
    cardBtns: document.querySelectorAll(".gb-card button").length,
    hasForOwner: document.body.textContent.includes("Waits for the owner"),
  }))()`)
  need(!guestAudit.hasTelem && guestAudit.cardBtns === 0 && guestAudit.hasForOwner,
    `Guest browser audit failed: ${JSON.stringify(guestAudit)}`)

  // Restore busy60 owner mode at 1440 dark
  await evalPage(`window.__boardTest.setMode("busy60", false)`)
  await setViewport(1440, 900, false, "dark")
  await Bun.sleep(100)

  // C. Filter by typing, state counter, Leader select
  {
    await evalPage(`(() => {
      const inp = document.querySelector(".gb-search");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(inp, "chime");
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await Bun.sleep(80)
    const searchCount = await evalPage<number>(`document.querySelectorAll("[data-quest]").length`)
    need(searchCount === 1, `Search for 'chime' expected 1 matching quest, got ${searchCount}`)

    // Reset filter
    await evalPage(`document.querySelector(".gb-search-clear").click()`)
    await Bun.sleep(80)

    // Filter by Leader (Kestrel)
    await evalPage(`(() => {
      const sel = document.querySelector(".gb-select");
      sel.value = "lead-kestrel";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    })()`)
    await Bun.sleep(80)
    const kestrelCount = await evalPage<number>(`document.querySelectorAll("[data-quest]").length`)
    need(kestrelCount >= 1 && kestrelCount < 20, `Leader filter Kestrel expected subset of quests, got ${kestrelCount}`)

    // Reset back to All Leaders
    await evalPage(`(() => {
      const sel = document.querySelector(".gb-select");
      sel.value = "all";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    })()`)
    await Bun.sleep(80)
  }

  // D. Keyboard navigation: j inside search does not steal focus; blur/Escape then j, k, Enter, ?
  {
    await evalPage(`document.querySelector(".gb-search").focus()`)
    await pressKey("j", "KeyJ")
    const selWhileTyping = await evalPage<string | null>(`document.querySelector('[data-quest][data-selected="true"]')?.getAttribute("data-quest") ?? null`)
    need(!selWhileTyping, "Typing j inside search input must not trigger quest selection")
    await evalPage(`document.activeElement?.blur()`)
    await Bun.sleep(40)

    await pressKey("j", "KeyJ")
    const sel1 = await evalPage<string | null>(`document.querySelector('[data-quest][data-selected="true"]')?.getAttribute("data-quest") ?? null`)
    need(!!sel1, "Pressing j must select the first quest")
    await pressKey("j", "KeyJ")
    const sel2 = await evalPage<string | null>(`document.querySelector('[data-quest][data-selected="true"]')?.getAttribute("data-quest") ?? null`)
    need(!!sel2 && sel2 !== sel1, `Pressing j again must move selection (was ${sel1}, now ${sel2})`)
    await pressKey("k", "KeyK")
    const selBack = await evalPage<string | null>(`document.querySelector('[data-quest][data-selected="true"]')?.getAttribute("data-quest") ?? null`)
    need(selBack === sel1, `Pressing k must return selection to ${sel1}, got ${selBack}`)
    await pressKey("Enter", "Enter")
    const opened = await evalPage<string[]>(`window.__boardTest.getOpened()`)
    need(opened.includes(sel1!), `Pressing Enter must open selected quest ${sel1}, opened=${JSON.stringify(opened)}`)

    // ? opens KeysHelp sheet, Escape closes it
    await pressKey("?", "Slash")
    await Bun.sleep(80)
    const helpOpen = await evalPage<boolean>(`Boolean(document.querySelector(".gk-sheet"))`)
    need(helpOpen, "Pressing ? must open KeysHelp sheet")
    await pressKey("Escape", "Escape")
    await Bun.sleep(80)
    const helpClosed = await evalPage<boolean>(`!document.querySelector(".gk-sheet")`)
    need(helpClosed, "Pressing Escape must close KeysHelp sheet")
  }

  // E. Localized change highlight (only the mutated quest flashes, scrollTop stays stable)
  {
    const beforeScroll = await evalPage<number>(`document.querySelector(".gb-panel").scrollTop`)
    await evalPage(`window.__boardTest.mutateQuest("q-working", "judging")`)
    await Bun.sleep(100)
    const changed = await evalPage<{ ids: string[]; scroll: number }>(`(() => ({
      ids: [...document.querySelectorAll('[data-quest][data-changed="true"]')].map(e => e.getAttribute("data-quest")),
      scroll: document.querySelector(".gb-panel").scrollTop,
    }))()`)
    need(changed.ids.length === 1 && changed.ids[0] === "q-working", `Expected only q-working to flash changed, got ${JSON.stringify(changed.ids)}`)
    need(Math.abs(changed.scroll - beforeScroll) <= 2, `Scroll jumped on localized update (${beforeScroll} -> ${changed.scroll})`)
  }

  // F. 60 quests smoothness under 4x CPU throttling
  {
    await setViewport(390, 844, true, "dark")
    await cdp("Emulation.setCPUThrottlingRate", { rate: 4 })
    const perf = await evalPage<{ frames: number; medianMs: number; p90Ms: number; maxMs: number }>(`new Promise(resolve => {
      const panel = document.querySelector(".gb-panel");
      const deltas = [];
      let last = performance.now();
      let step = 0;
      function tick(now) {
        deltas.push(now - last);
        last = now;
        panel.scrollTop = (step % 2 === 0 ? 180 : 360) + step * 12;
        step++;
        if (step < 24) requestAnimationFrame(tick);
        else {
          deltas.shift();
          deltas.sort((a, b) => a - b);
          resolve({
            frames: deltas.length,
            medianMs: Math.round(deltas[Math.floor(deltas.length * 0.5)] * 10) / 10,
            p90Ms: Math.round(deltas[Math.floor(deltas.length * 0.9)] * 10) / 10,
            maxMs: Math.round(deltas[deltas.length - 1] * 10) / 10,
          });
        }
      }
      requestAnimationFrame(tick);
    })`)
    await cdp("Emulation.setCPUThrottlingRate", { rate: 1 })
    console.log(`60-quest 4x CPU scroll perf: median=${perf.medianMs}ms p90=${perf.p90Ms}ms max=${perf.maxMs}ms (${perf.frames} frames)`)
    need(perf.medianMs < 40, `60-quest scroll under 4x CPU too slow: median=${perf.medianMs}ms`)
  }

  console.log("Browser checks passed (360/390/1440 dark & light, filters, keyboard, localized change, 60q @ 4x CPU).")
} finally {
  await cleanup()
}
