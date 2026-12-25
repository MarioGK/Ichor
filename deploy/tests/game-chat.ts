/**
 * Tests for src/web/game/chat.tsx and src/web/game/chat.css:
 * 1. Pure unit & SSR coverage: folding long wishes, living QuestLine folding multiple state lines,
 *    Message outcome signs, gold God questions, AwaySummary ("While you were away: ..."),
 *    GodHead developer stats, Working indicator, StateLine, every QuestState, and strict guest rules.
 * 2. Real Chromium browser verification at 360px, 390px, and 1440px (dark & light):
 *    - zero horizontal overflow
 *    - >= 44px touch targets on phone & >= 16px text inputs
 *    - interactive fold/unfold, sticky gold NeedsBar jump while scrolled, QuestLine Details & Change form,
 *      AwaySummary dismiss, keyboard navigation (g, Escape), guest isolation
 *    - 60 quests scroll smoothness under 4x CPU throttling
 *
 * Optional: pass --shots <dir> to write after screenshots (390 & 1440, dark & light, little, room, guest).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message as MessageDoc, Project, Quest, QuestState, Room, Task, User } from "../../src/types.ts"
import {
  AwaySummary,
  buildChatStream,
  DayMark,
  firstSentenceOf,
  foldStats,
  GodHead,
  Message,
  NeedsBar,
  QuestLineView,
  StateLine,
  Working,
} from "../../src/web/game/chat.tsx"
import { findChromium } from "../logo-shots.ts"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const REPO = resolve(import.meta.dir, "../..")

// Parse optional --shots <dir>
let shotsDir: string | undefined = process.env.ICHOR_CHAT_SHOTS
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--shots" && process.argv[i + 1]) {
    shotsDir = process.argv[++i]
  } else if (process.argv[i]?.startsWith("--shots=")) {
    shotsDir = process.argv[i]!.slice("--shots=".length)
  }
}

// ==========================================================================
// 1. PURE UNIT & SSR TESTS (all states, guest rules, folding, living lines)
// ==========================================================================

const ownerUser: User = { id: "u-owner", name: "Mario", email: "owner@example.com", role: "owner", at: NOW - 10_000_000, seen: NOW - 90 * 60_000 }
const guestUser: User = { id: "u-guest", name: "Elena", email: "elena@example.com", role: "guest", at: NOW - 5_000_000 }
const activeProject: Project = {
  ...project,
  god: { server: "north", thread: "th-god-1", link: "https://t3.example.invalid/god", model: "atelier/quill:high", started: NOW - 95_000 },
  reading: ["m-open-1"],
}
const sampleRoom: Room = {
  id: "room-design",
  name: "Design Review",
  owner: ownerUser.id,
  members: [ownerUser.id, guestUser.id],
  gods: [activeProject.id],
  at: NOW - 86_400_000,
}

const longWishText =
  "Make the reading list filterable by tag, author, unread state, and saved date so that on my phone I can reach any saved article in two taps.\n\n" +
  "Right now when I open Lantern on the train, the filter bar wraps into three rows and pushes the first article off screen, and coming back from an article loses my scroll position.\n\n" +
  "Also keep desktop keyboard shortcuts (/, j, k, Enter), verify dark and light contrast, and persist sort order without flashing."

// 1a. Folding & first sentence extraction
{
  const fs = foldStats(longWishText)
  need(fs.shouldFold, "Long multi-paragraph wish must fold by default")
  need(fs.preview.startsWith("Make the reading list filterable"), `Unexpected preview: ${fs.preview}`)
  need(fs.preview.endsWith("."), `First sentence should end cleanly at sentence boundary: ${fs.preview}`)
  need(fs.extraWords > 30, `Expected > 30 folded words, got ${fs.extraWords}`)

  const short = foldStats("Keep the button labels short.")
  need(!short.shouldFold, "Short message must not fold")

  const md = firstSentenceOf("## Heading with **bold** and [a link](https://example.com). Second sentence here.")
  need(md === "Heading with bold and a link.", `Markdown should strip cleanly in preview, got: ${md}`)
}

// 1b. Living QuestLine stream folding + AwaySummary + Gold items
{
  const qWorking = byKey.working_tasks!
  const qAsking = byKey.asking!
  const qDeliv1 = byKey.delivered!
  const qDeliv2 = byKey.delivered_5!
  const qDeliv3 = byKey.delivered_4!
  const awaySince = NOW - 90 * 60_000

  const testQuests: Quest[] = [
    { ...qDeliv1, ended: NOW - 20 * 60_000, at: NOW - 50 * 60_000 },
    { ...qDeliv2, ended: NOW - 35 * 60_000, at: NOW - 70 * 60_000 },
    { ...qDeliv3, ended: NOW - 45 * 60_000, at: NOW - 80 * 60_000 },
    { ...qAsking, at: NOW - 30 * 60_000 },
    { ...qWorking, at: NOW - 100 * 60_000 },
  ]

  const testMessages: MessageDoc[] = [
    { id: "m-wish", project: project.id, from: "you", by: ownerUser.id, text: longWishText, at: NOW - 110 * 60_000, note: "done", became: { kind: "quest", quest: qWorking.id } },
    { id: "m-ack", project: project.id, from: "god", quest: qWorking.id, text: `On it, as one quest (#${qWorking.n}): Sable is taking it.`, at: NOW - 109 * 60_000 },
    { id: `wait-${qWorking.id}-1`, project: project.id, from: "god", quest: qWorking.id, text: `Quest ${qWorking.n} waited for a slot.`, at: NOW - 105 * 60_000 },
    { id: `asking-${qAsking.id}-1`, project: project.id, from: "god", quest: qAsking.id, text: `Quest ${qAsking.n} asks for your Go.`, at: NOW - 28 * 60_000 },
    { id: `done-${qDeliv1.id}-1`, project: project.id, from: "god", quest: qDeliv1.id, text: `Quest ${qDeliv1.n} is delivered.\nOpen Lantern to check it.`, at: NOW - 20 * 60_000 },
    { id: "m-ask-gold", project: project.id, from: "god", text: "Should we pause exports while fixing the table, or keep both running?", at: NOW - 10 * 60_000, asks: true },
  ]

  const built = buildChatStream({
    messages: testMessages,
    quests: testQuests,
    projects: [activeProject],
    awaySince,
    guest: false,
    meId: ownerUser.id,
  })

  // Multiple state lines + ack for qWorking must fold into ONE living quest entry
  const questEntries = built.stream.filter(e => e.kind === "quest")
  need(questEntries.length === testQuests.length, `Expected ${testQuests.length} living quest entries, got ${questEntries.length}`)
  const workingEntry = questEntries.find(e => e.kind === "quest" && e.quest.id === qWorking.id)
  need(workingEntry && workingEntry.kind === "quest" && workingEntry.history.length === 2, `Expected 2 folded updates on qWorking, got ${workingEntry?.kind === "quest" ? workingEntry.history.length : -1}`)

  // AwaySummary must summarize 3 live and 2 needing you (1 quest + 1 question)
  need(built.away && built.away.live === 3 && built.away.needs === 2, `Unexpected away stats: ${JSON.stringify(built.away)}`)
  need(built.away.headline.includes("While you were away: 3 live, 2 need you"), `Unexpected away headline: ${built.away.headline}`)
  need(built.stream.some(e => e.kind === "away"), "Stream must include AwaySummary entry")

  // Gold items must contain both the unanswered God question and the asking quest
  need(built.gold.some(g => g.kind === "ask" && g.targetId === "m-ask-gold"), "Gold items must include unanswered God question")
  need(built.gold.some(g => g.kind === "quest" && g.targetId === qAsking.id), "Gold items must include asking quest")
}

// 1c. SSR: Every QuestState + wants + behind + guest rules
{
  const leaderById = new Map(leaders.map(l => [l.id, l]))
  const allStates: QuestState[] = [
    "posted", "planning", "asking", "working", "judging",
    "push?", "pushing", "going", "delivered", "stopped", "stuck", "paused",
  ]
  for (const state of allStates) {
    const sample = quests.find(q => q.state === state) ?? {
      id: `q-syn-${state}`,
      n: 90,
      project: project.id,
      title: `Synthetic ${state} quest`,
      goal: `Verify ${state} rendering.`,
      state,
      round: state === "judging" ? 2 : 1,
      at: NOW - 600_000,
    }
    const html = renderToStaticMarkup(createElement(QuestLineView, {
      q: sample,
      tasks: tasks.filter(t => t.quest === sample.id),
      hero: sample.hero ? leaderById.get(sample.hero) : undefined,
      project: activeProject,
      titleOf,
      owner: true,
      tell: () => true,
      now: NOW,
    }))
    need(html.includes(sample.title), `QuestLineView missing title for state=${state}`)
    need(html.includes(`data-state="${state}"`), `QuestLineView missing data-state for state=${state}`)
  }

  // Model choice (wants) & behind overlap wait
  const wantsHtml = renderToStaticMarkup(createElement(QuestLineView, {
    q: byKey.working_wants!,
    tasks: [],
    project: activeProject,
    owner: true,
    tell: () => true,
    now: NOW,
  }))
  need(wantsHtml.includes("Other models") || wantsHtml.includes("data-main-button"), "wants quest must render model choice controls")

  const behindHtml = renderToStaticMarkup(createElement(QuestLineView, {
    q: byKey.working_behind!,
    tasks: [],
    project: activeProject,
    titleOf,
    owner: true,
    tell: () => true,
    now: NOW,
  }))
  need(behindHtml.includes("Start anyway"), "behind quest must offer Start anyway button")

  // Guest QuestLineView must omit quest numbers, quest links, and owner action buttons
  const guestQuestHtml = renderToStaticMarkup(createElement(QuestLineView, {
    q: byKey.asking!,
    tasks: [],
    project: activeProject,
    owner: false,
    room: sampleRoom,
    tell: () => true,
    now: NOW,
  }))
  need(!guestQuestHtml.includes(`#${byKey.asking!.n}`), "Guest QuestLineView must hide quest number")
  need(!guestQuestHtml.includes(`#r/${sampleRoom.id}/quest/`), "Guest QuestLineView must hide quest link")
  need(!guestQuestHtml.includes("data-main-button"), "Guest QuestLineView must hide owner action buttons")
}

// 1d. SSR: GodHead, Message, Working, StateLine, DayMark, NeedsBar, AwaySummary
{
  const headOwner = renderToStaticMarkup(createElement(GodHead, {
    project: activeProject,
    gods: [activeProject],
    quests,
    tasks,
    thinking: [{ project: activeProject, run: activeProject.god! }],
    waiting: 2,
    guest: false,
    onBack: () => {},
    onBoard: () => {},
    onSettings: () => {},
    now: NOW,
  }))
  need(headOwner.includes("quill, high"), `GodHead should show short model for developer: ${headOwner}`)
  need(headOwner.includes("north"), "GodHead should show server for developer")
  need(headOwner.includes("Running"), "GodHead should show Running stat")
  need(headOwner.includes("Needs you"), "GodHead should show Needs you stat")

  const headGuest = renderToStaticMarkup(createElement(GodHead, {
    room: sampleRoom,
    gods: [activeProject],
    members: [{ id: guestUser.id, name: "Elena", here: true, isMe: true }],
    quests,
    thinking: [{ project: activeProject, run: activeProject.god! }],
    waiting: 2,
    guest: true,
    onBack: () => {},
    onBoard: () => {},
    now: NOW,
  }))
  need(headGuest.includes("All rooms"), "Guest GodHead back button must say All rooms")
  need(!headGuest.includes("gchat-devbar"), "Guest GodHead must not show developer stats bar")
  need(!headGuest.includes("quill, high"), "Guest GodHead must not expose model name")

  const msgLongOwner = renderToStaticMarkup(createElement(Message, {
    m: { id: "m-1", project: project.id, from: "you", by: ownerUser.id, text: longWishText, at: NOW - 120_000, note: "done", became: { kind: "quest", quest: byKey.working_tasks!.id } },
    users: [ownerUser],
    projects: [activeProject],
    quests,
    media: [],
    meId: ownerUser.id,
    guest: false,
  }))
  need(msgLongOwner.includes("Show full message"), "Long message must render folded with Show full message button")
  need(msgLongOwner.includes(`Quest ${byKey.working_tasks!.n}`), "Own message must show quest number sign")
  need(msgLongOwner.includes("Being built"), "Own message must show live quest state sign")

  const msgAskGold = renderToStaticMarkup(createElement(Message, {
    m: { id: "m-ask", project: project.id, from: "god", text: "Pause exports?", at: NOW - 60_000, asks: true },
    users: [ownerUser],
    projects: [activeProject],
    quests,
    media: [],
    meId: ownerUser.id,
    needsAnswer: true,
  }))
  need(msgAskGold.includes('data-asks="true"'), "God question must carry data-asks=true for gold highlight")
  need(msgAskGold.includes("Asks for your answer"), "Unanswered God question must display gold banner")

  const workOwner = renderToStaticMarkup(createElement(Working, {
    thinking: [{ project: activeProject, run: activeProject.god! }],
    typing: ["Elena"],
    room: sampleRoom,
    guest: false,
    now: NOW,
  }))
  need(workOwner.includes("on north") && workOwner.includes("quill, high") && workOwner.includes("Elena is typing"), "Working must render God activity, dev details, and room typing")

  const workGuest = renderToStaticMarkup(createElement(Working, {
    thinking: [{ project: activeProject, run: activeProject.god! }],
    guest: true,
    now: NOW,
  }))
  need(!workGuest.includes("on north") && !workGuest.includes("Thread"), "Guest Working must hide server and thread link")

  const slineHtml = renderToStaticMarkup(createElement(StateLine, {
    m: { id: "done-1", project: project.id, from: "god", quest: byKey.delivered!.id, text: "Delivered.\nOpen Lantern.", at: NOW - 30_000 },
    kind: "done",
    q: byKey.delivered!,
    isLatest: true,
    guest: false,
    now: NOW,
  }))
  need(slineHtml.includes('data-two="true"') && slineHtml.includes("Open Lantern."), "StateLine must support two-line delivery text")

  const dayHtml = renderToStaticMarkup(createElement(DayMark, { at: NOW, count: 4 }))
  need(dayHtml.includes("· 4"), "DayMark must render day label and count")

  const needsHtml = renderToStaticMarkup(createElement(NeedsBar, {
    items: [{ id: "ask-1", kind: "ask", label: "Pause exports?", detail: "Waiting for your reply", targetId: "m-ask", targetType: "msg" }],
    onJump: () => {},
  }))
  need(needsHtml.includes("Needs you") && needsHtml.includes("Pause exports?"), "NeedsBar must render gold bar")

  const awayHtml = renderToStaticMarkup(createElement(AwaySummary, {
    stats: { since: NOW - 1000, live: 3, needs: 1, running: 2, questions: 0, headline: "While you were away: 3 live, 1 needs you", items: [] },
  }))
  need(awayHtml.includes("While you were away: 3 live, 1 needs you"), "AwaySummary must render catch-up headline")
}

console.log("Pure unit & SSR checks passed.")

// ==========================================================================
// 2. REAL HEADLESS CHROMIUM TESTS (360 / 390 / 1440, dark & light, 60 quests @ 4x CPU)
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in game-chat.ts.")
  process.exit(0)
}

const tmp = mkdtempSync("/tmp/ichor-game-chat-test-")
const procs: Bun.Subprocess[] = []
let server: ReturnType<typeof Bun.serve> | undefined

async function cleanup() {
  try { server?.stop(true) } catch {}
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(150)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

try {
  // Symlink repo node_modules so Bun.build resolves React from the temp harness directory.
  symlinkSync(join(REPO, "node_modules"), join(tmp, "node_modules"))
  // Build a self-contained browser harness importing the real game/chat.tsx + kit.css + chat.css + style.css
  const entryTsx = join(tmp, "harness.tsx")
  writeFileSync(
    entryTsx,
    `
import React, { useMemo, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import {
  AwaySummary,
  buildChatStream,
  DayMark,
  GodHead,
  Message,
  NeedsBar,
  QuestLineView,
  Working,
} from ${JSON.stringify(join(REPO, "src/web/game/chat.tsx"))}
import { TipAnnouncer, useKeys } from ${JSON.stringify(join(REPO, "src/web/game/kit.tsx"))}
import { etaModel } from ${JSON.stringify(join(REPO, "src/web/game/glance.ts"))}
import { byKey, leaders, project as baseProject, quests as baseQuests, tasks as baseTasks, titleOf } from ${JSON.stringify(join(REPO, "deploy/made-up.ts"))}
import { usual } from ${JSON.stringify(join(REPO, "src/status.ts"))}

const NOW = Date.now()
const ago = (m: number) => NOW - m * 60_000

const owner = { id: "u-owner", name: "Mario", email: "owner@example.com", role: "owner" as const, at: ago(10000), seen: ago(90) }
const guest = { id: "u-guest", name: "Elena", email: "elena@example.com", role: "guest" as const, at: ago(5000) }
const users = [owner, guest]

const lantern = {
  ...baseProject,
  god: { server: "north", thread: "th-god-1", link: "https://t3.example.invalid/god", model: "atelier/quill:high", started: ago(2) },
  reading: ["m-open"],
}
const cinder = {
  ...baseProject,
  id: "cinder",
  name: "Cinder Notes",
  url: "https://example.invalid/cinder.git",
  push: "alone" as const,
  god: undefined,
  reading: undefined,
}
const roomDesign = {
  id: "room-design",
  name: "Design Review",
  owner: owner.id,
  members: [owner.id, guest.id],
  gods: [lantern.id],
  at: ago(5000),
}
const leaderById = new Map(leaders.map(l => [l.id, l]))

const longWish =
  "Make the whole reading list filterable by tag, author, unread status, and saved date so that on my phone I can find any article in two taps.\\n\\n" +
  "Right now when I open Lantern on the train, the filter bar wraps into three lines and pushes the first article off screen, and when I come back from an article I lose my scroll position and selected tag.\\n\\n" +
  "Also keep keyboard shortcuts working on desktop (/, j, k, Enter), make sure dark and light themes both pass contrast checks, and remember the last chosen sort order across reloads without flashing the unsorted list first."

function makeScenario(mode: string) {
  if (mode === "little") {
    return {
      project: cinder,
      room: undefined,
      guest: false,
      archived: false,
      quests: [
        { ...byKey.delivered!, id: "q-c-1", n: 1, project: "cinder", title: "Verify dark and light button contrast", at: ago(40), ended: ago(15) },
      ],
      tasks: [],
      messages: [
        { id: "m-c1", project: "cinder", from: "you" as const, by: owner.id, text: "Check contrast across dark and light themes.", at: ago(42), note: "done" as const, became: { kind: "quest" as const, quest: "q-c-1" } },
        { id: "done-q-c-1", project: "cinder", from: "god" as const, quest: "q-c-1", text: "Quest 1 is live: all buttons exceed 4.5:1.\\nCheck any page in dark or light mode.", at: ago(15) },
        { id: "m-c2", project: "cinder", from: "god" as const, text: "Everything in Cinder Notes is quiet and ready for your next wish.", at: ago(14) },
      ],
      awaySince: undefined,
      thinking: [],
      typing: [],
    }
  }

  const isGuest = mode === "guest"
  const isRoom = mode === "room" || isGuest
  const isArchived = mode === "archived"
  const proj = isArchived ? { ...lantern, archived: ago(10), god: undefined } : lantern

  // Build 60 quests for stress + realistic chat
  const qAsk = { ...byKey.asking!, at: ago(28), room: isRoom ? roomDesign.id : undefined }
  const qWork = { ...byKey.working_tasks!, at: ago(115), room: isRoom ? roomDesign.id : undefined }
  const qStuck = { ...byKey.stuck_rounds!, at: ago(38), room: isRoom ? roomDesign.id : undefined }
  const qDel1 = { ...byKey.delivered!, at: ago(85), ended: ago(22), room: isRoom ? roomDesign.id : undefined }
  const qDel2 = { ...byKey.delivered_5!, at: ago(140), ended: ago(34), room: isRoom ? roomDesign.id : undefined }
  const qDel3 = { ...byKey.delivered_4!, at: ago(160), ended: ago(48), room: isRoom ? roomDesign.id : undefined }
  const qExtras = Array.from({ length: 54 }, (_, i) => ({
    id: \`q-bulk-\${i + 1}\`,
    n: 100 + i + 1,
    project: lantern.id,
    room: isRoom ? roomDesign.id : undefined,
    title: \`Harden weekly sync pipeline step \${i + 1}\`,
    goal: \`Ensure step \${i + 1} completes cleanly.\`,
    state: (i % 7 === 0 ? "working" : "delivered") as "working" | "delivered",
    round: 1,
    at: ago(800 - i * 4),
    ended: i % 7 === 0 ? undefined : ago(790 - i * 4),
    built: i % 7 === 0 ? undefined : \`Step \${i + 1} is live and verified.\`,
  }))

  const allQ = [...qExtras, qDel3, qDel2, qWork, qDel1, qStuck, qAsk]
  const msgs = [
    { id: "m-long", project: lantern.id, room: isRoom ? roomDesign.id : undefined, from: "you" as const, by: owner.id, text: longWish, at: ago(120), note: "done" as const, became: { kind: "quest" as const, quest: qWork.id } },
    { id: "m-ack-work", project: lantern.id, room: isRoom ? roomDesign.id : undefined, from: "god" as const, quest: qWork.id, text: \`On it, as one quest (#\${qWork.n}): Sable is planning the filter bar and scroll memory.\`, at: ago(119) },
    { id: \`wait-\${qWork.id}-1\`, project: lantern.id, room: isRoom ? roomDesign.id : undefined, from: "god" as const, quest: qWork.id, text: \`Quest \${qWork.n} waited for a free slot.\`, at: ago(110) },
    { id: \`done-\${qDel1.id}-1\`, project: lantern.id, room: isRoom ? roomDesign.id : undefined, from: "god" as const, quest: qDel1.id, text: \`Quest \${qDel1.n} is live: Remember collapsed sections across visits.\\nOpen Lantern to see collapsed state persist.\`, at: ago(22) },
    { id: "m-stuck-q", project: lantern.id, room: isRoom ? roomDesign.id : undefined, from: "you" as const, by: owner.id, text: "Check why the judge rejected the drag-and-drop sort.", at: ago(42), note: "done" as const, became: { kind: "quest" as const, quest: qStuck.id } },
    { id: \`stuck-\${qStuck.id}-1\`, project: lantern.id, room: isRoom ? roomDesign.id : undefined, from: "god" as const, quest: qStuck.id, text: \`Quest \${qStuck.n} did not pass in 3 rounds.\`, at: ago(38) },
    { id: \`asking-\${qAsk.id}-1\`, project: lantern.id, room: isRoom ? roomDesign.id : undefined, from: "god" as const, quest: qAsk.id, text: \`Quest \${qAsk.n} asks for your Go.\`, at: ago(28) },
    { id: "m-god-ask", project: lantern.id, room: isRoom ? roomDesign.id : undefined, from: "god" as const, text: "Do you want me to pause the weekly export while we fix the table layout, or keep both running in parallel?", at: ago(8), asks: true },
    { id: "m-open", project: lantern.id, room: isRoom ? roomDesign.id : undefined, from: "you" as const, by: isGuest ? guest.id : owner.id, text: "Keep both running, prioritize the mobile filter bar first.", at: ago(10), note: "open" as const },
  ]

  return {
    project: isRoom ? undefined : proj,
    room: isRoom ? roomDesign : undefined,
    guest: isGuest,
    archived: isArchived,
    quests: allQ,
    tasks: baseTasks,
    messages: msgs,
    awaySince: ago(90),
    thinking: isArchived ? [] : [{ project: proj, run: lantern.god! }],
    typing: isRoom ? ["Elena"] : [],
  }
}

function Harness() {
  const [mode, setMode] = useState(() => new URLSearchParams(location.search).get("mode") || "rich")
  const [awayDismissed, setAwayDismissed] = useState(false)
  const [flashed, setFlashed] = useState<string | undefined>()
  const [actions, setActions] = useState<string[]>([])
  const scrollerRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)

  ;(window as any).__setMode = (m: string) => { setAwayDismissed(false); setFlashed(undefined); setMode(m) }
  ;(window as any).__getActions = () => actions

  const sc = useMemo(() => makeScenario(mode), [mode])
  const allProjects = [sc.project ?? lantern, cinder]
  const usualMap = useMemo(() => usual(sc.quests, sc.tasks, lantern.id), [sc.quests, sc.tasks])
  const sharedEta = useMemo(() => etaModel(sc.quests, sc.tasks), [sc.quests, sc.tasks])

  const built = useMemo(() => buildChatStream({
    messages: sc.messages,
    quests: sc.quests,
    projects: allProjects,
    awaySince: awayDismissed ? undefined : sc.awaySince,
    guest: sc.guest,
    meId: sc.guest ? guest.id : owner.id,
  }), [sc, awayDismissed])

  const jumpTo = (id: string, type: "msg" | "quest") => {
    const sel = type === "quest" ? \`[data-quest="\${CSS.escape(id)}"]\` : \`[data-msg="\${CSS.escape(id)}"]\`
    const el = scrollerRef.current?.querySelector<HTMLElement>(sel)
    if (el) el.scrollIntoView({ block: "center" })
    setFlashed(id)
  }

  useKeys([
    {
      key: "g",
      label: "Jump to next item needing you",
      group: "Chat",
      run: () => {
        if (!built.gold.length) return false
        jumpTo(built.gold[0]!.targetId, built.gold[0]!.targetType)
      },
    },
  ], true)

  const waiting = sc.guest || sc.archived ? 0 : built.gold.length
  const tasksByQuest = useMemo(() => {
    const m = new Map<string, typeof baseTasks>()
    for (const t of sc.tasks) {
      let arr = m.get(t.quest)
      if (!arr) m.set(t.quest, arr = [])
      arr.push(t)
    }
    return m
  }, [sc.tasks])

  return (
    <div className="app" data-page="chat" data-view="chat">
      <nav className="rail" aria-label="Gods">
        <header><span style={{ fontWeight: 700, letterSpacing: "0.08em", paddingLeft: 8 }}>ICHOR</span></header>
        <div className="rail-list">
          <ul>
            <li><button type="button" className="row-chat" aria-current="page"><b>{sc.room ? sc.room.name : sc.project?.name}</b><small>{waiting > 0 ? \`\${waiting} need you\` : "Ready"}</small></button></li>
            <li><button type="button" className="row-chat"><b>Cinder Notes</b><small>Quiet</small></button></li>
          </ul>
        </div>
      </nav>
      <main className="chatpane gchat">
        <GodHead
          project={sc.project}
          room={sc.room}
          gods={[sc.project ?? lantern]}
          members={sc.room ? [{ id: owner.id, name: "Mario", here: true, isMe: !sc.guest }, { id: guest.id, name: "Elena", here: true, isMe: sc.guest }] : []}
          quests={sc.quests}
          tasks={sc.tasks}
          usualMap={usualMap}
          thinking={sc.thinking}
          waiting={waiting}
          guest={sc.guest}
          archived={sc.archived}
          onBack={() => setActions(a => [...a, "back"])}
          onBoard={() => setActions(a => [...a, "board"])}
          onSettings={!sc.guest || sc.room ? () => setActions(a => [...a, "settings"]) : undefined}
        />
        <NeedsBar items={built.gold} onJump={item => jumpTo(item.targetId, item.targetType)} />
        <div className="scroller">
          <div ref={scrollerRef} className="chat" role="log" aria-label="Messages" tabIndex={0}>
            <div className="gchat-stream">
              {built.stream.map(it => {
                if (it.kind === "day") return <DayMark key={it.key} at={it.at} count={it.count} />
                if (it.kind === "away") return <AwaySummary key={it.key} stats={it.stats} onJump={jumpTo} onDismiss={() => setAwayDismissed(true)} />
                if (it.kind === "quest") {
                  return (
                    <div key={it.key} className="gchat-item gchat-item-quest" data-flash={flashed === it.quest.id || undefined}>
                      <QuestLineView
                        q={it.quest}
                        tasks={tasksByQuest.get(it.quest.id) ?? []}
                        hero={it.quest.hero ? leaderById.get(it.quest.hero) : undefined}
                        project={sc.project ?? lantern}
                        usualMap={usualMap}
                        etaModel={sharedEta}
                        titleOf={titleOf}
                        history={it.history}
                        latestLine={it.latestLine}
                        owner={!sc.guest}
                        locked={sc.archived}
                        room={sc.room}
                        hideBuilt={it.hideBuilt}
                        focusedMsgId={flashed}
                        tell={(what, text) => { setActions(a => [...a, \`quest:\${it.quest.id}:\${what}:\${text ?? ""}\`]); return true }}
                      />
                    </div>
                  )
                }
                if (it.kind === "msg") {
                  return (
                    <div key={it.key} className={\`gchat-item\${it.follows ? " gchat-item-follows" : ""}\`} data-msg={it.message.id} data-flash={flashed === it.message.id || undefined}>
                      <Message
                        m={it.message}
                        users={users}
                        projects={allProjects}
                        quests={sc.quests}
                        media={[]}
                        meId={sc.guest ? guest.id : owner.id}
                        names={["Lantern", "Elena"]}
                        room={sc.room}
                        follows={it.follows}
                        guest={sc.guest}
                        needsAnswer={it.needsAnswer}
                        focused={flashed === it.message.id}
                        onReplyAsk={() => composerRef.current?.focus()}
                      />
                    </div>
                  )
                }
                return null
              })}
              <Working thinking={sc.thinking} typing={sc.typing} room={sc.room} guest={sc.guest} />
            </div>
          </div>
        </div>
        {sc.archived ? (
          <div className="archived-bar" role="status">
            <p>This workspace is archived. Nothing runs.</p>
            {!sc.guest && <button type="button" className="go" onClick={() => setActions(a => [...a, "unarchive"])}>Bring it back</button>}
          </div>
        ) : (
          <form className="say" onSubmit={e => e.preventDefault()}>
            <div className="write">
              <textarea ref={composerRef} rows={1} placeholder={\`Write to \${sc.room ? sc.room.name : sc.project?.name}\`} aria-label="Message" />
              <button type="submit" className="send" aria-label="Send">→</button>
            </div>
          </form>
        )}
        <TipAnnouncer />
      </main>
      <aside aria-label="Quest board" style={{ padding: 14, color: "var(--dim)", fontSize: 13 }}>
        <div style={{ fontWeight: 700, color: "var(--text)", marginBottom: 8 }}>Quest board</div>
        <div>{sc.quests.length} quests loaded</div>
      </aside>
      <footer className="tabbar">
        <button type="button">Gods</button>
        <button type="button" aria-current="page">God</button>
        <button type="button">Quests{waiting > 0 && <b className="count">{waiting}</b>}</button>
      </footer>
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<Harness />)
`,
  )

  const builtJs = await Bun.build({
    entrypoints: [entryTsx],
    target: "browser",
    format: "esm",
    minify: false,
    publicPath: "/",
    define: { "process.env.NODE_ENV": '"development"' },
  })
  need(builtJs.success, `Harness build failed: ${builtJs.logs.map(l => l.message).join("\n")}`)
  const assets = new Map<string, { body: ArrayBuffer; type: string }>()
  let mainJs = ""
  for (const out of builtJs.outputs) {
    const buf = await out.arrayBuffer()
    const name = basename(out.path)
    if (out.kind === "entry-point") {
      mainJs = new TextDecoder().decode(buf)
    } else {
      assets.set(`/${name}`, { body: buf, type: out.type || "application/octet-stream" })
    }
  }
  const cssBundle = [
    readFileSync(join(REPO, "src/web/style.css"), "utf8"),
    readFileSync(join(REPO, "src/web/game/kit.css"), "utf8"),
    readFileSync(join(REPO, "src/web/game/chat.css"), "utf8"),
    readFileSync(join(REPO, "src/web/effects.css"), "utf8"),
  ].join("\n")

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<title>Ichor Game Chat Test</title>
<link rel="stylesheet" href="/app.css">
</head>
<body><div id="app"></div><script type="module" src="/app.js"></script></body>
</html>`

  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const p = new URL(req.url).pathname
      if (p === "/app.js") return new Response(mainJs, { headers: { "content-type": "application/javascript; charset=utf-8" } })
      if (p === "/app.css") return new Response(cssBundle, { headers: { "content-type": "text/css; charset=utf-8" } })
      const asset = assets.get(p)
      if (asset) return new Response(asset.body, { headers: { "content-type": asset.type } })
      return new Response(indexHtml, { headers: { "content-type": "text/html; charset=utf-8" } })
    },
  })
  const baseUrl = `http://127.0.0.1:${server.port}`

  const profileDir = join(tmp, "chrome")
  mkdirSync(profileDir, { recursive: true })
  const isHeadlessShell = basename(chromeBin).includes("headless")
  const chrome = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars",
    "--no-first-run", "--no-default-browser-check",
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
      pageErrors.push(m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text ?? "Unknown exception")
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
      await Bun.sleep(30)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }
  const setViewport = async (width: number, height: number, mobile: boolean, theme: "dark" | "light", dpr = 1) => {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile })
    await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
    await cdp("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: theme },
        { name: "prefers-reduced-motion", value: "no-preference" },
      ],
    })
    await Bun.sleep(80)
  }

  const checkLayout = async (label: string, mobile: boolean) => {
    const res = await evalPage<{ overflow: string[]; smallTargets: string[]; smallInput: string[] }>(`(() => {
      const overflow = [];
      for (const el of [document.documentElement, document.body, document.querySelector(".app"), document.querySelector("main"), document.querySelector(".gchat-head"), document.querySelector(".gchat-needs-bar"), document.querySelector(".chat"), document.querySelector(".gchat-stream")]) {
        if (!el || getComputedStyle(el).display === "none") continue;
        if (el.scrollWidth > el.clientWidth + 1) overflow.push(el.tagName + "." + el.className + "(" + el.scrollWidth + ">" + el.clientWidth + ")");
      }
      const smallTargets = [];
      const smallInput = [];
      if (${mobile}) {
        const selectors = ".gchat-icon-btn, .gchat-needs-btn, .gchat-needs-step, .gchat-fold-btn, .gchat-qline-toggle, .gchat-qline-open, .gchat-away-dismiss, .gchat-away-chip, .gchat-qline-actions .gk-btn";
        for (const el of document.querySelectorAll(selectors)) {
          const cs = getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden") continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.height < 43.5) smallTargets.push((el.textContent || el.getAttribute("aria-label") || el.className).trim().slice(0, 30) + ":" + Math.round(r.height) + "px");
        }
        for (const ta of document.querySelectorAll("textarea, input")) {
          const cs = getComputedStyle(ta);
          if (cs.display === "none") continue;
          const fs = parseFloat(cs.fontSize);
          if (fs < 15.9) smallInput.push(ta.tagName + ":" + fs + "px");
        }
      }
      return { overflow, smallTargets, smallInput };
    })()`)
    need(res.overflow.length === 0, `[${label}] Horizontal overflow: ${res.overflow.join(", ")}`)
    need(res.smallTargets.length === 0, `[${label}] Phone touch targets < 44px: ${res.smallTargets.join(", ")}`)
    need(res.smallInput.length === 0, `[${label}] Phone input font-size < 16px: ${res.smallInput.join(", ")}`)
  }

  await setViewport(390, 844, true, "dark")
  await cdp("Page.navigate", { url: `${baseUrl}/?mode=rich` })
  await waitFor(`document.querySelector(".gchat-head")`, "game chat loaded")

  // Scroll to bottom so the newest messages + gold question + Working bar are in view
  await evalPage(`(() => { const c = document.querySelector(".chat"); if (c) c.scrollTop = c.scrollHeight; })()`)
  await Bun.sleep(100)

  // Check 360px, 390px, 1440px in dark & light
  const matrix: [number, number, boolean, "dark" | "light"][] = [
    [360, 740, true, "dark"],
    [360, 740, true, "light"],
    [390, 844, true, "dark"],
    [390, 844, true, "light"],
    [1440, 900, false, "dark"],
    [1440, 900, false, "light"],
  ]
  for (const [w, h, mobile, theme] of matrix) {
    await setViewport(w, h, mobile, theme)
    await checkLayout(`rich-${w}-${theme}`, mobile)
  }

  // Test interactive flows at 390px dark
  await setViewport(390, 844, true, "dark")

  // 1) Long message fold/unfold
  {
    const foldedBefore = await evalPage<boolean>(`Boolean(document.querySelector('[data-msg="m-long"] .gchat-fold-preview'))`)
    need(foldedBefore, "Long wish must start folded in DOM")
    await evalPage(`document.querySelector('[data-msg="m-long"] .gchat-fold-btn').click()`)
    await Bun.sleep(60)
    const expandedAfter = await evalPage<boolean>(`!document.querySelector('[data-msg="m-long"] .gchat-fold-preview') && document.querySelector('[data-msg="m-long"] .gchat-fold-btn')?.textContent?.includes("Fold")`)
    need(expandedAfter, "Clicking Show full message must unfold full text")
    await evalPage(`document.querySelector('[data-msg="m-long"] .gchat-fold-btn').click()`)
    await Bun.sleep(60)
    const refolded = await evalPage<boolean>(`Boolean(document.querySelector('[data-msg="m-long"] .gchat-fold-preview'))`)
    need(refolded, "Clicking Fold message must fold it again")
  }

  // 2) Sticky NeedsBar stays reachable while scrolled to top & jumps to gold question
  {
    await evalPage(`(() => { const c = document.querySelector(".chat"); c.scrollTop = 0; })()`)
    await Bun.sleep(60)
    const barRect = await evalPage<{ top: number; height: number }>(`(() => { const r = document.querySelector(".gchat-needs-bar").getBoundingClientRect(); return { top: r.top, height: r.height }; })()`)
    need(barRect.height > 30 && barRect.top >= 0 && barRect.top < 240, `NeedsBar must stay pinned near top when scrolled away: ${JSON.stringify(barRect)}`)
    await evalPage(`document.querySelector(".gchat-needs-btn").click()`)
    await Bun.sleep(100)
    const scrollAfter = await evalPage<number>(`document.querySelector(".chat").scrollTop`)
    need(scrollAfter > 200, `Clicking NeedsBar jump button must scroll to gold item (scrollTop=${scrollAfter})`)
  }

  // 3) QuestLine Details expand + Change something inline form + Escape close + main button action
  {
    const askSelector = `[data-quest="${byKey.asking!.id}"]`
    await evalPage(`document.querySelector('${askSelector} .gchat-qline-toggle').click()`)
    await Bun.sleep(60)
    const hasDetails = await evalPage<boolean>(`Boolean(document.querySelector('${askSelector} .gchat-qline-details'))`)
    need(hasDetails, "Clicking Details must expand QuestLine details & history")

    await evalPage(`([...document.querySelectorAll('${askSelector} button')].find(b => b.textContent.includes('Change something'))).click()`)
    await Bun.sleep(60)
    const hasForm = await evalPage<boolean>(`Boolean(document.querySelector('${askSelector} .gchat-qline-form textarea'))`)
    need(hasForm, "Clicking Change something must open inline textarea")
    await checkLayout("inline-form-390", true)
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await Bun.sleep(60)
    const formClosed = await evalPage<boolean>(`!document.querySelector('${askSelector} .gchat-qline-form')`)
    need(formClosed, "Pressing Escape in inline textarea must close it")

    await evalPage(`document.querySelector('${askSelector} [data-main-button]').click()`)
    await Bun.sleep(60)
    const acts = await evalPage<string[]>(`window.__getActions()`)
    need(acts.some(a => a.includes(`quest:${byKey.asking!.id}:go:`)), `Primary Go button must trigger tell("go"), got ${JSON.stringify(acts)}`)
  }

  // 4) Keyboard shortcut `g` jumps to gold item
  {
    await evalPage(`(() => { document.activeElement?.blur?.(); document.querySelector(".chat").scrollTop = 0; })()`)
    await Bun.sleep(40)
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "g", code: "KeyG" })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "g", code: "KeyG" })
    await Bun.sleep(80)
    const scrollG = await evalPage<number>(`document.querySelector(".chat").scrollTop`)
    need(scrollG > 200, `Pressing 'g' shortcut must jump to gold item (scrollTop=${scrollG})`)
  }

  // 5) AwaySummary dismiss
  {
    const hasAway = await evalPage<boolean>(`Boolean(document.querySelector(".gchat-away"))`)
    need(hasAway, "AwaySummary must be rendered in rich mode")
    await evalPage(`document.querySelector(".gchat-away-dismiss").click()`)
    await Bun.sleep(60)
    const awayGone = await evalPage<boolean>(`!document.querySelector(".gchat-away")`)
    need(awayGone, "Clicking dismiss must hide AwaySummary")
  }

  // 6) Guest, Room, Little, Archived modes layout & security checks
  for (const m of ["guest", "room", "little", "archived"]) {
    await evalPage(`window.__setMode(${JSON.stringify(m)})`)
    await Bun.sleep(100)
    await checkLayout(`${m}-390-dark`, true)
    if (m === "guest") {
      const leaked = await evalPage<boolean>(`Boolean(document.querySelector(".gchat-devbar") || document.querySelector("[data-main-button]") || document.querySelector(".gchat-qline-num"))`)
      need(!leaked, "Guest mode must not render developer bar, quest numbers, or owner action buttons")
    }
  }

  // 7) 60 quests smooth scrolling under 4x CPU throttle
  await evalPage(`window.__setMode("rich")`)
  await Bun.sleep(100)
  await setViewport(390, 844, true, "dark")
  await cdp("Emulation.setCPUThrottlingRate", { rate: 4 })
  const perf = await evalPage<{ frames: number; medianMs: number; p95Ms: number; maxMs: number }>(`new Promise(resolve => {
    const scroller = document.querySelector(".chat");
    const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
    const times = [];
    let last = performance.now();
    let step = 0;
    const total = 32;
    function tick(now) {
      times.push(now - last);
      last = now;
      step++;
      scroller.scrollTop = Math.round((step / total) * maxScroll);
      if (step < total) requestAnimationFrame(tick);
      else {
        const sorted = times.slice(2).sort((a, b) => a - b);
        const medianMs = sorted[Math.floor(sorted.length / 2)] || 0;
        const p95Ms = sorted[Math.floor(sorted.length * 0.95)] || 0;
        const maxMs = sorted[sorted.length - 1] || 0;
        resolve({ frames: sorted.length, medianMs: +medianMs.toFixed(1), p95Ms: +p95Ms.toFixed(1), maxMs: +maxMs.toFixed(1) });
      }
    }
    requestAnimationFrame(tick);
  })`)
  await cdp("Emulation.setCPUThrottlingRate", { rate: 1 })
  console.log(`60-quest scroll perf @ 4x CPU throttle (390px): median=${perf.medianMs}ms p95=${perf.p95Ms}ms max=${perf.maxMs}ms (${perf.frames} frames)`)
  need(perf.medianMs < 80 && perf.p95Ms < 180, `60-quest scroll too sluggish at 4x CPU throttle: ${JSON.stringify(perf)}`)

  // Optional screenshots when --shots <dir> is provided
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true })
    const snap = async (file: string, mode: string, w: number, h: number, mobile: boolean, theme: "dark" | "light", scrollToEnd = true) => {
      await setViewport(w, h, mobile, theme, 2)
      await evalPage(`window.__setMode(${JSON.stringify(mode)})`)
      await Bun.sleep(160)
      if (scrollToEnd) {
        await evalPage(`(() => { const c = document.querySelector(".chat"); if (c) c.scrollTop = c.scrollHeight; })()`)
        await Bun.sleep(100)
        await evalPage(`(() => { const c = document.querySelector(".chat"); if (c) c.scrollTop = c.scrollHeight; })()`)
        await Bun.sleep(100)
      }
      const res = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
      writeFileSync(join(shotsDir!, file), Buffer.from(res.data, "base64"))
      console.log("Shot:", join(shotsDir!, file))
    }
    await snap("after-390-dark.png", "rich", 390, 844, true, "dark", true)
    await snap("after-390-light.png", "rich", 390, 844, true, "light", true)
    await snap("after-390-little-dark.png", "little", 390, 844, true, "dark", true)
    await snap("after-390-room-guest-dark.png", "guest", 390, 844, true, "dark", true)
    await snap("after-1440-dark.png", "rich", 1440, 900, false, "dark", true)
    await snap("after-1440-light.png", "rich", 1440, 900, false, "light", true)

    // Also capture mid-stream view showing AwaySummary + folded long wish + living quest line
    await setViewport(390, 844, true, "dark", 2)
    await evalPage(`window.__setMode("rich")`)
    await Bun.sleep(160)
    await evalPage(`document.querySelector('[data-msg="m-long"]')?.scrollIntoView({ block: "start" })`)
    await Bun.sleep(120)
    const midRes = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
    writeFileSync(join(shotsDir, "after-390-away-fold-dark.png"), Buffer.from(midRes.data, "base64"))
    console.log("Shot:", join(shotsDir, "after-390-away-fold-dark.png"))
  }

  need(pageErrors.length === 0, `Uncaught page errors: ${pageErrors.join(" | ")}`)
  ws.close()
  console.log("All game-chat browser & performance checks passed.")
} finally {
  await cleanup()
}
