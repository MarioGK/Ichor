/**
 * SSR & fixture checks for "This one first" across every page and "Start anyway" only in Quest Page Details:
 * - Board (QuestsView, standalone QuestCardView, collapsed waiting ChainPlate)
 * - Chat (QuestLineView, collapsed and unfolded)
 * - Quest page (QuestPageView, closed Details and opened Details)
 * - Map sheet (AtlasSheetView) & Orders (src/web/quest.tsx)
 *
 * Covers all 7 states/modes:
 *   waiting and not first, first with two that moved up, moved up,
 *   waiting only for room, running, guest, archived.
 * Also checks: single-colour First icon, exact say() sentence, board order for 14 waiting quests,
 * collapsed waiting group visibility, cross-God mark replacement, Details shown even when
 * "Start anyway" is its only content, phone-data.ts 14-quest dataset, and 44px phone tap CSS.
 */
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { canBeFirst, say, WAIT_PLACE } from "../../src/status.ts"
import type { Message, Project, Quest, Task } from "../../src/types.ts"
import { AtlasSheetView, type SheetData } from "../../src/web/atlas/sheet.tsx"
import { QuestCardView, QuestsView } from "../../src/web/game/board.tsx"
import { QuestLineView } from "../../src/web/game/chat.tsx"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { Orders } from "../../src/web/quest.tsx"
import { leaders, NOW, project } from "../made-up.ts"
import { seedPhoneDb } from "../phone-data.ts"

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

const hasText = (html: string, text: string) => html.includes(text) || html.includes(escapeHtml(text))
const countRe = (html: string, re: RegExp) => [...html.matchAll(re)].length
const noop = () => {}
const noopTell = () => true

const M = 60_000
const ago = (mins: number) => NOW - mins * M

const archivedProject: Project = { ...project, id: "lantern-arch", name: "Lantern Archived", archived: ago(120) }
const otherProject: Project = { ...project, id: "cinder", name: "Cinder" }

const mkTask = (quest: string, n: number, state: Task["state"], extra: Partial<Task> = {}): Task => ({
  id: `${quest}-t${n}`,
  quest,
  n,
  title: `Part ${n} of ${quest}`,
  plain: `Build part ${n}.`,
  brief: `Complete part ${n}.`,
  role: "builder",
  after: [],
  state,
  tries: state === "running" ? 1 : 0,
  ...extra,
})

