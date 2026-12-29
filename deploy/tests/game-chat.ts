/**
 * Tests for src/web/game/chat.tsx and src/web/game/chat.css (v2):
 * 1. Pure unit & SSR coverage:
 *    - 10 real owner wish folding patterns ("One small quest: ... The owner's words: ...", numbered lists, etc.)
 *    - living QuestLine folding multiple state lines + 3 tiers (Live <=56px red, Running compact + thin bar, Needs-you gold card)
 *    - zero T3 Code "Thread" links (optional internal Quest-15 agentHref only)
 *    - Message outcome signs, gold God questions, GodHead (phone Sheet + desktop inline), Working, StateLine, guest rules
 * 2. Real Chromium browser verification at 360px, 390px, and 1440px (dark & light):
 *    - single-row phone head (<= 60px), tapping name opens dev Sheet
 *    - live quest row <= 56px, chevron unfolds details & green proof
 *    - viewport-aware NeedsBar hides when gold question is visible and appears when scrolled off-screen
 *    - zero horizontal overflow, >= 44px touch targets, >= 16px phone inputs, keyboard shortcuts, guest isolation
 *    - 60-quest scroll smoothness under 4x CPU throttling
 *
 * Use --fold-only --require-browser for the responsive God reply fixture alone.
 * Optional: pass --shots <dir> to write Round 2 screenshots (r2-*.png).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message as MessageDoc, Project, Quest, QuestState, Task, User } from "../../src/types.ts"
import {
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
import { ChromiumBrowser, findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import { findChromium } from "../logo-shots.ts"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const foldOnly = process.argv.includes("--fold-only")
const REPO = resolve(import.meta.dir, "../..")

let shotsDir: string | undefined = process.env.ICHOR_CHAT_SHOTS
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--shots" && process.argv[i + 1]) {
    shotsDir = process.argv[++i]
  } else if (process.argv[i]?.startsWith("--shots=")) {
    shotsDir = process.argv[i]!.slice("--shots=".length)
  }
}

// ==========================================================================
// 1. PURE UNIT & SSR TESTS (10 real wish styles, 3 tiers, zero T3 links, guest)
// ==========================================================================

if (!foldOnly) {
const ownerUser: User = { id: "u-owner", name: "Mario", email: "owner@example.com", role: "owner", at: NOW - 10_000_000, seen: NOW - 90 * 60_000 }
const guestUser: User = { id: "u-guest", name: "Elena", email: "elena@example.com", role: "guest", at: NOW - 5_000_000 }
const activeProject: Project = {
  ...project,
  god: { server: "north", thread: "th-god-1", link: "https://t3.example.invalid/god", model: "atelier/quill:high", started: NOW - 95_000 },
  reading: ["m-open-1"],
}

// 1a. Ten real owner-style long wishes (1,000–4,000 chars, numbered lists, "One small quest: ... The owner's words: ...")
{
  const realWishes: { text: string; expectStart: string }[] = [
    {
      text: `One quest: choose models from a list, also for the God, with an example text that says when to use which. The owner's words: "I want a model selector and an example text on how to choose each model."\n\n1. One selector everywhere.\n2. Change in the head.\n${"Extra detail about providers and limits. ".repeat(30)}`,
      expectStart: "Choose models from a list, also for the God",
    },
    {
      text: `One quest: every question comes to the God's chat, and the owner answers it there. The owner's words: "We need to redirect all questions into the God."\n\nToday:\n- Agents fail in threads.\n${"More context about redirecting questions. ".repeat(30)}`,
      expectStart: "Every question comes to the God's chat",
    },
    {
      text: `One small quest: a notification means "you have to do something", and nothing else. The owner's words: "make notifications be perfect".\n\n1. One rule in src/push.ts.\n2. Quiet for live.\n${"Notification rules and grouping details. ".repeat(30)}`,
      expectStart: 'A notification means "you have to do something"',
    },
    {
      text: `One small quest: proof of work, made by Ichor itself, for every God and every workspace. The owner's words: "Change all gods to ask for proof of work."\n\n1. Run commands on the commit.\n2. Fail on before, pass on after.\n${"Proof verification details. ".repeat(30)}`,
      expectStart: "Proof of work, made by Ichor itself",
    },
    {
      text: `One quest: speech to text that is great. The owner's words: "Make speech to text great and use stt proxy".\n\nWhat is there: src/web/composer.tsx records audio and sends to POST /v1/audio/transcriptions.\n${"Audio conversion details. ".repeat(30)}`,
      expectStart: "Speech to text that is great.",
    },
    {
      text: `One quest: everything is shown inside Ichor, and no link leads to T3 Code any more. The owner's words: "I do not want you to leave links of anything related to t3 code, diff and etc."\n\n1. No link anywhere in src/web/game/chat.tsx.\n${"Internal UI details. ".repeat(30)}`,
      expectStart: "Everything is shown inside Ichor",
    },
    {
      text: `One small, urgent quest: quests must not all stand in one line. Quest 24 is live, but shared files block everything.\n\n1. Common files like src/types.ts do not block.\n2. Wait only for special files.\n${"Concurrency details. ".repeat(30)}`,
      expectStart: "Quests must not all stand in one line.",
    },
    {
      text: `One quest: the God gets its own folder in Git, and its prompt becomes really small. The owner's words: "God needs to have its own folder to save skills, plans etc."\n\n1. Private repository cloned on servers.\n${"Home folder details. ".repeat(30)}`,
      expectStart: "The God gets its own folder in Git",
    },
    {
      text: `One small quest: an honest time estimate made from the history. The owner's words: "make the ETA better and more accurate".\n\n1. One estimate for the whole quest.\n${"Calibration details. ".repeat(30)}`,
      expectStart: "An honest time estimate made from the history.",
    },
    {
      text: `The owner's words: "Make the reading list filterable by tag, author, unread state, etc. so I can find any article on my phone in two taps."\n\n1. Keep scroll position.\n2. Verify dark and light contrast.\n${"Phone reading list details. ".repeat(30)}`,
      expectStart: "Make the reading list filterable by tag, author, unread state, etc.",
    },
  ]

  for (let i = 0; i < realWishes.length; i++) {
    const w = realWishes[i]!
    const fs = foldStats(w.text)
    need(fs.shouldFold, `Wish #${i + 1} (>1,000 chars) must fold`)
    need(!/^One\s+(small|urgent)?/i.test(fs.preview), `Wish #${i + 1} preview must strip "One quest:" boilerplate, got: ${fs.preview}`)
    need(fs.preview.startsWith(w.expectStart), `Wish #${i + 1} expected start "${w.expectStart}", got: "${fs.preview}"`)
  }

  need(!foldStats("Keep button labels short.").shouldFold, "Short message must not fold")
}

// 1b. Living QuestLine stream folding + Gold items
{
  const qWorking = byKey.working_tasks!
  const qAsking = byKey.asking!
  const qDeliv1 = byKey.delivered!
  const qDeliv2 = byKey.delivered_5!
  const qDeliv3 = byKey.delivered_4!

  const testQuests: Quest[] = [
    { ...qDeliv1, ended: NOW - 20 * 60_000, at: NOW - 50 * 60_000 },
    { ...qDeliv2, ended: NOW - 35 * 60_000, at: NOW - 70 * 60_000 },
    { ...qDeliv3, ended: NOW - 45 * 60_000, at: NOW - 80 * 60_000 },
    { ...qAsking, at: NOW - 30 * 60_000 },
    { ...qWorking, at: NOW - 100 * 60_000 },
  ]

  const testMessages: MessageDoc[] = [
    { id: "m-wish", project: project.id, from: "you", by: ownerUser.id, text: "One small quest: proof of work everywhere.\n\n" + "Detail. ".repeat(40), at: NOW - 110 * 60_000, note: "done", became: { kind: "quest", quest: qWorking.id } },
    { id: "m-ack", project: project.id, from: "god", quest: qWorking.id, text: `On it, as one quest (#${qWorking.n}): Sable is taking it.`, at: NOW - 109 * 60_000 },
    { id: `wait-${qWorking.id}-1`, project: project.id, from: "god", quest: qWorking.id, text: `Quest ${qWorking.n} waited for a slot.`, at: NOW - 105 * 60_000 },
    { id: `asking-${qAsking.id}-1`, project: project.id, from: "god", quest: qAsking.id, text: `Quest ${qAsking.n} asks for your Go.`, at: NOW - 28 * 60_000 },
    { id: `done-${qDeliv1.id}-1`, project: project.id, from: "god", quest: qDeliv1.id, text: `Quest ${qDeliv1.n} is live.\nOpen Lantern to check it.`, at: NOW - 20 * 60_000 },
    { id: "m-ask-gold", project: project.id, from: "god", text: "Should we pause exports while fixing the table, or keep both running?", at: NOW - 10 * 60_000, asks: true },
  ]

  const built = buildChatStream({
    messages: testMessages,
    quests: testQuests,
    projects: [activeProject],
    guest: false,
    meId: ownerUser.id,
  })

  const questEntries = built.stream.filter(e => e.kind === "quest")
  need(questEntries.length === testQuests.length, `Expected ${testQuests.length} living quest entries, got ${questEntries.length}`)
  const workingEntry = questEntries.find(e => e.kind === "quest" && e.quest.id === qWorking.id)
  need(workingEntry && workingEntry.kind === "quest" && workingEntry.history.length === 2, "Expected 2 folded updates on qWorking")
  need(built.gold.some(g => g.kind === "ask" && g.targetId === "m-ask-gold"), "Gold items must include unanswered God question")
  need(built.gold.some(g => g.kind === "quest" && g.targetId === qAsking.id), "Gold items must include asking quest")
}

// 1c. SSR: Every QuestState, 3-tier markup, zero T3 Code links, internal agentHref, guest rules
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
    need(!html.includes("t3.example.invalid"), `QuestLineView must never emit external T3 Code links (state=${state})`)
    need(!html.includes(">Thread<"), `QuestLineView must not show "Thread" link (state=${state})`)
    need(!html.includes("Open quest"), `QuestLineView must not show verbose "Open quest" button (state=${state})`)
    if (state === "delivered") {
      need(html.includes('data-tier="live"') && html.includes("gchat-live-mark"), "Delivered quest must render Tier 1 live row")
    } else if (state === "working") {
      need(html.includes('data-tier="run"') && html.includes("gchat-thin-bar"), "Working quest must render Tier 2 compact running row with thin bar")
    } else if (state === "judging") {
      need(html.includes("Angel") && !/\bJudge\b/i.test(html), `judging UI must say Angel, not Judge: ${html}`)
    } else if (state === "asking" || state === "push?" || state === "stuck") {
      need(html.includes('data-tier="you"') && html.includes("data-main-button"), `${state} quest must render Tier 3 gold card with action button`)
    }
  }

  // MessageOutcome for judging round 2 says "Angel, round 2" while old stored message text stays verbatim
  const angelMsgHtml = renderToStaticMarkup(createElement(Message, {
    m: { id: "m-angel-check", project: project.id, from: "you", by: ownerUser.id, text: "Old message mentioning judge stays unchanged.", at: NOW - 30_000, note: "done", became: { kind: "quest", quest: byKey.judging_round2!.id } },
    users: [ownerUser],
    projects: [activeProject],
    quests,
    media: [],
    meId: ownerUser.id,
    guest: false,
  }))
  need(angelMsgHtml.includes("Angel, round 2"), `Judging round 2 outcome sign must say Angel, round 2: ${angelMsgHtml}`)
  need(angelMsgHtml.includes("Old message mentioning judge stays unchanged."), "Old message text must remain unchanged")

  // Wants & behind
  const wantsHtml = renderToStaticMarkup(createElement(QuestLineView, {
    q: byKey.working_wants!,
    tasks: [],
    project: activeProject,
    owner: true,
    tell: () => true,
    now: NOW,
  }))
  need(wantsHtml.includes("Other models") || wantsHtml.includes("data-main-button"), "wants quest must render model choice controls")

  // Guest QuestLineView hides quest numbers, links, and owner action buttons
  const guestQuestHtml = renderToStaticMarkup(createElement(QuestLineView, {
    q: byKey.asking!,
    tasks: [],
    project: activeProject,
    owner: false,
    tell: () => true,
    now: NOW,
  }))
  need(!guestQuestHtml.includes(`#${byKey.asking!.n}`), "Guest QuestLineView must hide quest number")
  need(!guestQuestHtml.includes("data-main-button"), "Guest QuestLineView must hide owner action buttons")
}

// 1d. SSR: GodHead, Message, Working (ZERO T3 links, optional internal agent link), StateLine, DayMark, NeedsBar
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
  need(headOwner.includes("Reading your note"), "GodHead should show single crisp status line")
  need(headOwner.includes("quill, high") && headOwner.includes("north"), "GodHead should include desktop inline dev chips")

  // Shared with others: who else is here stands in the head, and the God is said to read, not "your note".
  const people = [{ id: ownerUser.id, name: "Mario", here: true, isMe: true }, { id: guestUser.id, name: "Elena", here: true, isMe: false }]
  const head = (x: object) => renderToStaticMarkup(createElement(GodHead, { project: activeProject, gods: [activeProject], members: people, quests: [], thinking: [], waiting: 0, onBack: () => {}, onBoard: () => {}, now: NOW, ...x }))
  need(head({}).includes("Elena is here too"), "The head must say who else is here")
  need(head({ thinking: [{ project: activeProject, run: activeProject.god! }] }).includes("The God is reading"), "In a shared chat the God reads, whoever wrote")
  need(!head({ members: people.map(p => ({ ...p, here: p.isMe })) }).includes("here too"), "Nobody else is here")
  const headGuest = head({ guest: true })
  need(!headGuest.includes("gchat-devbar") && !headGuest.includes("quill, high"), "Guest GodHead must not expose developer bar or model")

  // Who wrote it: name and picture for others, and a question to the owner that a member can only wait for.
  const say = (m: object, meId: string) => renderToStaticMarkup(createElement(Message, { m: { id: "x", project: activeProject.id, from: "you", text: "Hello", at: NOW, ...m } as MessageDoc, users: [ownerUser, guestUser], projects: [activeProject], quests: [], media: [], meId }))
  need(say({ by: guestUser.id }, ownerUser.id).includes(guestUser.name) && say({ by: ownerUser.id }, guestUser.id).includes(ownerUser.name), "A message of somebody else must say who wrote it")
  need(say({ by: guestUser.id }, guestUser.id).includes('data-from="me"'), "One's own message stands on one's own side")
  need(say({ from: "god", asks: true }, guestUser.id).includes("Waits for the owner") && !say({ from: "god", asks: true }, ownerUser.id).includes("Waits for the owner"), "A member must see that a question waits for the owner")

  const workOwner = renderToStaticMarkup(createElement(Working, {
    thinking: [{ project: activeProject, run: activeProject.god! }],
    typing: ["Elena"],
    guest: false,
    now: NOW,
  }))
  need(!workOwner.includes("Thread") && !workOwner.includes("t3.example.invalid"), "Working must never link to T3 Code")
  need(workOwner.includes("north") && workOwner.includes("quill, high") && workOwner.includes("Elena is typing"), "Working must render lightweight live line & typing")

  const workWithInternalAgent = renderToStaticMarkup(createElement(Working, {
    thinking: [{ project: activeProject, run: activeProject.god! }],
    guest: false,
    agentHref: r => `#w/${activeProject.id}/agent/${r.thread}`,
    now: NOW,
  }))
  need(workWithInternalAgent.includes(`href="#w/${activeProject.id}/agent/th-god-1"`), "Working should link to internal Ichor agent page when agentHref is supplied")

  const workGuest = renderToStaticMarkup(createElement(Working, {
    thinking: [{ project: activeProject, run: activeProject.god! }],
    guest: true,
    agentHref: r => `#w/${activeProject.id}/agent/${r.thread}`,
    now: NOW,
  }))
  need(!workGuest.includes("north") && !workGuest.includes("Agent"), "Guest Working must hide server and internal agent links")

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
}

// A notification opens the chat at the question of the God, also when that is answered already.
{
  const asked = { id: "f1", project: project.id, from: "god", asks: true, text: "Blue or red?", at: NOW - 2_000 } as const, answered = { id: "f2", project: project.id, from: "you", by: "owner", text: "Blue", at: NOW - 1_000 } as const
  const at = (x: object) => JSON.stringify(buildChatStream({ messages: [asked, answered], quests: [], projects: [project], focus: "f1", ...x }).stream.find(e => e.key === "f1"))
  need(at({}) && at({ guest: true, meId: "mem" }), "The chat does not open at a question.")
}
console.log("Pure unit & SSR checks passed (including 10 real wish folding patterns).")
}

// ==========================================================================
// 2. REAL HEADLESS CHROMIUM TESTS (360 / 390 / 1440, dark & light, 60 quests @ 4x CPU)
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.argv.includes("--require-browser")) throw new Error("Chromium is required for game-chat browser checks but was not found")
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
  symlinkSync(join(REPO, "node_modules"), join(tmp, "node_modules"))
  const entryTsx = join(tmp, "harness.tsx")
  writeFileSync(
    entryTsx,
    `
import React, { useCallback, useMemo, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import {
  buildChatStream,
  DayMark,
  GodHead,
  Message,
  OffscreenNeedsBar,
  QuestLineView,
  StreamRows,
  Working,
} from ${JSON.stringify(join(REPO, "src/web/game/chat.tsx"))}
import { Speaking } from ${JSON.stringify(join(REPO, "src/web/game/chat/entry.tsx"))}
import { Scroll } from ${JSON.stringify(join(REPO, "src/web/game/chat/scroll.tsx"))}
import { endSaying, forgetSaying, replaces, takePiece } from ${JSON.stringify(join(REPO, "src/web/saying.ts"))}
import { TipAnnouncer, useKeys } from ${JSON.stringify(join(REPO, "src/web/game/kit.tsx"))}
import { etaModel } from ${JSON.stringify(join(REPO, "src/web/game/glance.ts"))}
import { Icon } from ${JSON.stringify(join(REPO, "src/web/ui.tsx"))}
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
const leaderById = new Map(leaders.map(l => [l.id, l]))

const longWish =
  "One small quest: make the whole reading list filterable by tag, author, unread state, and saved date so that on my phone I can find any article in two taps. The owner's words: \\"Make the reading list filterable on phone without wrapping into three lines.\\"\\n\\n" +
  "1. Right now when I open Lantern on the train, the filter bar wraps into three lines and pushes the first article off screen.\\n" +
  "2. Coming back from an article loses my scroll position and selected tag.\\n" +
  "3. Keep desktop keyboard shortcuts (/, j, k, Enter) working, verify dark and light contrast, and remember the last chosen sort order across reloads."

function makeScenario(mode: string) {
  if (mode === "god-expand") {
    const qWithQuestion = {
      ...byKey.asking!,
      id: "q-expand-ask",
      n: 42,
      state: "asking" as const,
      at: ago(20),
      questions: [
        {
          id: "qn-expand-1",
          n: 1,
          who: "leader" as const,
          thread: "th-q-42",
          server: "north",
          at: ago(6),
          parts: [{ text: "Which report format should we keep?", choices: ["Summary", "Detailed"] }],
          about: "other" as const,
          kind: "asked" as const,
          state: "open" as const,
        },
      ],
    }
    const fillers = Array.from({ length: 8 }, (_, i) => ({
      id: \`m-filler-\${i + 1}\`,
      project: lantern.id,
      from: "you" as const,
      by: owner.id,
      text: \`Earlier check-in note \${i + 1} so the thread has enough height to scroll at desktop width.\`,
      at: ago(180 - i * 4),
    }))
    const longGodA =
      "Here is the first detailed plan update from the God before any edits start.\\n\\n" +
      "1. Every God text reply opens expanded by default, including unwatched replies.\\n" +
      "2. Folding one reply leaves its neighbors untouched.\\n" +
      "3. Choices stay saved per reader, workspace and message across live updates.\\n\\n" +
      "Additional context for the first long reply. ".repeat(5) + "GOD_LONG_A_TAIL"
    const longGodB =
      "Here is the second detailed update so you can verify independent folding and scroll anchoring.\\n\\n" +
      "1. Keyboard focus stays on the toggle button after activation.\\n" +
      "2. Reading position stays steady when a new reply arrives below.\\n" +
      "3. Streaming replies transition cleanly into one saved row.\\n\\n" +
      "Additional context for the second long reply. ".repeat(5) + "GOD_LONG_B_TAIL"
    return {
      project: lantern,
      shared: false,
      guest: false,
      archived: false,
      quests: [qWithQuestion],
      tasks: [],
      messages: [
        ...fillers,
        { id: "m-long", project: lantern.id, from: "you" as const, by: owner.id, text: longWish, at: ago(120) },
        { id: "m-god-long-a", project: lantern.id, from: "god" as const, text: longGodA, at: ago(90) },
        { id: "m-god-long-b", project: lantern.id, from: "god" as const, text: longGodB, at: ago(60) },
        { id: "m-god-three", project: lantern.id, from: "god" as const, text: "Plan ready.\\nTests passed.\\nReview next.", at: ago(43) },
        { id: "m-god-two", project: lantern.id, from: "god" as const, text: "**Build** passed.\\nReady to review.", at: ago(42) },
        { id: "m-god-wrap", project: lantern.id, from: "god" as const, text: "The workspace report is ready for review. It includes the latest changes, test results and remaining questions for the team.", at: ago(41) },
        { id: "m-god-short", project: lantern.id, from: "god" as const, text: "Short update ready.", at: ago(40) },
        {
          id: "m-notice-message",
          project: lantern.id,
          from: "god" as const,
          text:
            "Proactive note from the God so you have context before replying.\\n\\n" +
            "Additional notice context that exceeds the human fold threshold. ".repeat(5) + "NOTICE_MSG_TAIL",
          at: ago(32),
          ownerOnly: true,
          notice: { kind: "message" as const },
        },
        {
          id: "m-notice-progress",
          project: lantern.id,
          from: "god" as const,
          quest: qWithQuestion.id,
          text: "On it, started Quest 42.",
          at: ago(28),
          ownerOnly: true,
          notice: { kind: "progress" as const, quest: qWithQuestion.id },
        },
        {
          id: "m-notice-warning",
          project: lantern.id,
          from: "god" as const,
          text: "Quest unavailable.",
          at: ago(24),
          ownerOnly: true,
          notice: { kind: "warning" as const, quest: "missing-quest-999" },
        },
        {
          id: "m-notice-request",
          project: lantern.id,
          from: "god" as const,
          quest: qWithQuestion.id,
          text: "Keep the summary?",
          at: ago(20),
          asks: true,
          ownerOnly: true,
          notice: { kind: "request" as const, quest: qWithQuestion.id },
        },
        { id: "m-agent-qn", project: lantern.id, from: "god" as const, quest: qWithQuestion.id, question: "qn-expand-1", text: "Which report format should we keep?", at: ago(6), asks: true },
      ],
      thinking: [],
      typing: [],
    }
  }
  if (mode === "little") {
    return {
      project: cinder,
      guest: false,
      archived: false,
      quests: [
        { ...byKey.delivered!, id: "q-c-1", n: 1, project: "cinder", title: "Verify dark and light button contrast", evidence: ["All buttons measured >= 4.5:1 in dark and light modes."], at: ago(40), ended: ago(15) },
      ],
      tasks: [],
      messages: [
        { id: "m-c1", project: "cinder", from: "you" as const, by: owner.id, text: "Check contrast across dark and light themes.", at: ago(42), note: "done" as const, became: { kind: "quest" as const, quest: "q-c-1" } },
        { id: "done-q-c-1", project: "cinder", from: "god" as const, quest: "q-c-1", text: "Quest 1 is live: all buttons exceed 4.5:1.\\nCheck any page in dark or light mode.", at: ago(15) },
        { id: "m-c2", project: "cinder", from: "god" as const, text: "Everything in Cinder Notes is quiet and ready for your next wish.", at: ago(14) },
      ],
      thinking: [],
      typing: [],
    }
  }

  const isGuest = mode === "guest"
  const isShared = mode === "shared" || isGuest
  const isArchived = mode === "archived"
  const proj = isArchived ? { ...lantern, archived: ago(10), god: undefined } : lantern

  const qAsk = { ...byKey.asking!, at: ago(28) }
  const qWork = { ...byKey.working_tasks!, at: ago(115) }
  const qStuck = { ...byKey.stuck_rounds!, at: ago(38) }
  const qDel1 = { ...byKey.delivered!, evidence: ["Verified collapsed sections persist across reload at 390px and 1440px."], at: ago(85), ended: ago(22) }
  const qDel2 = { ...byKey.delivered_5!, at: ago(140), ended: ago(34) }
  const qDel3 = { ...byKey.delivered_4!, at: ago(160), ended: ago(48) }
  const qExtras = Array.from({ length: 54 }, (_, i) => ({
    id: \`q-bulk-\${i + 1}\`,
    n: 100 + i + 1,
    project: lantern.id,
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
    { id: "m-long", project: lantern.id, from: "you" as const, by: owner.id, text: longWish, at: ago(120), note: "done" as const, became: { kind: "quest" as const, quest: qWork.id } },
    { id: "m-ack-work", project: lantern.id, from: "god" as const, quest: qWork.id, text: \`On it, as one quest (#\${qWork.n}): Sable is planning the filter bar and scroll memory.\`, at: ago(119) },
    { id: \`wait-\${qWork.id}-1\`, project: lantern.id, from: "god" as const, quest: qWork.id, text: \`Quest \${qWork.n} waited for a free slot.\`, at: ago(110) },
    { id: \`done-\${qDel1.id}-1\`, project: lantern.id, from: "god" as const, quest: qDel1.id, text: \`Quest \${qDel1.n} is live: Remember collapsed sections across visits.\\nOpen Lantern to see collapsed state persist.\`, at: ago(22) },
    { id: "m-stuck-q", project: lantern.id, from: "you" as const, by: owner.id, text: "Check why the judge rejected the drag-and-drop sort.", at: ago(42), note: "done" as const, became: { kind: "quest" as const, quest: qStuck.id } },
    { id: \`stuck-\${qStuck.id}-1\`, project: lantern.id, from: "god" as const, quest: qStuck.id, text: \`Quest \${qStuck.n} did not pass in 3 rounds.\`, at: ago(38) },
    { id: \`asking-\${qAsk.id}-1\`, project: lantern.id, from: "god" as const, quest: qAsk.id, text: \`Quest \${qAsk.n} asks for your Go.\`, at: ago(28) },
    { id: "m-god-ask", project: lantern.id, from: "god" as const, text: "Do you want me to pause the weekly export while we fix the table layout, or keep both running in parallel?", at: ago(8), asks: true },
    { id: "m-open", project: lantern.id, from: "you" as const, by: isGuest ? guest.id : owner.id, text: "Keep both running, prioritize the mobile filter bar first.", at: ago(10), note: "open" as const },
  ]

  return {
    project: proj,
    shared: isShared,
    guest: isGuest,
    archived: isArchived,
    quests: allQ,
    tasks: baseTasks,
    messages: msgs,
    thinking: isArchived ? [] : [{ project: proj, run: lantern.god! }],
    typing: isShared ? ["Elena"] : [],
  }
}

function Harness() {
  const [mode, setMode] = useState(() => new URLSearchParams(location.search).get("mode") || "rich")
  const [flashed, setFlashed] = useState<string | undefined>()
  const [ensureTarget, setEnsureTarget] = useState<{ id: string; type: "msg" | "quest" } | undefined>()
  const [actions, setActions] = useState<string[]>([])
  const [extraMsgs, setExtraMsgs] = useState<any[]>([])
  const [replayVersion, setReplayVersion] = useState(0)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)

  ;(window as any).__setMode = (m: string) => { setFlashed(undefined); setEnsureTarget(undefined); setExtraMsgs([]); setReplayVersion(0); setMode(m) }
  ;(window as any).__getActions = () => actions
  ;(window as any).__streamStart = (key: string, text: string, from = 0) => {
    takePiece({ key, project: lantern.id, at: from ? undefined : Date.now(), from, text })
  }
  ;(window as any).__streamFinish = (id: string, text: string) => {
    const key = replaces({ id, project: lantern.id, text })
    const msg = { id, project: lantern.id, from: "god" as const, text, at: Date.now() }
    setExtraMsgs(prev => [...prev.filter(x => x.id !== id), msg])
    if (key) endSaying([key])
  }
  ;(window as any).__appendGodReply = (id: string, text: string) => {
    const msg = { id, project: lantern.id, from: "god" as const, text, at: Date.now() }
    setExtraMsgs(prev => [...prev.filter(x => x.id !== id), msg])
  }
  ;(window as any).__appendNotice = (id: string, kind: "message" | "progress" | "warning" | "request", text: string, quest?: string, asks?: boolean) => {
    const msg = { id, project: lantern.id, from: "god" as const, text, at: Date.now(), ownerOnly: true, ...(asks ? { asks: true } : {}), notice: { kind, ...(quest ? { quest } : {}) } }
    setExtraMsgs(prev => [...prev.filter(x => x.id !== id), msg])
  }
  ;(window as any).__reconnectReplay = (newId: string, newText: string) => {
    forgetSaying()
    setReplayVersion(v => v + 1)
    setExtraMsgs(prev => [
      ...prev.map(x => ({ ...x })),
      { id: "m-notice-message", project: lantern.id, from: "god" as const, text: "Proactive note from the God so you have context before replying.\\n\\n" + "Additional notice context that exceeds the human fold threshold. ".repeat(5) + "NOTICE_MSG_TAIL", at: ago(32), ownerOnly: true, notice: { kind: "message" as const } },
      { id: newId, project: lantern.id, from: "god" as const, text: newText, at: Date.now(), ownerOnly: true, notice: { kind: "warning" as const } },
    ])
  }

  const sc = useMemo(() => makeScenario(mode), [mode])
  const allProjects = [sc.project ?? lantern, cinder]
  const usualMap = useMemo(() => usual(sc.quests, sc.tasks, lantern.id), [sc.quests, sc.tasks])
  const sharedEta = useMemo(() => etaModel(sc.quests, sc.tasks), [sc.quests, sc.tasks])

  const mergedMessages = useMemo(() => {
    const byId = new Map<string, any>()
    for (const m of sc.messages) byId.set(m.id, replayVersion ? { ...m } : m)
    // Simulate duplicate delivery during reconnect replay, deduped by id.
    for (const m of extraMsgs) byId.set(m.id, replayVersion ? { ...m } : m)
    return [...byId.values()]
  }, [sc.messages, extraMsgs, replayVersion])

  const built = useMemo(() => buildChatStream({
    messages: mergedMessages,
    quests: sc.quests,
    projects: allProjects,
    guest: sc.guest,
    meId: sc.guest ? guest.id : owner.id,
  }), [sc, mergedMessages])

  const jumpTo = useCallback((id: string, type: "msg" | "quest", flash = true) => {
    setEnsureTarget({ id, type })
    if (flash) setFlashed(id)
    requestAnimationFrame(() => {
      const sel = type === "quest" ? \`[data-quest="\${CSS.escape(id)}"]\` : \`[data-msg="\${CSS.escape(id)}"]\`
      const el = scrollerRef.current?.querySelector<HTMLElement>(sel)
      if (el) el.scrollIntoView({ block: "center" })
    })
  }, [])
  ;(window as any).__jumpTo = jumpTo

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

  const tellAction = useCallback((questId: string, what: string, text?: string) => {
    setActions(a => [...a, \`quest:\${questId}:\${what}:\${text ?? ""}\`])
    return true
  }, [])
  const tellByQuest = useMemo(() => {
    const m = new Map<string, (what: string, text?: string) => boolean>()
    for (const q of sc.quests) m.set(q.id, (what, text) => tellAction(q.id, what, text))
    return m
  }, [sc.quests, tellAction])

  const renderEntry = useCallback((it: (typeof built.stream)[number]) => {
    if (it.kind === "day") return <DayMark key={it.key} at={it.at} count={it.count} />
    if (it.kind === "quest") {
      return (
        <div key={it.key} className="gchat-item" data-flash={flashed === it.quest.id || undefined}>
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
            hideBuilt={it.hideBuilt}
            focusedMsgId={flashed}
            tell={tellByQuest.get(it.quest.id)!}
          />
        </div>
      )
    }
    if (it.kind === "msg") {
      return (
        <div key={it.key} className={\`gchat-item gchat-item-msg\${it.follows ? " gchat-item-follows" : ""}\`} data-msg={it.message.id} data-flash={flashed === it.message.id || undefined}>
          <Message
            m={it.message}
            users={users}
            projects={allProjects}
            quests={sc.quests}
            media={[]}
            meId={sc.guest ? guest.id : owner.id}
            names={["Lantern", "Elena"]}
            follows={it.follows}
            guest={sc.guest}
            needsAnswer={it.needsAnswer}
            focused={flashed === it.message.id}
            connected
            onAnswerQuestion={() => true}
            onReplyAsk={() => composerRef.current?.focus()}
          />
        </div>
      )
    }
    return null
  }, [tasksByQuest, sc, usualMap, sharedEta, flashed, allProjects, jumpTo, tellByQuest])

  return (
    <div className="app" data-page="chat" data-view="chat">
      <nav className="rail" aria-label="Gods">
        <header><span style={{ fontWeight: 700, letterSpacing: "0.08em", paddingLeft: 8 }}>ICHOR</span></header>
        <div className="rail-list">
          <ul>
            <li><button type="button" className="row-chat" aria-current="page"><b>{sc.project?.name}</b><small>{waiting > 0 ? \`\${waiting} need you\` : "Ready"}</small></button></li>
            <li><button type="button" className="row-chat"><b>Cinder Notes</b><small>Ready</small></button></li>
          </ul>
        </div>
      </nav>
      <main className="chatpane gchat">
        <GodHead
          project={sc.project}
          gods={[sc.project ?? lantern]}
          members={sc.shared ? [{ id: owner.id, name: "Mario", here: true, isMe: !sc.guest }, { id: guest.id, name: "Elena", here: true, isMe: sc.guest }] : []}
          quests={sc.quests}
          tasks={sc.tasks}
          usualMap={usualMap}
          thinking={sc.thinking}
          waiting={waiting}
          guest={sc.guest}
          archived={sc.archived}
          onBack={() => setActions(a => [...a, "back"])}
          onBoard={() => setActions(a => [...a, "board"])}
          onSettings={!sc.guest ? () => setActions(a => [...a, "settings"]) : undefined}
        />
        <OffscreenNeedsBar scrollRef={scrollerRef} items={built.gold} onJump={item => jumpTo(item.targetId, item.targetType)} />
        {mode === "god-expand" ? (
          <Scroll
            scrollRef={scrollerRef}
            innerRef={innerRef}
            chatKey={\`test-god-expand-\${lantern.id}\`}
            divider=""
            count={built.stream.length}
            first={built.stream[0]?.key}
            last={built.stream.at(-1)?.key}
          >
            <StreamRows entries={built.stream} renderEntry={renderEntry} />
            <Speaking project={sc.project?.id} users={users} projects={allProjects} meId={owner.id} MessageComponent={Message} />
            <Working thinking={sc.thinking} typing={sc.typing} guest={sc.guest} />
          </Scroll>
        ) : (
          <div className="scroller">
            <div ref={scrollerRef} className="chat" role="log" aria-label="Messages" tabIndex={0}>
              <div className="gchat-stream">
                <StreamRows entries={built.stream} renderEntry={renderEntry} />
                <Working thinking={sc.thinking} typing={sc.typing} guest={sc.guest} />
              </div>
            </div>
          </div>
        )}
        {sc.archived ? (
          <div className="archived-bar" role="status">
            <p>This workspace is archived. Nothing runs.</p>
            {!sc.guest && <button type="button" className="go" onClick={() => setActions(a => [...a, "unarchive"])}>Bring it back</button>}
          </div>
        ) : (
          <form className="say" onSubmit={e => e.preventDefault()}>
            <div className="write">
              <textarea ref={composerRef} rows={1} placeholder={\`Write to \${sc.project?.name}\`} aria-label="Message" />
              <button type="submit" className="send" aria-label="Send"><Icon name="send" size={16} /></button>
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
        <button type="button"><Icon name="list" />Gods</button>
        <button type="button" aria-current="page"><Icon name="chat" />God</button>
        <button type="button"><Icon name="quests" />Quests{waiting > 0 && <b className="count">{waiting}</b>}</button>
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
    minify: true,
    publicPath: "/",
    define: { "process.env.NODE_ENV": '"production"' },
  })
  need(builtJs.success, `Harness build failed: ${builtJs.logs.map(l => l.message).join("\n")}`)
  const assets = new Map<string, { body: ArrayBuffer; type: string }>()
  let mainJs = ""
  for (const out of builtJs.outputs) {
    const buf = await out.arrayBuffer()
    const name = basename(out.path)
    if (out.kind === "entry-point") mainJs = new TextDecoder().decode(buf)
    else assets.set(`/${name}`, { body: buf, type: out.type || "application/octet-stream" })
  }
  const cssBundle = [
    readFileSync(join(REPO, "src/web/design/tokens.css"), "utf8"),
    readFileSync(join(REPO, "src/web/style.css"), "utf8"),
    readFileSync(join(REPO, "src/web/game/kit.css"), "utf8"),
    readFileSync(join(REPO, "src/web/game/golive.css"), "utf8"),
    readFileSync(join(REPO, "src/web/game/chat.css"), "utf8"),
    readFileSync(join(REPO, "src/web/game/chat/notice.css"), "utf8"),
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

  if (!foldOnly) {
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
    const res = await evalPage<{ overflow: string[]; smallTargets: string[]; smallInput: string[]; headHeight: number; tallLiveRows: string[] }>(`(() => {
      const overflow = [];
      for (const el of [document.documentElement, document.body, document.querySelector(".app"), document.querySelector("main"), document.querySelector(".gchat-head"), document.querySelector(".gchat-needs-bar"), document.querySelector(".chat"), document.querySelector(".gchat-stream")]) {
        if (!el || getComputedStyle(el).display === "none") continue;
        if (el.scrollWidth > el.clientWidth + 1) overflow.push(el.tagName + "." + el.className + "(" + el.scrollWidth + ">" + el.clientWidth + ")");
      }
      const smallTargets = [];
      const smallInput = [];
      const tallLiveRows = [];
      for (const row of document.querySelectorAll('.gchat-qrow[data-tier="live"] .gchat-qrow-bar')) {
        const r = row.getBoundingClientRect();
        if (r.height > 56.5) tallLiveRows.push(Math.round(r.height) + "px");
      }
      const headHeight = Math.round(document.querySelector(".gchat-head")?.getBoundingClientRect().height || 0);
      if (${mobile}) {
        for (const row of document.querySelectorAll('.gchat-qrow[data-expanded="false"]')) {
          if (row.getBoundingClientRect().height > 64) overflow.push("Tall folded row: " + row.dataset.quest);
        }
        const selectors = ".gchat-icon-btn, .gchat-head-id, .gchat-needs-btn, .gchat-needs-step, .gchat-fold-btn, .gchat-chev-btn, .gchat-qcard-actions .gk-btn";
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
      return { overflow, smallTargets, smallInput, headHeight, tallLiveRows };
    })()`)
    need(res.overflow.length === 0, `[${label}] Horizontal overflow: ${res.overflow.join(", ")}`)
    need(res.smallTargets.length === 0, `[${label}] Phone touch targets < 44px: ${res.smallTargets.join(", ")}`)
    need(res.smallInput.length === 0, `[${label}] Phone input font-size < 16px: ${res.smallInput.join(", ")}`)
    need(res.tallLiveRows.length === 0, `[${label}] Live quest row exceeded 56px: ${res.tallLiveRows.join(", ")}`)
    if (mobile) {
      // A long count line has a row of its own under the name.
      const most = await evalPage<number>(`document.querySelector(".gchat-head")?.hasAttribute("data-wide") ? 70 : 60`)
      need(res.headHeight <= most, `[${label}] Phone head must be compact <= ${most}px, got ${res.headHeight}px`)
    }
  }

  await setViewport(390, 844, true, "dark")
  await cdp("Page.navigate", { url: `${baseUrl}/?mode=rich` })
  await waitFor(`document.querySelector(".gchat-head")`, "game chat loaded")

  // Scroll to bottom so newest messages are rendered
  await evalPage(`(() => { const c = document.querySelector(".chat"); if (c) c.scrollTop = c.scrollHeight; })()`)
  await Bun.sleep(150)
  await evalPage(`(() => { const c = document.querySelector(".chat"); if (c) c.scrollTop = c.scrollHeight; })()`)
  await Bun.sleep(120)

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
    if (mobile) {
      for (const keyboard of [false, true]) {
        const fits = await evalPage<boolean>(`(async () => {
          const scroller = document.querySelector(".chat");
          const field = document.querySelector(".say textarea");
          const bottom = ${keyboard ? h - 300 : h};
          document.documentElement.style.setProperty("--vv-height", bottom + "px");
          if (${keyboard}) field.focus();
          await new Promise(requestAnimationFrame);
          scroller.scrollTop = scroller.scrollHeight;
          const viewport = scroller.getBoundingClientRect();
          const last = [...scroller.querySelectorAll(".gchat-msg")].at(-1).getBoundingClientRect();
          const composer = document.querySelector(".say").getBoundingClientRect();
          const tabs = document.querySelector(".tabbar").getBoundingClientRect();
          field.blur();
          document.documentElement.style.removeProperty("--vv-height");
          return last.bottom > viewport.top && last.bottom <= viewport.bottom + 1 && viewport.bottom <= composer.top + 1
            && composer.bottom <= Math.min(bottom, tabs.height ? tabs.top : bottom) + 1;
        })()`)
        need(fits, `Last message or composer covered at ${w}px, simulated keyboard=${keyboard}`)
      }
    }
  }

  // Interactive flows at 390px dark
  await setViewport(390, 844, true, "dark")

  // 1) Tapping GodHead name on phone opens developer Sheet with Model/Server/Running/Needs you; Escape closes it
  {
    await evalPage(`document.querySelector(".gchat-head-id").click()`)
    await Bun.sleep(100)
    const sheetText = await evalPage<string>(`document.querySelector(".gk-sheet")?.textContent || ""`)
    need(sheetText.includes("Model") && sheetText.includes("quill, high") && sheetText.includes("north"), `Phone head Sheet missing dev stats: ${sheetText}`)
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await Bun.sleep(80)
    need(await evalPage<boolean>(`!document.querySelector(".gk-sheet")`), "Escape must close GodHead Sheet")
  }

  // 2) Viewport-aware NeedsBar: hides visible gold question when on screen, shows it when scrolled away
  {
    // At bottom, m-god-ask is visible -> NeedsBar must NOT show "Do you want me to pause"
    await evalPage(`(() => { const c = document.querySelector(".chat"); c.scrollTop = c.scrollHeight; })()`)
    await Bun.sleep(180)
    const barAtBottom = await evalPage<string>(`document.querySelector(".gchat-needs-bar")?.textContent || ""`)
    need(!barAtBottom.includes("Do you want me to pause"), `NeedsBar must NOT show gold question already visible on screen: "${barAtBottom}"`)

    // Scroll to top -> m-god-ask is now off-screen -> NeedsBar MUST appear with it
    await evalPage(`(() => { const c = document.querySelector(".chat"); c.scrollTop = 0; })()`)
    await Bun.sleep(180)
    const barAtTop = await evalPage<string>(`document.querySelector(".gchat-needs-bar")?.textContent || ""`)
    need(barAtTop.includes("Do you want me to pause"), `NeedsBar must show off-screen gold question when scrolled away: "${barAtTop}"`)

    // Tap Answer -> jumps down to gold question
    await evalPage(`document.querySelector(".gchat-needs-btn").click()`)
    await Bun.sleep(180)
    const scrollAfter = await evalPage<number>(`document.querySelector(".chat").scrollTop`)
    need(scrollAfter > 400, `Clicking NeedsBar jump button must scroll to gold item (scrollTop=${scrollAfter})`)
  }

  // 3) Long wish folding & unfolding (scroll to m-long without flashing so it stays folded)
  {
    await evalPage(`window.__jumpTo("m-long", "msg", false)`)
    await Bun.sleep(150)
    const preview = await evalPage<string>(`document.querySelector('[data-msg="m-long"] .gchat-fold-preview')?.textContent || ""`)
    need(preview.startsWith("Make the whole reading list filterable"), `Folded preview must strip "One small quest:" and show what is wanted, got: "${preview}"`)
    await evalPage(`document.querySelector('[data-msg="m-long"] .gchat-fold-btn').click()`)
    await Bun.sleep(80)
    const expanded = await evalPage<boolean>(`!document.querySelector('[data-msg="m-long"] .gchat-fold-preview')`)
    need(expanded, "Clicking Show full message must unfold full text")
    await evalPage(`document.querySelector('[data-msg="m-long"] .gchat-fold-btn').click()`)
    await Bun.sleep(80)
  }

  // One tap reveals the current work and history without following the quest link.
  {
    const row = `.gchat-qrow[data-quest="${byKey.working_tasks!.id}"]`
    await evalPage(`window.__jumpTo(${JSON.stringify(byKey.working_tasks!.id)}, "quest", false)`)
    await Bun.sleep(150)
    const height = await evalPage<number>(`document.querySelector('${row}').getBoundingClientRect().height`)
    need(height >= 44 && height <= 64, `Running row at 390px is ${height}px`)
    await evalPage(`document.querySelector('${row} .gchat-chev-btn[aria-expanded="false"]').click()`)
    await waitFor(`document.querySelector('${row} .gchat-qfold-history')`, "running quest history")
    await evalPage(`document.querySelector('${row} .gchat-chev-btn[aria-expanded="true"]').click()`)
  }

  // 4) Live quest row <=56px, chevron unfolds built + green proof; gold card actions & Change form work
  {
    await evalPage(`window.__jumpTo(${JSON.stringify(byKey.delivered!.id)}, "quest")`)
    await Bun.sleep(150)
    const liveSel = `[data-quest="${byKey.delivered!.id}"]`
    const liveH = await evalPage<number>(`document.querySelector('${liveSel} .gchat-qrow-bar').getBoundingClientRect().height`)
    need(liveH <= 56.5, `Live quest row must be <= 56px, got ${liveH}px`)
    await evalPage(`document.querySelector('${liveSel} .gchat-chev-btn').click()`)
    await Bun.sleep(80)
    const hasGreenProof = await evalPage<boolean>(`Boolean(document.querySelector('${liveSel} .gchat-proof-item'))`)
    need(hasGreenProof, "Unfolding live quest with evidence must show green proof item")

    await evalPage(`window.__jumpTo(${JSON.stringify(byKey.asking!.id)}, "quest")`)
    await Bun.sleep(150)
    const askSel = `[data-quest="${byKey.asking!.id}"]`
    await evalPage(`([...document.querySelectorAll('${askSel} button')].find(b => b.textContent.includes('Change something'))).click()`)
    await Bun.sleep(80)
    need(await evalPage<boolean>(`Boolean(document.querySelector('${askSel} .gchat-qcard-form textarea'))`), "Change something must open inline form")
    await checkLayout("inline-form-390", true)
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await Bun.sleep(80)
    need(await evalPage<boolean>(`!document.querySelector('${askSel} .gchat-qcard-form')`), "Escape must close inline form")

    await evalPage(`document.querySelector('${askSel} [data-main-button]').click()`)
    await Bun.sleep(80)
    const acts = await evalPage<string[]>(`window.__getActions()`)
    need(acts.some(a => a.includes(`quest:${byKey.asking!.id}:go:`)), `Go button must fire tell("go"), got ${JSON.stringify(acts)}`)
  }

  // 5) Keyboard shortcut `g` jumps to off-screen gold item
  {
    await evalPage(`(() => { document.activeElement?.blur?.(); document.querySelector(".chat").scrollTop = 0; })()`)
    await Bun.sleep(120)
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "g", code: "KeyG" })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "g", code: "KeyG" })
    await Bun.sleep(140)
    const scrollG = await evalPage<number>(`document.querySelector(".chat").scrollTop`)
    need(scrollG > 300, `Pressing 'g' shortcut must jump to gold item (scrollTop=${scrollG})`)
  }

  // 6) Guest, Shared, Little, Archived modes + zero T3 Code links anywhere + tabbar icons present
  for (const m of ["guest", "shared", "little", "archived"]) {
    await evalPage(`window.__setMode(${JSON.stringify(m)})`)
    await Bun.sleep(120)
    await evalPage(`(() => { const c = document.querySelector(".chat"); if (c) c.scrollTop = c.scrollHeight; })()`)
    await Bun.sleep(100)
    await checkLayout(`${m}-390-dark`, true)
    const tabIcons = await evalPage<number>(`document.querySelectorAll(".tabbar svg.icon").length`)
    need(tabIcons === 3, `Tabbar must show all 3 icons, got ${tabIcons}`)
    const t3Leak = await evalPage<boolean>(`document.body.innerHTML.includes("t3.example.invalid")`)
    need(!t3Leak, `[${m}] Must never leak T3 Code links into DOM`)
    if (m === "guest") {
      const leaked = await evalPage<boolean>(`Boolean(document.querySelector(".gchat-devbar") || document.querySelector("[data-main-button]") || document.querySelector(".gchat-qrow-num"))`)
      need(!leaked, "Guest mode must not render developer bar, quest numbers, or owner action buttons")
    }
  }

  // 7) Windowed 60-quest scroll perf @ 4x CPU throttle (measure real frame times + mounted DOM count)
  await evalPage(`window.__setMode("rich")`)
  await Bun.sleep(120)
  await setViewport(390, 844, true, "dark")
  const mountedCount = await evalPage<number>(`document.querySelectorAll(".gchat-item").length`)
  need(mountedCount >= 60, `Expected 60+ quests in stress benchmark (got ${mountedCount})`)

  await cdp("Emulation.setCPUThrottlingRate", { rate: 4 })
  const perf = await evalPage<{ frames: number; medianMs: number; avgMs: number; fps: number; p95Ms: number; maxMs: number }>(`new Promise(resolve => {
    const scroller = document.querySelector(".chat");
    const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop = 0;
    const times = [];
    let last = performance.now();
    let step = 0;
    const total = 48;
    function tick(now) {
      times.push(now - last);
      last = now;
      step++;
      scroller.scrollTop = Math.round((step / total) * maxScroll);
      if (step < total) requestAnimationFrame(tick);
      else {
        const usable = times.slice(3);
        const sorted = [...usable].sort((a, b) => a - b);
        const medianMs = sorted[Math.floor(sorted.length / 2)] || 0;
        const avgMs = usable.reduce((a, b) => a + b, 0) / Math.max(1, usable.length);
        const fps = avgMs > 0 ? 1000 / avgMs : 0;
        const p95Ms = sorted[Math.floor(sorted.length * 0.95)] || 0;
        const maxMs = sorted[sorted.length - 1] || 0;
        resolve({
          frames: usable.length,
          medianMs: +medianMs.toFixed(1),
          avgMs: +avgMs.toFixed(1),
          fps: +fps.toFixed(1),
          p95Ms: +p95Ms.toFixed(1),
          maxMs: +maxMs.toFixed(1),
        });
      }
    }
    requestAnimationFrame(tick);
  })`)
  await cdp("Emulation.setCPUThrottlingRate", { rate: 1 })
  console.log(`60-quest scroll @ 4x CPU (390px, ${mountedCount} mounted): median=${perf.medianMs}ms avg=${perf.avgMs}ms (~${perf.fps} fps) p95=${perf.p95Ms}ms max=${perf.maxMs}ms`)
  // The median tells whether it scrolls smoothly; the average drops when the other checks hold the machine.
  need(perf.medianMs <= 22 && perf.fps >= 30, `60-quest scroll below smoothness target @ 4x CPU: ${JSON.stringify(perf)}`)

  // Optional Round 2 screenshots (--shots <dir>)
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true })
    const snap = async (file: string, mode: string, w: number, h: number, mobile: boolean, theme: "dark" | "light", scrollFn?: string) => {
      await setViewport(w, h, mobile, theme, 2)
      await evalPage(`window.__setMode(${JSON.stringify(mode)})`)
      await Bun.sleep(180)
      if (scrollFn) {
        await evalPage(scrollFn)
        await Bun.sleep(160)
      } else {
        await evalPage(`(() => { const c = document.querySelector(".chat"); if (c) c.scrollTop = c.scrollHeight; })()`)
        await Bun.sleep(140)
        await evalPage(`(() => { const c = document.querySelector(".chat"); if (c) c.scrollTop = c.scrollHeight; })()`)
        await Bun.sleep(160)
      }
      const res = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
      writeFileSync(join(shotsDir!, file), Buffer.from(res.data, "base64"))
      console.log("Shot:", join(shotsDir!, file))
    }

    await snap("r2-360-dark.png", "rich", 360, 740, true, "dark")
    await snap("r2-390-dark.png", "rich", 390, 844, true, "dark")
    await snap("r2-390-light.png", "rich", 390, 844, true, "light")
    await snap("r2-390-away-fold-dark.png", "rich", 390, 844, true, "dark", `window.__jumpTo("m-long", "msg", false)`)
    await snap("r2-390-little-dark.png", "little", 390, 844, true, "dark")
    await snap("r2-390-shared-guest-dark.png", "guest", 390, 844, true, "dark")
    await snap("r2-1440-dark.png", "rich", 1440, 900, false, "dark")
    await snap("r2-1440-light.png", "rich", 1440, 900, false, "light")
    // Also capture the tapped GodHead Sheet on 390px
    await snap("r2-390-head-sheet-dark.png", "rich", 390, 844, true, "dark", `(() => { const c = document.querySelector(".chat"); c.scrollTop = c.scrollHeight; document.querySelector(".gchat-head-id").click(); })()`)
  }

  need(pageErrors.length === 0, `Uncaught page errors: ${pageErrors.join(" | ")}`)
  ws.close()
  console.log("All game-chat v2 browser & performance checks passed.")
  }

  // ==========================================================================
  // 3. GOD REPLY EXPANSION, TOGGLES, LIVE UPDATES & RECONNECT (CHROMIUM + WEBKIT)
  // ==========================================================================
  // Collect threshold failures until all widths have their before/after evidence.
  const foldFailures: string[] = []
  const streamStart = "Streaming update."
  const streamText = streamStart + "\nChecks passed.\nSTREAM_TAIL"
  const reconnectText =
    "Unwatched God reply received during reconnect replay that must open expanded by default.\\n\\n" +
    "Extra reconnect details to exceed the human fold threshold. ".repeat(5) + "RECONNECT_TAIL"
  const awayText =
    "New unwatched God reply arriving while the reader is scrolled up reading an older reply.\\n\\n" +
    "Extra away reply details to exceed the human fold threshold. ".repeat(5) + "AWAY_TAIL"
  const bottomText =
    "New unwatched God reply arriving while the reader is following the bottom of the chat.\\n\\n" +
    "Extra bottom reply details to exceed the human fold threshold. ".repeat(5) + "BOTTOM_TAIL"

  const openPage = async (p: PageHandle, url: string) => {
    await p.eval("window.before = true").catch(() => {})
    await p.navigate(url)
    await p.waitFor(`!window.before && document.readyState === "complete"`, "page load")
  }

  const runGodExpand = async (engine: "chromium" | "webkit", p: PageHandle, w: number, h: number, mobile: boolean) => {
    const label = `god-expand-${engine}-${w}`
    // WebKit navigation restores fixed layout. Switching to desktop before it
    // can leave 100dvh at zero even when innerHeight reports the requested size.
    const desktopWebKit = engine === "webkit" && !mobile
    if (!desktopWebKit) await p.setViewport(w, h, "dark", false, mobile)
    await openPage(p, `${baseUrl}/?mode=god-expand&e=${engine}&w=${w}`)
    if (desktopWebKit) await p.setViewport(w, h, "dark", false, mobile)
    await p.waitFor(`Boolean(document.querySelector('[data-msg="m-god-long-a"] .gchat-fold-btn') && document.querySelector('.say textarea') && document.querySelector('.gask textarea'))`, `${label} ready`)
    const visibleAt = (width: number, height: number) => p.waitFor(
      `innerWidth === ${width} && innerHeight === ${height} &&
        Math.round(visualViewport.width) === ${width} && Math.round(visualViewport.height) === ${height} &&
        document.querySelector(".app")?.clientHeight === ${height} && document.querySelector(".chat")?.clientHeight > 0`,
      `${label} visible chat at ${width}x${height}`)
    await visibleAt(w, h)

    // Measure visible text fragments independently of the app's folding logic.
    // Inline emphasis can split one line into several overlapping rectangles.
    const settle = async () => {
      await p.eval(`window.__painted = false; requestAnimationFrame(() => requestAnimationFrame(() => {
        requestAnimationFrame(() => { window.__painted = true })
      })); void 0`)
      await p.waitFor("window.__painted", label + " layout")
    }
    const inspect = async (id: string, stage: string, expected: number | "short" | "long" | "folded", full?: string) => {
      const selector = id === "live" ? ".gchat-speaking" : `[data-msg="${id}"]`
      if (shotsDir && (p.screenshot || p.picture)) {
        await p.eval(`document.querySelector('${selector}').scrollIntoView({block:"center", behavior:"instant"})`)
        await settle()
        mkdirSync(shotsDir, { recursive: true })
        const file = join(shotsDir, `${label}-${stage}.png`)
        writeFileSync(file, await (p.screenshot ?? p.picture!)())
        console.log("Shot:", file)
      }
      const state = await p.eval<{
        lines: number; width: number; button: string; height: number; expanded: string | null
        preview: boolean; text: string; formatted: boolean; count: number
      }>(`(() => {
        const row = document.querySelector('${selector}');
        const body = row.querySelector('.gchat-msg-text');
        const nodes = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        const centers = [];
        while (nodes.nextNode()) {
          range.selectNodeContents(nodes.currentNode);
          for (const r of range.getClientRects()) {
            if (r.width && r.height && !centers.some(y => y > r.top && y < r.bottom)) centers.push(r.top + r.height / 2);
          }
        }
        const btn = row.querySelector('.gchat-fold-btn');
        return {
          width: innerWidth, lines: centers.length, text: body.innerText, formatted: !!body.querySelector('strong'),
          count: row.querySelectorAll('.gchat-fold-btn').length, button: btn?.innerText || '',
          height: btn?.getBoundingClientRect().height || 0, expanded: btn?.getAttribute('aria-expanded') ?? null,
          preview: !!row.querySelector('.gchat-fold-preview')
        };
      })()`)
      const proof = `[${label}] ${stage} ${JSON.stringify(state)}`
      console.log(proof)
      const folded = expected === "folded"
      const linesOk = folded || (expected === "long" ? state.lines >= 3 :
        expected === "short" ? state.lines >= 1 && state.lines <= 2 : state.lines === expected)
      const buttonOk = (folded || state.lines >= 3)
        ? state.count === 1 && state.expanded === String(!folded) && state.height >= 43.5 &&
          state.button.includes(folded ? "Show full message" : "Fold message")
        : state.count === 0
      if (!linesOk || !buttonOk || state.preview !== folded || (id === "m-god-two" && !state.formatted) ||
          (full && state.text.trim() !== full)) foldFailures.push(`${proof} expected ${expected} with matching fold control and content`)
    }
    await p.waitFor('document.fonts.status === "loaded"', label + " fonts")
    await settle()
    await inspect("m-god-short", "one", 1, "Short update ready.")
    await inspect("m-god-two", "two", 2, "Build passed.\nReady to review.")
    await inspect("m-god-three", "three", 3, "Plan ready.\nTests passed.\nReview next.")
    for (const kind of ["progress", "warning", "request"]) await inspect("m-notice-" + kind, kind, "short")

    // 1. Expanded defaults for God replies + folded default for long human wish + 44px targets + no overflow
    const defaults = await p.eval<{
      overflow: boolean
      aExpanded: string | null
      bExpanded: string | null
      hExpanded: string | null
      aHasTail: boolean
      bHasTail: boolean
      hHasPreview: boolean
      smallBtns: string[]
    }>(`(() => {
      const btn = id => document.querySelector('[data-msg="' + id + '"] .gchat-fold-btn');
      const txt = id => document.querySelector('[data-msg="' + id + '"]')?.textContent || "";
      const smallBtns = [];
      for (const id of ["m-god-long-a", "m-god-long-b", "m-god-three", "m-long"]) {
        const b = btn(id);
        const r = b ? b.getBoundingClientRect() : null;
        if (!r || r.height < 43.5) smallBtns.push(id + ":" + (r ? Math.round(r.height) : "missing"));
      }
      const scroller = document.querySelector(".chat");
      return {
        overflow: document.documentElement.scrollWidth > innerWidth + 1 || (scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : false),
        aExpanded: btn("m-god-long-a")?.getAttribute("aria-expanded") ?? null,
        bExpanded: btn("m-god-long-b")?.getAttribute("aria-expanded") ?? null,
        hExpanded: btn("m-long")?.getAttribute("aria-expanded") ?? null,
        aHasTail: txt("m-god-long-a").includes("GOD_LONG_A_TAIL") && !document.querySelector('[data-msg="m-god-long-a"] .gchat-fold-preview'),
        bHasTail: txt("m-god-long-b").includes("GOD_LONG_B_TAIL") && !document.querySelector('[data-msg="m-god-long-b"] .gchat-fold-preview'),
        hHasPreview: Boolean(document.querySelector('[data-msg="m-long"] .gchat-fold-preview')) && txt("m-long").includes("Show full message"),
        smallBtns,
      };
    })()`)
    need(!defaults.overflow, `[${label}] horizontal overflow`)
    need(defaults.aExpanded === "true" && defaults.aHasTail, `[${label}] long unwatched God reply A must open expanded`)
    need(defaults.bExpanded === "true" && defaults.bHasTail, `[${label}] long unwatched God reply B must open expanded`)
    need(defaults.hExpanded === "false" && defaults.hHasPreview, `[${label}] long human wish must stay folded by default`)
    need(defaults.smallBtns.length === 0, `[${label}] fold toggle targets < 44px: ${defaults.smallBtns.join(", ")}`)

    // 1b. Four proactive notice types: expanded defaults, labels, valid/stale links, single reply control, 44px touch targets, 16px inputs, bottom clearance.
    const noticesCheck = await p.eval<{
      kinds: Record<"message" | "progress" | "warning" | "request", { kind: string | null; label: string; expanded: string | null; hasPreview: boolean; hasTail?: boolean; linkHref: string | null; replyCount: number }>
      smallTargets: string[]
      smallInputs: string[]
      bottomOk: boolean
      overflow: boolean
    }>(`(() => {
      const row = id => document.querySelector('[data-msg="' + id + '"]');
      const info = id => {
        const el = row(id);
        const msg = el?.querySelector('.gchat-msg');
        const btn = el?.querySelector('.gchat-fold-btn');
        const link = el?.querySelector('a.gchat-notice-quest');
        return {
          kind: msg?.getAttribute('data-notice') ?? null,
          label: el?.querySelector('.gchat-notice-label')?.textContent || '',
          expanded: btn?.getAttribute('aria-expanded') ?? null,
          hasPreview: Boolean(el?.querySelector('.gchat-fold-preview')),
          hasTail: (el?.textContent || '').includes('NOTICE_MSG_TAIL'),
          linkHref: link?.getAttribute('href') ?? null,
          replyCount: el?.querySelectorAll('.gchat-ask-reply').length ?? 0,
        };
      };
      const smallTargets = [];
      for (const sel of [
        '[data-msg^="m-notice-"] .gchat-fold-btn',
        '[data-msg="m-notice-request"] .gchat-ask-reply',
        '[data-msg="m-notice-progress"] a.gchat-notice-quest',
      ]) {
        const el = document.querySelector(sel);
        const r = el ? el.getBoundingClientRect() : null;
        if (!r || r.height < 43.5) smallTargets.push(sel + ':' + (r ? Math.round(r.height) : 'missing'));
      }
      const smallInputs = [];
      for (const ta of document.querySelectorAll('.say textarea, .gask textarea')) {
        const fs = parseFloat(getComputedStyle(ta).fontSize);
        if (fs < 15.9) smallInputs.push(fs + 'px');
      }
      const scroller = document.querySelector('.chat');
      const composer = document.querySelector('.say');
      const tabs = document.querySelector('.tabbar');
      const sR = scroller.getBoundingClientRect();
      const cR = composer.getBoundingClientRect();
      const tR = tabs.getBoundingClientRect();
      const bottomOk = sR.bottom <= cR.top + 1 && (!${mobile} || cR.bottom <= (tR.height ? tR.top : innerHeight) + 1);
      return {
        kinds: {
          message: info('m-notice-message'),
          progress: info('m-notice-progress'),
          warning: info('m-notice-warning'),
          request: info('m-notice-request'),
        },
        smallTargets,
        smallInputs,
        bottomOk,
        overflow: document.documentElement.scrollWidth > innerWidth + 1 || scroller.scrollWidth > scroller.clientWidth + 1,
      };
    })()`)
    need(!noticesCheck.overflow, `[${label}] notice horizontal overflow`)
    need(noticesCheck.kinds.message.kind === "message" && noticesCheck.kinds.message.label.includes("Message") && noticesCheck.kinds.message.expanded === "true" && !noticesCheck.kinds.message.hasPreview && noticesCheck.kinds.message.hasTail, `[${label}] long message notice must open expanded: ${JSON.stringify(noticesCheck.kinds.message)}`)
    need(noticesCheck.kinds.progress.kind === "progress" && noticesCheck.kinds.progress.label.includes("Progress") && noticesCheck.kinds.progress.linkHref === `#w/${project.id}/quest/q-expand-ask`, `[${label}] short ack progress notice must stay visible with valid quest link: ${JSON.stringify(noticesCheck.kinds.progress)}`)
    need(noticesCheck.kinds.warning.kind === "warning" && noticesCheck.kinds.warning.label.includes("Warning") && noticesCheck.kinds.warning.linkHref === null, `[${label}] warning notice with stale quest must omit link: ${JSON.stringify(noticesCheck.kinds.warning)}`)
    need(noticesCheck.kinds.request.kind === "request" && noticesCheck.kinds.request.label.includes("Request") && noticesCheck.kinds.request.replyCount === 1, `[${label}] request notice must render one existing reply button: ${JSON.stringify(noticesCheck.kinds.request)}`)
    need(noticesCheck.smallInputs.length === 0, `[${label}] inputs < 16px: ${noticesCheck.smallInputs.join(", ")}`)
    need(noticesCheck.bottomOk, `[${label}] composer/scroller bottom clearance violated`)
    if (mobile) {
      need(noticesCheck.smallTargets.length === 0, `[${label}] notice phone touch targets < 44px: ${noticesCheck.smallTargets.join(", ")}`)
    }

    // 2. Independent toggle (folding A must not fold B, short reply, or notices)
    // React commits the click after this browser evaluation returns. Observe
    // each transition separately, including the intermediate closed state.
    const toggle = async (id: string, expanded: boolean, focus = false) => {
      const selector = JSON.stringify(`[data-msg="${id}"] .gchat-fold-btn`)
      await p.eval(`(() => {
        const btn = document.querySelector(${selector});
        if (${focus}) btn.focus();
        btn.click();
      })()`)
      await p.waitFor(`document.querySelector(${selector})?.getAttribute("aria-expanded") === "${expanded}"`, `${label} ${id} expanded=${expanded}`)
    }
    await toggle("m-god-long-a", false)
    const afterFoldA = await p.eval<{ a: string | null; aPreview: boolean; b: string | null; h: string | null }>(`(() => {
      const btn = id => document.querySelector('[data-msg="' + id + '"] .gchat-fold-btn');
      return {
        a: btn("m-god-long-a")?.getAttribute("aria-expanded") ?? null,
        aPreview: Boolean(document.querySelector('[data-msg="m-god-long-a"] .gchat-fold-preview')),
        b: btn("m-god-long-b")?.getAttribute("aria-expanded") ?? null,
        h: btn("m-long")?.getAttribute("aria-expanded") ?? null,
      };
    })()`)
    need(afterFoldA.a === "false" && afterFoldA.aPreview, `[${label}] folding A must collapse A to preview`)
    need(afterFoldA.b === "true", `[${label}] folding A must not change B`)
    need(afterFoldA.h === "false", `[${label}] folding A must not change human wish`)

    // 3. Focus stays on the toggle button across fold & reopen
    const focused = (id: string) => p.eval<boolean>(`document.activeElement === document.querySelector('[data-msg="${id}"] .gchat-fold-btn')`)
    await toggle("m-god-long-b", false, true)
    need(await focused("m-god-long-b"), `[${label}] focus must stay on toggle after folding`)
    await toggle("m-god-long-b", true)
    need(await focused("m-god-long-b"), `[${label}] focus must stay on toggle after reopening`)

    // 3b. Notice fold toggle keeps focus and supports keyboard/native button activation
    await toggle("m-notice-message", false, true)
    need(await focused("m-notice-message") && await p.eval(`document.activeElement.matches('button[type="button"]')`),
      `[${label}] notice fold toggle must stay focused and keyboard-operable`)

    await inspect("m-god-short", "after-fold", 1, "Short update ready.")
    await p.eval(`(() => {
      const composer = window.__composerNode = document.querySelector(".say textarea");
      composer.value = "Draft keep caret here";
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      composer.focus();
      composer.setSelectionRange(6, 10);
      window.__historyIds = [...document.querySelectorAll('[data-msg]')].map(el => el.dataset.msg);
    })()`)
    const checkDraft = async (stage: string) => {
      const state = await p.eval<{ intact: boolean; history: boolean; choices: string[] }>(`(() => {
        const c = document.querySelector(".say textarea");
        const ids = [...document.querySelectorAll('[data-msg]')].map(el => el.dataset.msg);
        return {
          intact: c === window.__composerNode && c === document.activeElement && c.value === "Draft keep caret here" &&
            c.selectionStart === 6 && c.selectionEnd === 10,
          history: window.__historyIds.every((id, i) => ids[i] === id),
          choices: ["m-god-long-a", "m-god-long-b", "m-notice-message", "m-long"].map(id =>
            document.querySelector('[data-msg="' + id + '"] .gchat-fold-btn')?.getAttribute("aria-expanded"))
        };
      })()`)
      console.log(`[${label}] ${stage} focused draft selection 6..10, history, expanded A/B/notice/human`, state)
      need(state.intact && state.history && state.choices.join() === "false,true,false,false", `[${label}] ${stage} lost draft, history or choices`)
    }
    const narrow = mobile ? w : 390
    const resize = async (width: number) => {
      const height = width === w ? h : width === 1440 ? 900 : 844
      // WPE freezes the visual viewport in fixed layout, and re-enabling it
      // after a desktop resize zeros 100dvh. Keep this document fluid through
      // the round trip. Each new phone page still starts with touch emulation.
      await p.setViewport(width, height, "dark", false, engine !== "webkit" && width < 820)
      await visibleAt(width, height)
      await settle()
    }
    const wrap = "m-god-wrap"
    const wrapText = await p.eval<string>(`document.querySelector('[data-msg="m-god-wrap"] .gchat-msg-text').innerText`)
    await inspect(wrap, "initial", mobile ? "long" : "short", wrapText)
    if (!mobile) {
      await resize(narrow)
      await inspect(wrap, "narrow", "long", wrapText)
    }
    await toggle(wrap, false)
    await inspect(wrap, "folded", "folded")
    await resize(1440)
    await inspect(wrap, "wide", "short", wrapText)
    await checkDraft("wide")
    await resize(narrow)
    await inspect(wrap, "restored", "folded")
    await checkDraft("restored")
    if (!mobile) await resize(w)

    // Grow one live row in place, then replace it with exactly one complete reply.
    await p.eval(`window.__streamStart("stream-1", ${JSON.stringify(streamStart)})`)
    await p.waitFor(`Boolean(document.querySelector('.gchat-speaking .gchat-msg-text'))`, label + " stream start")
    await settle()
    await inspect("live", "stream-start", 1, streamStart)
    await checkDraft("stream start")
    await p.eval(`window.__streamStart("stream-1", ${JSON.stringify(streamText.slice(streamStart.length))}, ${streamStart.length})`)
    await p.waitFor(`document.querySelector('.gchat-speaking .gchat-msg-text')?.textContent.includes("STREAM_TAIL")`, label + " stream growth")
    await settle()
    await inspect("live", "stream-grown", 3, streamText)
    await checkDraft("stream grown")
    await p.eval(`window.__streamFinish("m-stream-1", ${JSON.stringify(streamText)})`)
    await p.waitFor(`Boolean(document.querySelector('[data-msg="m-stream-1"]') && !document.querySelector('.gchat-speaking .gchat-msg'))`, `${label} stream completed`)
    await settle()
    await inspect("m-stream-1", "stream-complete", 3, streamText)
    await checkDraft("stream completed")
    const streamCheck = await p.eval<{ expanded: string | null; rows: number; tailCount: number }>(`(() => {
      const rows = [...document.querySelectorAll('.gchat-msg')].filter(el => el.textContent?.includes("STREAM_TAIL"));
      return {
        expanded: document.querySelector('[data-msg="m-stream-1"] .gchat-fold-btn')?.getAttribute("aria-expanded") ?? null,
        rows: document.querySelectorAll('[data-msg="m-stream-1"]').length,
        tailCount: rows.length,
      };
    })()`)
    console.log(`[${label}] completed stream`, streamCheck)
    need(streamCheck.rows === 1 && streamCheck.expanded === "true" && streamCheck.tailCount === 1, `[${label}] completed stream must be one expanded row (${JSON.stringify(streamCheck)})`)

    // 5. Reconnect replay preserves choices, unique rows, composer draft & caret, and focused answer input & caret
    await p.eval(`(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      const answer = document.querySelector(".gask textarea");
      window.__answerNode = answer;
      setter.call(answer, "Keep detailed format");
      answer.dispatchEvent(new Event("input", { bubbles: true }));
      answer.focus();
      answer.setSelectionRange(5, 13);
    })()`)
    await p.eval(`window.__reconnectReplay("m-god-after-reconnect", ${JSON.stringify(reconnectText)})`)
    await p.waitFor(`Boolean(document.querySelector('[data-msg="m-god-after-reconnect"]'))`, `${label} reconnect replay message`)
    await Bun.sleep(80)
    const replay = await p.eval<{
      history: boolean
      uniqueRows: boolean
      aExpanded: string | null
      bExpanded: string | null
      noticeFolded: string | null
      newExpanded: string | null
      newHasTail: boolean
      composerSame: boolean
      composerVal: string
      composerSel: [number, number]
      answerSame: boolean
      answerFocused: boolean
      answerVal: string
      answerSel: [number, number]
    }>(`(() => {
      const ids = [...document.querySelectorAll('[data-msg]')].map(el => el.getAttribute("data-msg"));
      const uniqueRows = ids.length === new Set(ids).size;
      const btn = id => document.querySelector('[data-msg="' + id + '"] .gchat-fold-btn');
      const composer = document.querySelector(".say textarea");
      const answer = document.querySelector(".gask textarea");
      return {
        history: window.__historyIds.every((id, i) => ids[i] === id),
        uniqueRows,
        aExpanded: btn("m-god-long-a")?.getAttribute("aria-expanded") ?? null,
        bExpanded: btn("m-god-long-b")?.getAttribute("aria-expanded") ?? null,
        noticeFolded: btn("m-notice-message")?.getAttribute("aria-expanded") ?? null,
        newExpanded: btn("m-god-after-reconnect")?.getAttribute("aria-expanded") ?? null,
        newHasTail: (document.querySelector('[data-msg="m-god-after-reconnect"]')?.textContent || "").includes("RECONNECT_TAIL"),
        composerSame: composer === window.__composerNode,
        composerVal: composer?.value ?? "",
        composerSel: [composer?.selectionStart ?? -1, composer?.selectionEnd ?? -1],
        answerSame: answer === window.__answerNode,
        answerFocused: document.activeElement === answer,
        answerVal: answer?.value ?? "",
        answerSel: [answer?.selectionStart ?? -1, answer?.selectionEnd ?? -1],
      };
    })()`)
    console.log(`[${label}] replay`, replay)
    await inspect(wrap, "replay", mobile ? "folded" : "short", mobile ? undefined : wrapText)
    need(replay.history, `[${label}] previous messages missing or reordered after replay`)
    need(replay.uniqueRows, `[${label}] duplicate [data-msg] rows after reconnect replay`)
    need(replay.aExpanded === "false", `[${label}] manually folded A must stay folded after reconnect`)
    need(replay.bExpanded === "true", `[${label}] expanded B must stay expanded after reconnect`)
    need(replay.noticeFolded === "false", `[${label}] manually folded notice must stay folded after reconnect`)
    need(replay.newExpanded === "true" && replay.newHasTail, `[${label}] new God reply after reconnect must open expanded`)
    need(replay.composerSame && replay.composerVal === "Draft keep caret here" && replay.composerSel[0] === 6 && replay.composerSel[1] === 10, `[${label}] composer draft/caret/node lost: ${JSON.stringify(replay)}`)
    need(replay.answerSame && replay.answerFocused && replay.answerVal === "Keep detailed format" && replay.answerSel[0] === 5 && replay.answerSel[1] === 13, `[${label}] answer input focus/draft/caret lost: ${JSON.stringify(replay)}`)

    // A blur alone keeps the answer protected. Tap the composer before testing normal scrolling.
    await p.eval(`window.__composerNode.click()`)
    await p.waitFor(`!window.__answerNode.closest("[data-answering]")`, `${label} left answer editor`)
    // 6. Visible reading anchor stays steady when scrolled away; bottom following sticks when at bottom
    const anchorBefore = await p.eval<{ away: boolean; top: number }>(`(() => {
      const scroller = document.querySelector(".chat");
      const target = document.querySelector('[data-msg="m-god-long-b"]');
      const sRect = scroller.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      scroller.dispatchEvent(${mobile} ? new Event("touchmove", { bubbles: true }) :
        new WheelEvent("wheel", { bubbles: true, deltaY: -scroller.scrollHeight }));
      scroller.scrollTop = Math.max(0, scroller.scrollTop + (tRect.top - sRect.top) - 40);
      scroller.dispatchEvent(new Event("scroll"));
      const before = {
        away: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 80,
        top: target.getBoundingClientRect().top - sRect.top,
      };
      // WebKit can temporarily reset to zero when a bar resizes between
      // the scroll event and the frame that reads the visible row.
      const prior = scroller.style.maxHeight;
      scroller.style.maxHeight = (scroller.clientHeight - 48) + "px";
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
      scroller.style.maxHeight = prior;
      return before;
    })()`)
    await Bun.sleep(100)
    await p.eval(`window.__appendNotice("m-god-new-away", "progress", ${JSON.stringify(awayText)}, "q-expand-ask")`)
    await p.waitFor(`Boolean(document.querySelector('[data-msg="m-god-new-away"]'))`, `${label} away reply`)
    await Bun.sleep(120)
    const anchorAfter = await p.eval<{ top: number; expanded: string | null }>(`(() => {
      const scroller = document.querySelector(".chat");
      const target = document.querySelector('[data-msg="m-god-long-b"]');
      return {
        top: target.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
        expanded: document.querySelector('[data-msg="m-god-new-away"] .gchat-fold-btn')?.getAttribute("aria-expanded") ?? null,
      };
    })()`)
    need(anchorAfter.expanded === "true", `[${label}] away reply must open expanded`)
    need(anchorBefore.away, `[${label}] reading check must start away from the bottom`)
    need(Math.abs(anchorAfter.top - anchorBefore.top) <= 4, `[${label}] reading anchor shifted: before=${anchorBefore.top} after=${anchorAfter.top}`)

    const home = await p.eval<number>(`(() => {
      const scroller = document.querySelector(".chat");
      const prior = scroller.style.maxHeight;
      scroller.style.maxHeight = (scroller.clientHeight - 48) + "px";
      scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
      scroller.style.maxHeight = prior;
      return scroller.scrollTop;
    })()`)
    need(home === 0, `[${label}] Home must still reach the start during a resize`)
    console.log(`[${label}] reader before=${anchorBefore.top} after=${anchorAfter.top} Home=${home}`)

    await p.eval(`(() => {
      const scroller = document.querySelector(".chat");
      // A resize can arrive before the scroll event. Mark the reader's gesture
      // so Scroll can distinguish it from WebKit clamping a changed viewport.
      scroller.dispatchEvent(${mobile} ? new Event("touchmove", { bubbles: true }) :
        new WheelEvent("wheel", { bubbles: true, deltaY: scroller.scrollHeight }));
      scroller.scrollTop = scroller.scrollHeight;
      scroller.dispatchEvent(new Event("scroll"));
    })()`)
    await p.waitFor(`(() => {
      const scroller = document.querySelector(".chat")
      return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 2 && !document.querySelector(".fresh")
    })()`, `${label} following before bottom reply`)
    await p.eval(`window.__appendGodReply("m-god-new-bottom", ${JSON.stringify(bottomText)})`)
    await p.waitFor(`Boolean(document.querySelector('[data-msg="m-god-new-bottom"]'))`, `${label} bottom reply`)
    await Bun.sleep(120)
    const bottomCheck = await p.eval<{ gap: number; expanded: string | null; overflow: boolean }>(`(() => {
      const scroller = document.querySelector(".chat");
      return {
        gap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        expanded: document.querySelector('[data-msg="m-god-new-bottom"] .gchat-fold-btn')?.getAttribute("aria-expanded") ?? null,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
      };
    })()`)
    need(bottomCheck.expanded === "true", `[${label}] bottom reply must open expanded`)
    need(bottomCheck.gap < 80, `[${label}] chat must stay at bottom when following (gap=${bottomCheck.gap})`)
    need(!bottomCheck.overflow, `[${label}] horizontal overflow after live updates`)
  }

  const runEngine = async (engine: "chromium" | "webkit", launch: () => Promise<{ newPage(o?: object): Promise<PageHandle>; close(): Promise<void> }>) => {
    const b = await launch()
    try {
      const before = foldFailures.length
      const p = await b.newPage({ ignoreHttpErrors: true })
      for (const [w, h, mobile] of [[360, 740, true], [390, 844, true], [1440, 900, false]] as const) {
        await runGodExpand(engine, p, w, h, mobile)
      }
      const errs = await p.takeErrors()
      need(errs.length === 0, `[${engine}] page errors: ${errs.join(" | ")}`)
      if (foldFailures.length === before) console.log(`ok   god-expand ${engine} (360, 390, 1440)`)
    } finally {
      await b.close()
    }
  }

  await runEngine("chromium", () => ChromiumBrowser.launch(chromeBin, tmp))
  const webkit = findWebKit()
  if (webkit.bin) {
    await runEngine("webkit", () => WebKitBrowser.launch(webkit.bin!))
  } else {
    console.log(`WebKit absent; skipping WebKit checks in game-chat.ts (${webkit.why}).`)
  }
  need(!foldFailures.length, foldFailures.join("\n"))
} finally {
  await cleanup()
}