// Running blocker quest #14.
const qRunning: Quest = {
  id: "qf-run",
  n: 14,
  project: project.id,
  title: "Redesign weekly reading chart",
  goal: "Redesign the weekly reading chart cleanly.",
  state: "working",
  hero: leaders[0]!.id,
  round: 1,
  at: ago(50),
  events: [
    { at: ago(50), what: "posted" },
    { at: ago(45), what: "planned" },
    { at: ago(44), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
  ],
}
const tRunning: Task = mkTask(qRunning.id, 1, "running", {
  run: { server: "north", thread: "th-run-1", link: "", model: "atelier/spark:medium", started: ago(44) },
})

// Waiting behind another quest and NOT first — with NO why/events/runs/plan/commit/learned
// so Details has ONLY "Start anyway" as its content!
const qBehindBare: Quest = {
  id: "qf-behind-bare",
  n: 85,
  project: project.id,
  title: "Add printable monthly summary",
  goal: "Add a printable monthly summary.",
  state: "working",
  behind: [14],
  round: 1,
  at: ago(20),
}
const tBehindBare: Task = mkTask(qBehindBare.id, 1, "waiting")

// Full line of 14 waiting quests (#71..#84):
// - #84 waits for #81 and #82 and is marked First (first.with = [81, 82])
// - #81 and #82 moved up for #84 (firstFor = 84), waiting for room
// - #80 has a very long title
// - #71..#79, #83 wait only for room
const lineQuests: Quest[] = []
const lineTasks: Task[] = []
for (let i = 0; i < 14; i++) {
  const n = 71 + i
  const id = `qf-line-${i + 1}`
  const isFirstQ = n === 84
  const isMovedQ = n === 81 || n === 82
  const title = n === 80
    ? "Reorganize the multi-column archive sidebar, keyboard shortcut overlay, and print layout headers without crowding narrow phone screens"
    : isFirstQ
      ? "Instant filtered shelf built on format and cache"
      : isMovedQ
        ? `Moved-up foundation quest ${n}`
        : `Queued waiting quest ${n}`
  const q: Quest = {
    id,
    n,
    project: project.id,
    title,
    goal: isFirstQ ? "Build on quests 81 and 82: instant filtered shelf." : `Complete quest ${n}.`,
    state: "working",
    round: 1,
    at: ago(40 - i),
    ...(isFirstQ
      ? {
          behind: [81, 82],
          after: [81, 82],
          first: { at: ago(2), with: [81, 82] },
          why: "After quests 81 and 82.",
          events: [
            { at: ago(40 - i), what: "posted" },
            { at: ago(38 - i), what: "planned" },
            { at: ago(36 - i), what: "waits", cause: "quest", why: "After quests 81 and 82." },
          ],
        }
      : {
          ...(isMovedQ ? { firstFor: 84 } : {}),
          why: WAIT_PLACE,
          events: [
            { at: ago(40 - i), what: "posted" },
            { at: ago(38 - i), what: "planned" },
            { at: ago(36 - i), what: "waits", cause: "room", why: WAIT_PLACE },
          ],
        }),
  }
  lineQuests.push(q)
  lineTasks.push(mkTask(id, 1, "waiting"))
}

const qFirst = lineQuests.find(q => q.n === 84)!
const qMoved1 = lineQuests.find(q => q.n === 81)!
const qMoved2 = lineQuests.find(q => q.n === 82)!
const qRoomOnly = lineQuests.find(q => q.n === 71)!
const allQuests = [qRunning, qBehindBare, ...lineQuests]
const allTasks = [tRunning, tBehindBare, ...lineTasks]
const titleByN = new Map(allQuests.map(q => [q.n, q.title]))
const titleOf = (n: number) => titleByN.get(n)

const expectedFirstSentence = say(qFirst, [lineTasks[13]!], { ask: true, live: true, title: titleOf, now: NOW }).now
const expectedMovedSentence = say(qMoved1, [lineTasks[10]!], { ask: true, live: true, title: titleOf, now: NOW }).now
need(
  expectedFirstSentence === "First in line. Waits for quests 81 and 82, which moved up with it.",
  `Unexpected first say() sentence: ${expectedFirstSentence}`,
)
need(
  expectedMovedSentence === "Moved up for quest 84. Gets the next free place.",
  `Unexpected moved-up say() sentence: ${expectedMovedSentence}`,
)

// Helper assertions across all four surfaces.
function renderBoardCard(q: Quest, opts: { owner?: boolean; locked?: boolean; expandable?: boolean; defaultExpanded?: boolean; pool?: Quest[] } = {}) {
  return renderToStaticMarkup(createElement(QuestCardView, {
    q,
    tasks: allTasks.filter(t => t.quest === q.id),
    project: opts.locked ? archivedProject : project,
    allQuests: opts.pool ?? allQuests,
    titleOf,
    owner: opts.owner ?? true,
    locked: opts.locked ?? false,
    full: true,
    expandable: opts.expandable ?? false,
    defaultExpanded: opts.defaultExpanded,
    tell: noopTell,
    now: NOW,
  }))
}

function renderChatCard(q: Quest, opts: { owner?: boolean; locked?: boolean; unfold?: boolean } = {}) {
  const histMsg: Message | undefined = opts.unfold
    ? { id: `h-${q.id}`, project: q.project, from: "god", quest: q.id, text: "Queued update.", at: ago(10) }
    : undefined
  return renderToStaticMarkup(createElement(QuestLineView, {
    q,
    tasks: allTasks.filter(t => t.quest === q.id),
    project: opts.locked ? archivedProject : project,
    titleOf,
    history: histMsg ? [histMsg] : [],
    focusedMsgId: histMsg?.id,
    owner: opts.owner ?? true,
    locked: opts.locked ?? false,
    tell: noopTell,
    now: NOW,
  }))
}

function renderQuestPage(q: Quest, opts: { guest?: boolean; locked?: boolean; target?: string; pool?: Quest[] } = {}) {
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: allTasks.filter(t => t.quest === q.id),
    quests: opts.pool ?? allQuests,
    allTasks,
    project: opts.locked ? archivedProject : project,
    leaders,
    users: [],
    media: [],
    titleOf,
    locked: opts.locked ?? false,
    guest: opts.guest ?? false,
    backTo: `w/${project.id}/board`,
    backLabel: "Back to the quest board",
    backShort: "Board",
    target: opts.target,
    now: NOW,
    tell: noopTell,
  }))
}

function renderSheet(q: Quest, opts: { archived?: boolean } = {}) {
  const qTasks = allTasks.filter(t => t.quest === q.id)
  const status = say(q, qTasks, {
    ask: project.push === "ask",
    live: !!project.live,
    archived: !!opts.archived,
    title: titleOf,
    now: NOW,
  })
  const data: SheetData = {
    kind: "quest",
    quest: q,
    tasks: qTasks,
    status,
    archived: !!opts.archived,
  }
  return renderToStaticMarkup(createElement(AtlasSheetView, {
    data,
    open: true,
    canClose: true,
    onClose: noop,
    onTell: noopTell,
    onAct: noop,
    onSelectQuest: noop,
  }))
}

// ==========================================================================
// 1. ALL 7 CASES ACROSS BOARD CARD, CHAT, QUEST PAGE, AND ATLAS SHEET
// ==========================================================================

// 1a. Waiting behind and NOT first (qBehindBare)
{
  // Board card (standalone and expandable-open): exactly ONE "This one first", NO "First" sign, NO "Start anyway"
  for (const [label, html] of [
    ["board standalone", renderBoardCard(qBehindBare)],
    ["board expanded row", renderBoardCard(qBehindBare, { expandable: true, defaultExpanded: true })],
  ] as const) {
    need(countRe(html, />This one first</g) === 1, `${label}: expected exactly 1 'This one first', got ${countRe(html, />This one first</g)}`)
    need(!html.includes("data-first-mark"), `${label}: non-first quest must not show First sign`)
    need(!html.includes(">Start anyway<"), `${label}: Start anyway must not appear on board cards`)
  }

  // Chat row (collapsed and unfolded): exactly ONE "This one first", NO "First" sign, NO "Start anyway"
  for (const [label, html] of [
    ["chat collapsed", renderChatCard(qBehindBare)],
    ["chat unfolded", renderChatCard(qBehindBare, { unfold: true })],
  ] as const) {
    need(countRe(html, />This one first</g) === 1, `${label}: expected exactly 1 'This one first', got ${countRe(html, />This one first</g)}`)
    need(!html.includes("data-first-mark"), `${label}: non-first quest must not show First sign`)
    need(!html.includes(">Start anyway<"), `${label}: Start anyway must not appear in chat`)
  }

  // Quest page (closed): has "This one first" (once per viewport controls row), NO "Start anyway" outside Details,
  // AND Details disclosure exists even though qBehindBare has NO why/events/runs/plan/commit/learned!
  const qpClosed = renderQuestPage(qBehindBare)
  need(qpClosed.includes(">This one first<"), "quest page (behind): missing 'This one first'")
  need(countRe(qpClosed, />This one first</g) <= 2, "quest page (behind): 'This one first' must appear at most once per layout row")
  need(!qpClosed.includes(">Start anyway<"), "quest page (behind, closed): Start anyway must not be visible before opening Details")
  need(qpClosed.includes('data-target="details"'), "quest page (behind bare): Developer details must appear even when Start anyway is its only content")
  need(!qpClosed.includes("data-first-mark"), "quest page (behind): must not show First sign")

  // Quest page (opened Details): HAS "Start anyway" inside devDetailsSection with one short line on what it does
  const qpDetails = renderQuestPage(qBehindBare, { target: "details" })
  need(qpDetails.includes('data-target="anyway"'), "quest page (behind details): missing Start anyway block inside Details")
  need(qpDetails.includes(">Start anyway<"), "quest page (behind details): missing Start anyway button inside Details")
  need(qpDetails.includes("without waiting for the quests it depends on"), "quest page (behind details): missing short line explaining Start anyway")

  const stopped = { ...qBehindBare, behindStopped: [14] }
  need(!renderQuestPage(stopped).includes(">Start anyway<"), "stopped dependency must not add Start anyway above Details")
  need(renderQuestPage(stopped, { target: "details" }).includes('data-target="anyway"'), "stopped dependency keeps Start anyway in Details")

  // Atlas sheet & Orders: exactly ONE "This one first", NO "Start anyway"
  const sheetHtml = renderSheet(qBehindBare)
  need(countRe(sheetHtml, />This one first</g) === 1, `sheet (behind): expected exactly 1 'This one first', got ${countRe(sheetHtml, />This one first</g)}`)
  need(!sheetHtml.includes(">Start anyway<"), "sheet (behind): Start anyway must not appear in sheet")
  need(!sheetHtml.includes("data-first-mark"), "sheet (behind): must not show First sign")

  const ordersAlone = renderToStaticMarkup(createElement(Orders, { q: qBehindBare, full: true, tell: noopTell }))
  need(countRe(ordersAlone, />This one first</g) === 1, "Orders (behind, no mainAction): expected 1 'This one first'")
  need(!ordersAlone.includes(">Start anyway<"), "Orders (behind): Start anyway must not appear in Orders")
  const ordersWithMain = renderToStaticMarkup(createElement(Orders, { q: qBehindBare, full: true, tell: noopTell, mainAction: "first" }))
  need(!ordersWithMain.includes(">This one first<"), "Orders (mainAction='first'): must not duplicate 'This one first'")
}

// 1b. First with two that moved up (qFirst, #84)
{
  for (const [label, html] of [
    ["board card", renderBoardCard(qFirst)],
    ["board row", renderBoardCard(qFirst, { expandable: true })],
    ["chat row", renderChatCard(qFirst)],
    ["quest page closed", renderQuestPage(qFirst)],
    ["sheet", renderSheet(qFirst)],
  ] as const) {
    need(html.includes('data-first-mark=""') && html.includes(">First<"), `${label} (first): missing First sign`)
    need(hasText(html, expectedFirstSentence), `${label} (first): missing say() sentence "${expectedFirstSentence}"`)
    need(!html.includes(">This one first<"), `${label} (first): already-first quest must not show 'This one first'`)
    need(!html.includes(">Start anyway<"), `${label} (first): must not show Start anyway outside Details`)
  }
  // Opened Details of qFirst STILL has Start anyway because qFirst waits behind [81, 82].
  const qpFirstDetails = renderQuestPage(qFirst, { target: "details" })
  need(qpFirstDetails.includes(">Start anyway<"), "quest page (first, details open): waiting-behind first quest must still offer Start anyway in Details")
}

// 1c. Moved up (qMoved1, #81)
{
  for (const [label, html] of [
    ["board card", renderBoardCard(qMoved1)],
    ["chat row", renderChatCard(qMoved1)],
    ["quest page closed", renderQuestPage(qMoved1)],
    ["sheet", renderSheet(qMoved1)],
  ] as const) {
    need(!html.includes("data-first-mark"), `${label} (moved up): must NOT show a second loud First sign`)
    need(hasText(html, expectedMovedSentence), `${label} (moved up): missing say() sentence "${expectedMovedSentence}"`)
    need(html.includes(">This one first<"), `${label} (moved up): moved-up quest can still be chosen first`)
    need(!html.includes(">Start anyway<"), `${label} (moved up): must not show Start anyway`)
  }
  need(!renderQuestPage(qMoved1, { target: "details" }).includes(">Start anyway<"),
    "quest page (moved up, room only, details): must not show Start anyway when not behind others")
}

// 1d. Waiting only for room (qRoomOnly, #71)
{
  for (const [label, html] of [
    ["board card", renderBoardCard(qRoomOnly)],
    ["board row", renderBoardCard(qRoomOnly, { expandable: true, defaultExpanded: true })],
    ["chat row", renderChatCard(qRoomOnly)],
    ["sheet", renderSheet(qRoomOnly)],
  ] as const) {
    need(countRe(html, />This one first</g) === 1, `${label} (room wait): expected exactly 1 'This one first'`)
    need(!html.includes("data-first-mark"), `${label} (room wait): must not show First sign`)
    need(!html.includes(">Start anyway<"), `${label} (room wait): must not show Start anyway`)
  }
  const qpRoom = renderQuestPage(qRoomOnly)
  need(qpRoom.includes(">This one first<"), "quest page (room wait): missing 'This one first'")
  need(!renderQuestPage(qRoomOnly, { target: "details" }).includes(">Start anyway<"),
    "quest page (room wait, details): Start anyway is only for quests waiting behind others")
}

// 1e. Running (qRunning, #14)
{
  for (const [label, html] of [
    ["board card", renderBoardCard(qRunning)],
    ["chat row", renderChatCard(qRunning)],
    ["quest page closed", renderQuestPage(qRunning)],
    ["quest page details", renderQuestPage(qRunning, { target: "details" })],
    ["sheet", renderSheet(qRunning)],
  ] as const) {
    need(!html.includes(">This one first<"), `${label} (running): running quest must not show 'This one first'`)
    need(!html.includes("data-first-mark"), `${label} (running): running quest must not show First sign`)
    need(!html.includes(">Start anyway<"), `${label} (running): running quest must not show Start anyway`)
  }
}

// 1f. Guest: NO button, NO First sign, NO Start anyway
{
  for (const q of [qBehindBare, qFirst, qMoved1, qRoomOnly]) {
    for (const [label, html] of [
      [`board[${q.id}]`, renderBoardCard(q, { owner: false })],
      [`chat[${q.id}]`, renderChatCard(q, { owner: false })],
      [`quest[${q.id}]`, renderQuestPage(q, { guest: true })],
      [`quest-details[${q.id}]`, renderQuestPage(q, { guest: true, target: "details" })],
    ] as const) {
      need(!html.includes(">This one first<"), `guest ${label}: must not show 'This one first'`)
      need(!html.includes("data-first-mark"), `guest ${label}: must not show First sign`)
      need(!html.includes(">Start anyway<"), `guest ${label}: must not show Start anyway`)
      need(!hasText(html, expectedFirstSentence), `guest ${label}: must not show First sentence`)
      need(!hasText(html, expectedMovedSentence), `guest ${label}: must not show moved-up sentence`)
    }
  }
}

// 1g. Archived workspace: NO button, NO First sign, NO Start anyway
{
  for (const q of [qBehindBare, qFirst, qMoved1, qRoomOnly]) {
    const archQ: Quest = { ...q, project: archivedProject.id }
    for (const [label, html] of [
      [`board[${q.id}]`, renderBoardCard(archQ, { locked: true })],
      [`chat[${q.id}]`, renderChatCard(archQ, { locked: true })],
      [`quest[${q.id}]`, renderQuestPage(archQ, { locked: true })],
      [`quest-details[${q.id}]`, renderQuestPage(archQ, { locked: true, target: "details" })],
      [`sheet[${q.id}]`, renderSheet(archQ, { archived: true })],
    ] as const) {
      need(!html.includes(">This one first<"), `archived ${label}: must not show 'This one first'`)
      need(!html.includes("data-first-mark"), `archived ${label}: must not show First sign`)
      need(!html.includes(">Start anyway<"), `archived ${label}: must not show Start anyway`)
    }
  }
}

// ==========================================================================
// 2. BOARD ORDER: 14 WAITING QUESTS, COLLAPSED WAITING GROUP, AND CROSS-GOD MARK
// ==========================================================================

{
  // 2a. Board with the full line of 14 waiting quests: #84 on top, directly followed by #81 and #82, then the rest.
  const boardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: [qRunning, ...lineQuests],
    allQuests: [qRunning, ...lineQuests],
    tasks: allTasks,
    leaders,
    project,
    notes: [],
    chosen: "",
    guest: false,
    now: NOW,
    tell: noopTell,
  }))
  need(!boardHtml.includes(">Start anyway<"), "board (14 waiting): Start anyway must never appear on the board")
  need(boardHtml.includes('data-first-mark=""') && boardHtml.includes(">First<"), "board (14 waiting): missing First sign")
  need(hasText(boardHtml, expectedFirstSentence), "board (14 waiting): missing first sentence")
  need(hasText(boardHtml, expectedMovedSentence), "board (14 waiting): missing moved-up sentence")

  const waitIdx = boardHtml.indexOf('aria-label="Waiting"')
  need(waitIdx > 0, "board (14 waiting): missing Waiting section")
  const waitSection = boardHtml.slice(waitIdx)
  const waitIds = [...waitSection.matchAll(/data-quest="([^"]+)"/g)].map(m => m[1]!)
  need(waitIds.length === 14, `board (14 waiting): expected 14 waiting rows, got ${waitIds.length}`)
  need(waitIds[0] === qFirst.id, `board (14 waiting): chosen quest must be first, got ${waitIds[0]}`)
  need(waitIds[1] === qMoved1.id && waitIds[2] === qMoved2.id,
    `board (14 waiting): moved-up quests must directly follow chosen quest, got ${waitIds.slice(0, 4).join(", ")}`)

  // Exactly 13 waiting quests (all except qFirst) have 'This one first'.
  const firstBtnCount = countRe(waitSection, />This one first</g)
  need(firstBtnCount === 13, `board (14 waiting): expected 13 'This one first' buttons, got ${firstBtnCount}`)

  // 2b. Collapsed waiting group (5 quests sharing blocker #14): first & moved-up stay visible while collapsed,
  //     and rows show 'This one first' (never 'Start anyway').
  const chainQuests: Quest[] = [
    { id: "qch-1", n: 91, project: project.id, title: "Chain item 1", goal: "g", state: "working", behind: [14], round: 1, at: ago(25) },
    { id: "qch-2", n: 92, project: project.id, title: "Chain item 2", goal: "g", state: "working", behind: [14], round: 1, at: ago(24), firstFor: 95 },
    { id: "qch-3", n: 93, project: project.id, title: "Chain item 3", goal: "g", state: "working", behind: [14], round: 1, at: ago(23) },
    { id: "qch-4", n: 94, project: project.id, title: "Chain item 4", goal: "g", state: "working", behind: [14], round: 1, at: ago(22) },
    { id: "qch-5", n: 95, project: project.id, title: "Chain item 5 first", goal: "g", state: "working", behind: [14, 92], first: { at: ago(1), with: [92] }, round: 1, at: ago(21) },
  ]
  const chainBoardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: [qRunning, ...chainQuests],
    allQuests: [qRunning, ...chainQuests],
    tasks: [tRunning],
    leaders,
    project,
    notes: [],
    chosen: "",
    guest: false,
    now: NOW,
    tell: noopTell,
  }))
  need(chainBoardHtml.includes("5</strong> wait for Quest 14"), "chain board: expected collapsed waiting group of 5")
  need(chainBoardHtml.includes("Show all 5"), "chain board: group must start collapsed")
  need(!chainBoardHtml.includes(">Start anyway<"), "chain board: Start anyway must not appear in waiting group rows")
  const chainStart = chainBoardHtml.indexOf('data-chain="14"')
  const chainSlice = chainBoardHtml.slice(chainStart)
  const visibleChainIds = [...chainSlice.matchAll(/data-quest="([^"]+)"/g)].map(m => m[1]!)
  need(visibleChainIds.length === 3, `chain board: expected 3 visible preview rows when collapsed, got ${visibleChainIds.length}`)
  need(visibleChainIds[0] === "qch-5" && visibleChainIds[1] === "qch-2",
    `chain board: first (qch-5) and moved-up (qch-2) must stay visible on top of collapsed group, got ${visibleChainIds.join(", ")}`)
  need(chainSlice.includes('data-first-mark=""') && chainSlice.includes(">First<"), "chain board: missing First sign on chosen row")
  need(countRe(chainSlice, />This one first</g) === 2, "chain board: other visible waiting rows must offer 'This one first'")

  // 2c. Cross-God priority: when another God holds a newer first mark, the old God's sign goes away by itself.
  const newerOtherGodFirst: Quest = {
    id: "q-other-first",
    n: 201,
    project: otherProject.id,
    title: "Urgent quest at another God",
    goal: "Urgent work in Cinder.",
    state: "working",
    first: { at: NOW - 10_000, with: [] },
    why: WAIT_PLACE,
    round: 1,
    at: ago(5),
    events: [{ at: ago(5), what: "posted" }, { at: ago(4), what: "waits", cause: "room", why: WAIT_PLACE }],
  }
  const crossPool = [qRunning, ...lineQuests, newerOtherGodFirst]
  const oldGodBoardHtml = renderToStaticMarkup(createElement(QuestsView, {
    quests: [qRunning, ...lineQuests],
    allQuests: crossPool,
    tasks: allTasks,
    leaders,
    project,
    projects: [project, otherProject],
    notes: [],
    chosen: "",
    guest: false,
    now: NOW,
    tell: noopTell,
  }))
  need(!oldGodBoardHtml.includes("data-first-mark"), "cross-God board: old God must lose First sign when another God has a newer first mark")
  need(!hasText(oldGodBoardHtml, expectedFirstSentence), "cross-God board: old God must lose First sentence when another God has a newer first mark")
  const oldGodPageHtml = renderQuestPage(qFirst, { pool: crossPool })
  need(!oldGodPageHtml.includes("data-first-mark"), "cross-God quest page: old quest must lose First sign when another God has a newer first mark")
}

// ==========================================================================
// 3. PHONE DATA FIXTURE (14 WAITING QUESTS), SINGLE-COLOUR ICON & 44PX CSS
// ==========================================================================

{
  const tmp = mkdtempSync(join(tmpdir(), "ichor-first-page-"))
  try {
    seedPhoneDb(tmp, "much")
    const db = new Database(join(tmp, "ichor.db"), { readonly: true })
    const rows = db.query("SELECT json FROM docs WHERE kind = 'quest'").all() as { json: string }[]
    const taskRows = db.query("SELECT json FROM docs WHERE kind = 'task'").all() as { json: string }[]
    db.close()
    const seededQuests = rows.map(r => JSON.parse(r.json) as Quest).filter(q => q.project === "lantern")
    const seededTasks = taskRows.map(r => JSON.parse(r.json) as Task)
    const waitingLine = seededQuests.filter(q => q.id.startsWith("q-line-"))
    need(waitingLine.length === 14, `phone-data.ts (much): expected 14 waiting line quests, got ${waitingLine.length}`)
    const marked = waitingLine.filter(q => !!q.first)
    need(marked.length === 1 && marked[0]!.first!.with.length === 2,
      `phone-data.ts (much): expected 1 marked quest waiting for 2 others, got ${JSON.stringify(marked.map(q => q.first))}`)
    const moved = waitingLine.filter(q => q.firstFor === marked[0]!.n)
    need(moved.length === 2, `phone-data.ts (much): expected 2 moved-up quests, got ${moved.length}`)
    need(waitingLine.some(q => q.title.length >= 80), "phone-data.ts (much): expected one long title in the 14 waiting quests")
    for (const q of waitingLine) {
      if (q.id !== marked[0]!.id) {
        need(canBeFirst(q, seededTasks), `phone-data.ts (much): waiting quest ${q.id} must satisfy canBeFirst()`)
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  // Single-colour icon verification: FirstMark renders a 1-colour SVG icon via renderIcon.
  const markHtml = renderBoardCard(qFirst)
  const markMatch = markHtml.match(/<span[^>]*data-first-mark=""[^>]*>([\s\S]*?)<\/span>\s*<\/span>|<span[^>]*data-first-mark=""[^>]*>[\s\S]*?<span>First<\/span><\/span>/)
  need(markMatch, "Could not locate rendered FirstMark HTML")
  const decodedSvg = decodeURIComponent(markMatch[0]!.match(/data:image\/svg\+xml;(?:charset=utf-8|utf8),([^"]+)/)?.[1] ?? "")
  need(decodedSvg.includes("<svg") && decodedSvg.includes('fill="#f4f5f8"'), `FirstMark icon must be one-colour SVG, got: ${decodedSvg}`)
  const fills = [...new Set([...decodedSvg.matchAll(/fill="([^"]+)"/g)].map(m => m[1]!))]
  need(fills.length === 1, `FirstMark icon must use strictly one colour, got: ${fills.join(", ")}`)

  // Phone 44px tap-target CSS rules remain intact for all button surfaces.
  const repo = resolve(import.meta.dir, "../..")
  const kitCss = readFileSync(join(repo, "src/web/game/kit.css"), "utf8")
  const promisesCss = readFileSync(join(repo, "src/web/promises.css"), "utf8")
  const atlasCss = readFileSync(join(repo, "src/web/atlas/atlas.css"), "utf8")
  need(kitCss.includes('.gk-btn[data-size="sm"]') && kitCss.includes("min-height: 44px"), "kit.css missing 44px phone rule for small buttons")
  need(promisesCss.includes(".first-act") && promisesCss.includes("min-height: 44px"), "promises.css missing 44px phone rule for .first-act")
  need(atlasCss.includes(".atlas-sheet-foot .main-btn") && atlasCss.includes("min-height: 44px"), "atlas.css missing 44px rule for sheet main button")
}

console.log("PASS deploy/tests/first-page.ts (board, chat, quest page, sheet, 7 states, 14-quest line, collapsed chain, cross-God, Details-only Start anyway).")
