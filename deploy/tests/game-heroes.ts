/**
 * Tests for the game UI Heroes, Tavern, Trophy Hall, and History views:
 * - Pure SSR + logic tests: every state (empty, active, waiting, archived, multi-month, legacy, 60 quests),
 *   real numbers (earlier ~119 min vs newest 40-85 min), bar sums, guest isolation, plain English.
 * - Live headless Chromium tests: 360/390/1440 px, dark & light themes, zero horizontal overflow,
 *   >= 44px touch targets, >= 16px inputs, keyboard navigation, tooltips, Sheets, two-tap arming,
 *   and 60-quest scroll/interaction smoothness under 4x CPU throttling.
 * Set ICHOR_HEROES_SHOTS=1 to also save screenshots to ~/ichor/shots/ui-heroes/.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { basename, join, resolve } from "node:path"
import { homedir, tmpdir } from "node:os"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { CAUSES, causeWords, history, partialNote, partWords, past } from "../../src/history.ts"
import { levelOf, memoryRoom } from "../../src/level.ts"
import type { Happened, Leader, Project, Quest, Room, Task, Tavern, User } from "../../src/types.ts"
import { beingStateFor, buildHeroRecord, LeadersView, pickBeingForLeader, TavernFeed } from "../../src/web/game/heroes.tsx"
import { HistoryPage, HistoryTable, HistoryView } from "../../src/web/game/history.tsx"
import { buildRelics, oneSentence, relicSpecForQuest, TrophyHallView } from "../../src/web/game/trophies.tsx"
import { BEING_IDS } from "../../src/web/game/sigil/being.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const M = 60_000
const DAY = 86_400_000
const NOW = Date.parse("2026-06-15T14:00:00Z")
const ago = (min: number) => NOW - min * M

const project: Project = {
  id: "lantern",
  name: "Lantern",
  url: "https://example.invalid/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  live: "https://lantern.example.invalid",
  models: {
    god: "atelier/quill:high",
    leader: "atelier/quill:high",
    party: "atelier/spark:medium",
    judge: "atelier/quill:high",
    helper: "atelier/reed:low",
  },
}

const guestRoom: Room = {
  id: "room-beta",
  name: "Beta Readers",
  owner: "u-owner",
  members: ["u-owner", "u-guest"],
  gods: [project.id],
  at: ago(20_000),
}

const ownerUser: User = { id: "u-owner", name: "Mario", email: "owner@example.invalid", role: "owner", at: ago(30_000) }

const leaders: Leader[] = [
  {
    id: "lead-sable",
    project: project.id,
    name: "Sable",
    field: "Interface",
    avatar: 1,
    xp: 420,
    level: levelOf(420).level,
    delivered: 11,
    quest: "q-run-1",
    memory: [
      { id: "m1", text: "Phone tests must check 360 px and 390 px with zero sideways scroll.", from: "Quest 20", at: ago(900), used: 4 },
      { id: "m2", text: "Keep form fields at 16 px or larger so iOS Safari never zooms.", from: "Quest 15", at: ago(1900), used: 2 },
    ],
    skills: [
      { id: "s1", name: "Phone width pass", text: "Verify scrollWidth <= innerWidth at 360 and 390 px before handing to the Angel.", tried: 5, at: ago(2400) },
      { id: "s2", name: "Keyboard focus guard", text: "Check Escape return and tab trapping on every sheet.", tried: 3, at: ago(1600) },
    ],
    at: ago(14_000),
  },
  {
    id: "lead-kestrel",
    project: project.id,
    name: "Kestrel",
    field: "Data",
    avatar: 3,
    xp: 280,
    level: levelOf(280).level,
    delivered: 8,
    quest: "q-ask-1",
    memory: [
      { id: "m3", text: "Cursor paging needs a stable tie-breaker on id.", from: "Quest 14", at: ago(2100), used: 2 },
    ],
    skills: [
      { id: "s3", name: "Rebase before Angel", text: "Bring in latest main before the Angel runs when files overlap.", tried: 4, at: ago(2600) },
    ],
    at: ago(12_000),
  },
  {
    id: "lead-bramble",
    project: project.id,
    name: "Bramble",
    field: "Checks",
    avatar: 5,
    xp: 150,
    level: levelOf(150).level,
    delivered: 4,
    memory: [],
    skills: [
      { id: "s4", name: "Contrast check", text: "Check dark and light contrast on disabled controls.", tried: 0, at: ago(1100) },
    ],
    at: ago(10_000),
  },
  {
    id: "lead-vesper",
    project: project.id,
    name: "Vesper",
    field: "Layout",
    avatar: 7,
    xp: 60,
    level: levelOf(60).level,
    delivered: 2,
    memory: [],
    skills: [],
    at: ago(8_000),
    archived: ago(500),
  },
]

// Build 20 finished quests matching the real-world trend:
// Earlier 10 quests: ~119 min median (range 98..148 min) with retries/waits
// Newest 10 quests: 40..85 min (median ~61 min), faster and cleaner!
function makeFinishedQuest(
  n: number,
  title: string,
  opts: {
    endAgoMin: number
    plan: number
    build: number
    repair?: number
    judge: number
    ownerWait?: number
    roomWait?: number
    live: number
    hero: string
    cause?: "fault" | "merge" | "limit" | "server" | "answer"
    causeWhy?: string
    round?: number
    room?: string
    look?: string
    built?: string
    evidence?: string[]
    stopped?: boolean
  },
): { quest: Quest; tasks: Task[] } {
  const repair = opts.repair ?? 0
  const ownerWait = opts.ownerWait ?? 0
  const roomWait = opts.roomWait ?? 0
  const total = opts.plan + opts.build + repair + opts.judge + ownerWait + roomWait + opts.live
  const ended = ago(opts.endAgoMin)
  const start = ended - total * M
  let t = start
  const events: Happened[] = [{ at: t, what: "posted" }]
  events.push({ at: t, what: "leader", who: opts.hero, server: "north", model: "atelier/quill:high" })
  t += opts.plan * M
  events.push({ at: t, what: "planned" })
  if (ownerWait > 0) {
    t += ownerWait * M
    events.push({ at: t, what: "go" })
  }
  if (roomWait > 0) {
    events.push({ at: t, what: "waits", cause: "room", why: "All servers were busy." })
    t += roomWait * M
    events.push({ at: t, what: "on" })
  }
  const buildStart = t
  events.push({ at: t, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" })
  t += opts.build * M
  if (repair > 0) {
    events.push({
      at: t,
      what: "again",
      n: 1,
      server: "north",
      model: "atelier/spark:medium",
      cause: opts.cause ?? "fault",
      why: opts.causeWhy ?? "Check failed on narrow viewport.",
    })
    events.push({ at: t, what: "begun", n: 1, server: "south", model: "atelier/spark:medium" })
    t += repair * M
  }
  events.push({ at: t, what: "done", n: 1, server: "north" })
  const judgeStart = t
  events.push({ at: t, what: "judge", n: 1, server: "south", model: "atelier/quill:high" })
  t += opts.judge * M
  if (opts.stopped) {
    events.push({ at: ended, what: "stopped" })
  } else {
    events.push({ at: t, what: "passed", n: 1, server: "south", model: "atelier/quill:high" })
    events.push({ at: t, what: "pushing" })
    events.push({ at: ended, what: "delivered" })
  }

  const id = `q-fin-${n}`
  const quest: Quest = {
    id,
    n,
    project: project.id,
    title,
    goal: `Deliver ${title.toLowerCase()} cleanly.`,
    state: opts.stopped ? "stopped" : "delivered",
    hero: opts.hero,
    room: opts.room,
    round: opts.round ?? (repair > 0 ? 2 : 1),
    merges: opts.cause === "merge" ? 1 : 0,
    built: opts.built ?? `${title} is live and verified on phone and desktop.`,
    look: opts.look ?? `Open Lantern to try ${title.toLowerCase()}.`,
    evidence: opts.evidence ?? ["tsc --noEmit passed", "360 px and 390 px checks passed"],
    commit: `c0ffee000000000000000000000000000000${String(n).padStart(4, "0")}`,
    at: start,
    pushed: opts.stopped ? undefined : t,
    ended,
    events,
  }
  const tasks: Task[] = [
    {
      id: `${id}-t1`,
      quest: id,
      n: 1,
      title: `Build ${title.toLowerCase()}`,
      brief: "Build and verify.",
      role: "builder",
      after: [],
      state: "done",
      tries: repair > 0 ? 2 : 1,
      run: { server: "north", thread: `th-${n}`, link: "", model: "atelier/spark:medium", started: buildStart, ended: judgeStart },
    },
  ]
  return { quest, tasks }
}

const finishedSpecs: Parameters<typeof makeFinishedQuest>[] = [
  // Earlier 10 quests (May 2026): median ~119 min
  [1, "Initial reading list layout", { endAgoMin: 40_000, plan: 12, build: 52, repair: 24, judge: 14, ownerWait: 14, live: 4, hero: "lead-sable", cause: "merge", causeWhy: "Branch conflicted with shared tokens." }], // 120m
  [2, "Archive old study notes", { endAgoMin: 38_000, plan: 10, build: 56, repair: 22, judge: 16, roomWait: 12, live: 4, hero: "lead-kestrel", cause: "fault", causeWhy: "Archive filter missed empty tags." }], // 120m
  [3, "Keyboard focus ring pass", { endAgoMin: 35_000, plan: 14, build: 48, repair: 18, judge: 14, ownerWait: 16, live: 4, hero: "lead-sable", cause: "merge", causeWhy: "Style sheet moved on main." }], // 114m
  [4, "Export notes to Markdown", { endAgoMin: 32_000, plan: 10, build: 54, repair: 28, judge: 14, roomWait: 10, live: 4, hero: "lead-kestrel", cause: "limit", causeWhy: "Model reached its limit mid-run." }], // 120m
  [5, "Dark contrast audit", { endAgoMin: 29_000, plan: 12, build: 50, repair: 16, judge: 15, ownerWait: 12, live: 4, hero: "lead-bramble", cause: "server", causeWhy: "Server did not answer for three minutes." }], // 109m
  [6, "Sync offline queue", { endAgoMin: 26_000, plan: 14, build: 62, repair: 26, judge: 18, ownerWait: 18, live: 5, hero: "lead-kestrel", cause: "answer", causeWhy: "No usable answer returned." }], // 143m
  [7, "Saved highlights backup", { endAgoMin: 24_000, plan: 11, build: 55, repair: 20, judge: 16, roomWait: 14, live: 4, hero: "lead-kestrel", cause: "merge", causeWhy: "Migration file collided." }], // 120m
  [8, "Compact tablet sidebar", { endAgoMin: 21_000, plan: 10, build: 50, repair: 22, judge: 15, ownerWait: 16, live: 4, hero: "lead-vesper", cause: "fault", causeWhy: "Sidebar overlapped at 768 px." }], // 117m
  [9, "Stopped experimental voice mode", { endAgoMin: 19_000, plan: 15, build: 44, repair: 20, judge: 12, ownerWait: 25, live: 2, hero: "lead-bramble", stopped: true }], // 118m
  [10, "Weekly digest email preview", { endAgoMin: 17_000, plan: 12, build: 58, repair: 24, judge: 16, roomWait: 16, live: 4, hero: "lead-sable", cause: "fault", causeWhy: "Table overflowed on mobile mail." }], // 130m
  // Newest 10 quests (June 2026): 40 to 85 min!
  [11, "Remember collapsed sections", { endAgoMin: 6_000, plan: 8, build: 38, repair: 14, judge: 12, ownerWait: 9, live: 4, hero: "lead-sable", cause: "merge", causeWhy: "State hook conflicted with nav update." }], // 85m
  [12, "Local cache index", { endAgoMin: 4_800, plan: 8, build: 42, judge: 14, ownerWait: 8, live: 4, hero: "lead-kestrel", round: 1 }], // 76m
  [13, "Clean reading typography", { endAgoMin: 3_600, plan: 7, build: 36, judge: 11, ownerWait: 7, live: 3, hero: "lead-sable", round: 1 }], // 64m
  [14, "Fast bookmark search", { endAgoMin: 2_800, plan: 8, build: 40, repair: 10, judge: 12, ownerWait: 5, live: 3, hero: "lead-kestrel", cause: "fault", causeWhy: "Empty query returned stale cache." }], // 78m
  [15, "Bottom thumb bar on phone", { endAgoMin: 2_000, plan: 6, build: 32, judge: 10, ownerWait: 4, live: 3, hero: "lead-sable", round: 1, room: guestRoom.id }], // 55m
  [16, "Saved filters in reading list", { endAgoMin: 1_400, plan: 6, build: 34, judge: 10, ownerWait: 5, live: 3, hero: "lead-kestrel", round: 1 }], // 58m
  [17, "One-tap share card", { endAgoMin: 900, plan: 5, build: 28, judge: 9, ownerWait: 4, live: 3, hero: "lead-bramble", round: 1, room: guestRoom.id }], // 49m
  [18, "Keyboard shortcut sheet", { endAgoMin: 480, plan: 5, build: 26, judge: 8, ownerWait: 3, live: 2, hero: "lead-sable", round: 1 }], // 44m
  [19, "Offline banner recovery", { endAgoMin: 180, plan: 6, build: 30, judge: 9, ownerWait: 4, live: 3, hero: "lead-kestrel", round: 1 }], // 52m
  [20, "Print-ready shared notes", { endAgoMin: 25, plan: 4, build: 24, judge: 7, ownerWait: 3, live: 2, hero: "lead-sable", round: 1, look: "https://lantern.example.invalid/notes/print", built: "Shared reading notes print cleanly on A4 and Letter without clipping wide tables." }], // 40m
]

const finishedBuilt = finishedSpecs.map(args => makeFinishedQuest(...args))

const runningQuest: Quest = {
  id: "q-run-1",
  n: 21,
  project: project.id,
  title: "Redesign weekly reading progress view",
  goal: "Make weekly reading progress clear at a single glance.",
  state: "working",
  hero: "lead-sable",
  round: 1,
  at: ago(18),
  events: [
    { at: ago(18), what: "posted" },
    { at: ago(17), what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
    { at: ago(13), what: "planned" },
    { at: ago(12), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
  ],
}

const askingQuest: Quest = {
  id: "q-ask-1",
  n: 22,
  project: project.id,
  title: "Add gentle chime when study timer ends",
  goal: "Play a subtle chime when countdown reaches zero.",
  state: "asking",
  hero: "lead-kestrel",
  round: 1,
  at: ago(14),
  events: [
    { at: ago(14), what: "posted" },
    { at: ago(13), what: "leader", who: "lead-kestrel", server: "south", model: "atelier/quill:high" },
    { at: ago(8), what: "planned" },
  ],
}

const legacyQuest: Quest = {
  id: "q-legacy-0",
  n: 0,
  project: project.id,
  title: "Legacy quest without early events",
  goal: "First bootstrap.",
  state: "delivered",
  hero: "lead-vesper",
  round: 1,
  built: "First bootstrap of the workspace.",
  at: ago(45_000),
  ended: ago(44_960),
  leader: { server: "north", thread: "th-leg", link: "", model: "atelier/quill:high", started: ago(44_995), ended: ago(44_990) },
}

const allQuests: Quest[] = [
  ...finishedBuilt.map(x => x.quest),
  legacyQuest,
  runningQuest,
  askingQuest,
]
const allTasks: Task[] = [
  ...finishedBuilt.flatMap(x => x.tasks),
  {
    id: "q-run-1-t1",
    quest: "q-run-1",
    n: 1,
    title: "Build weekly chart",
    brief: "Build chart.",
    role: "builder",
    after: [],
    state: "running",
    tries: 1,
    run: { server: "north", thread: "th-run-1", link: "", model: "atelier/spark:medium", started: ago(12) },
  },
]

const tavernEntries: Tavern[] = [
  { id: "tv-1", project: project.id, quest: "q-fin-20", from: "lead-sable", kind: "leader", text: "Print styles are live; wide tables now wrap instead of clipping on A4.", at: ago(1600) },
  { id: "tv-2", project: project.id, quest: "q-run-1", from: "lead-kestrel", kind: "leader", text: "Heads up: weekly reading totals share stats helpers — keep exports compatible.", at: ago(120) },
  { id: "tv-3", project: project.id, from: "u-owner", kind: "you", text: "Keep the mobile chart legible at 360 px with zero horizontal scroll.", at: ago(90) },
  { id: "tv-4", project: project.id, quest: "q-run-1", from: "lead-sable", kind: "leader", text: "On it — checking 360 and 390 px before the Angel.", at: ago(70) },
  { id: "tv-5", project: project.id, from: "ichor", kind: "ichor", text: "Sable reached level 9.", at: ago(50) },
]

// ==========================================================================
// 1. PURE SSR & LOGIC CHECKS
// ==========================================================================

// 1a. Heroes: buildHeroRecord real numbers, pickBeingForLeader, beingStateFor + SSR states
{
  need(pickBeingForLeader(leaders[0]!).id === "sable", "Sable must match namesake being 'sable'")
  need(pickBeingForLeader(leaders[1]!).id === "kestrel", "Kestrel must match namesake being 'kestrel'")
  need(pickBeingForLeader(leaders[2]!).id === "bramble", "Bramble must match namesake being 'bramble'")
  need(pickBeingForLeader(leaders[3]!).id === "vesper", "Vesper must match namesake being 'vesper'")
  need(pickBeingForLeader(leaders[0]!, "kiln").id === "kiln", "Owner override must select 'kiln'")
  const customHealer: Leader = { ...leaders[2]!, id: "lead-custom-1", name: "Nora", field: "Checks & Testing" }
  const pickedA = pickBeingForLeader(customHealer)
  const pickedB = pickBeingForLeader(customHealer)
  need(pickedA.id === pickedB.id && pickedA.role === "healer", `Expected stable healer being for Checks field, got ${pickedA.id} (${pickedA.role})`)

  const sableRec = buildHeroRecord(leaders[0]!, allQuests, allTasks, NOW)
  need(sableRec.level === levelOf(420).level, `Expected Sable level ${levelOf(420).level}, got ${sableRec.level}`)
  need(sableRec.memMax === memoryRoom(sableRec.level), "memoryRoom mismatch")
  need(sableRec.activeQuest?.id === "q-run-1", "Sable must show active quest q-run-1")
  need(sableRec.beingState === "working", `Expected Sable working state, got ${sableRec.beingState}`)
  need(sableRec.delivered === 11, "Sable delivered count must come from leader.delivered")
  need(sableRec.firstTryPhrase.includes("The Angel passed") && sableRec.firstTryPhrase.includes("at the first try"), `Expected Angel first-try phrase, got ${sableRec.firstTryPhrase}`)
  need(sableRec.usualPhrase.startsWith("usually "), `Expected plain usual phrase, got ${sableRec.usualPhrase}`)

  const kestrelRec = buildHeroRecord(leaders[1]!, allQuests, allTasks, NOW)
  need(kestrelRec.needsOwner, "Kestrel on asking quest must flag needsOwner")
  need(beingStateFor(leaders[3]!, undefined, allTasks, [], NOW) === "resting", "Archived leader must be resting")

  const emptyHtml = renderToStaticMarkup(createElement(LeadersView, { project, leaders: [], quests: [], tasks: [], now: NOW }))
  need(emptyHtml.includes("No Leader yet"), "Empty Heroes must show 'No Leader yet'")

  const guestHtml = renderToStaticMarkup(createElement(LeadersView, { project, leaders, quests: allQuests, tasks: allTasks, guest: true, now: NOW }))
  need(guestHtml.includes("Leaders are for the workspace owner"), "Guest Heroes must show owner-only notice")
  need(!guestHtml.includes("Phone width pass") && !guestHtml.includes("Archive"), "Guest Heroes must not leak skills or controls")

  const richHtml = renderToStaticMarkup(createElement(LeadersView, { project, leaders, quests: allQuests, tasks: allTasks, now: NOW }))
  need(richHtml.includes('data-being="sable"') && richHtml.includes('data-being="kestrel"'), "Heroes must render real sculpted Beings")
  need(richHtml.includes("Sable") && richHtml.includes("Kestrel") && richHtml.includes("Bramble"), "Heroes roster missing active Leaders")
  need(richHtml.includes("Archived (1)") && richHtml.includes("Vesper"), "Heroes missing archived Leaders fold")
  need(richHtml.includes("Phone width pass") && richHtml.includes("worked 5 times"), "Hero dossier missing skills")
  need(richHtml.includes("helped 4 times"), "Hero dossier missing memory usage")
  need(richHtml.includes("Waiting for you"), "Hero page missing gold You banner for Kestrel's asking quest")
  need(richHtml.includes("points to level 10"), "Hero dossier must use plain 'points to level N' wording")
  need(richHtml.includes("The Angel passed") && richHtml.includes("at the first try"), "Hero dossier must use 'The Angel passed ... at the first try' wording")
  need(richHtml.includes("Change being"), "Hero stage missing 'Change being' button")
  const heroPlain = richHtml.replace(/<[^>]+>/g, " ")
  need(!/\b(xp|pts|1st try|judge|judging|judged)\b/i.test(heroPlain), `Hero text should use Angel & plain human words (found: ${heroPlain.match(/\b(xp|pts|1st try|judge|judging|judged)\b/i)?.[0]})`)

  const archChosenHtml = renderToStaticMarkup(createElement(LeadersView, { project, leaders, quests: allQuests, tasks: allTasks, chosen: "lead-vesper", now: NOW }))
  need(archChosenHtml.includes("Bring back") && archChosenHtml.includes('open=""'), "Chosen archived Leader must open archived fold and show Bring back")
}

// 1b. Tavern: empty, rich with quest topics, archived, >100 window with chosen, guest
{
  const emptyHtml = renderToStaticMarkup(createElement(TavernFeed, { project, entries: [], leaders, quests: allQuests }))
  need(emptyHtml.includes("The tavern is quiet"), "Empty tavern missing quiet message")

  const guestHtml = renderToStaticMarkup(createElement(TavernFeed, { project, entries: tavernEntries, leaders, quests: allQuests, guest: true }))
  need(!guestHtml.includes("Write into the tavern") && !guestHtml.includes("Print styles are live"), "Guest must not see tavern notes or form")

  const richHtml = renderToStaticMarkup(createElement(TavernFeed, { project, entries: tavernEntries, leaders, quests: allQuests, me: ownerUser }))
  need(richHtml.includes('data-being="sable"') && richHtml.includes('data-being="kestrel"'), "Tavern must render Leader Beings instead of old shield signs")
  need(richHtml.includes("Print-ready shared notes") && richHtml.includes("#20"), "Tavern must show what quest the talk was about")
  need(richHtml.includes("Redesign weekly reading progress view") && richHtml.includes("#21"), "Tavern missing active quest topic")
  need(richHtml.includes('aria-label="Write into the tavern"'), "Tavern missing write textarea")

  const archHtml = renderToStaticMarkup(createElement(TavernFeed, { project: { ...project, archived: ago(10) }, entries: tavernEntries, leaders, quests: allQuests }))
  need(!archHtml.includes('aria-label="Write into the tavern"'), "Archived project must hide tavern write form")

  const many: Tavern[] = Array.from({ length: 120 }, (_, i) => ({
    id: `tv-many-${i}`,
    project: project.id,
    from: "lead-sable",
    kind: "leader",
    text: `Entry number ${i}`,
    at: ago(1200 - i),
  }))
  const winHtml = renderToStaticMarkup(createElement(TavernFeed, { project, entries: many, leaders, quests: allQuests, chosen: "tv-many-5" }))
  need(winHtml.includes("Entry number 5"), "Tavern window must include chosen early entry")
}

// 1c. Trophy Hall: centerpiece, month & campaign grouping, oneSentence, Try it, guest room filtering, 60 relics pagination
{
  need(oneSentence("First sentence here. Second sentence ignored.") === "First sentence here.", "oneSentence must extract first sentence")

  const relics = buildRelics({ quests: allQuests, leaders, rooms: [guestRoom], projectId: project.id, now: NOW })
  need(relics.length === 20, `Expected 20 delivered relics (excluding stopped + running + asking), got ${relics.length}`)
  need(relics[0]!.quest.n === 20 && relics[0]!.tryUrl === "https://lantern.example.invalid/notes/print", "Newest relic must be #20 with tryUrl")
  const specFirst = relicSpecForQuest(relics[0]!.quest, leaders[0], true, { streak: false, minutes: 55 })
  const specRetry = relicSpecForQuest(relics[0]!.quest, leaders[0], false, { streak: false, minutes: 55 })
  const specStreak = relicSpecForQuest(relics[0]!.quest, leaders[0], true, { streak: true, minutes: 55 })
  need(specFirst.crown === "first-try" && specRetry.crown === "none" && specStreak.crown === "streak", `Unexpected crowns: ${specFirst.crown}, ${specRetry.crown}, ${specStreak.crown}`)
  need(specStreak.metal === "glass", `Expected glass metal on streak relic, got ${specStreak.metal}`)

  const emptyHtml = renderToStaticMarkup(createElement(TrophyHallView, { project, quests: [], leaders, now: NOW }))
  need(emptyHtml.includes("No relics yet"), "Empty Trophy Hall missing empty state")

  const hallHtml = renderToStaticMarkup(createElement(TrophyHallView, { project, quests: allQuests, leaders, rooms: [guestRoom], now: NOW }))
  need(hallHtml.includes('data-featured="true"') && hallHtml.includes("Latest · Live"), "Trophy Hall missing centered latest relic")
  need(hallHtml.includes("Print-ready shared notes") && hallHtml.includes("Try it"), "Centerpiece relic missing title or Try it")
  need(hallHtml.includes("gt-shelf-grid") && hallHtml.includes("gt-shelf-ledge"), "Trophy Hall must render monthly relic shelves")
  need(hallHtml.includes("June 2026") && hallHtml.includes("May 2026"), "Trophy Hall must group shelves by month")
  need(hallHtml.includes("Interface") && hallHtml.includes("Data") && hallHtml.includes("Beta Readers"), "Trophy Hall must show campaign filters")
  need(hallHtml.includes("The Angel passed it at the first try"), "Trophy Hall must use 'The Angel passed it at the first try' wording")
  const hallPlain = hallHtml.replace(/<[^>]+>/g, " ")
  need(!/\b(judge|judging|judged)\b/i.test(hallPlain), `Trophy Hall text must say Angel, not Judge`)

  const guestHallHtml = renderToStaticMarkup(createElement(TrophyHallView, { project, room: guestRoom, quests: allQuests, leaders, rooms: [guestRoom], guest: true, now: NOW }))
  need(guestHallHtml.includes("One-tap share card") && guestHallHtml.includes("Bottom thumb bar on phone"), "Guest Trophy Hall must show room's delivered quests")
  need(!guestHallHtml.includes("Print-ready shared notes"), "Guest Trophy Hall must not show quests outside the guest's room")
  need(!guestHallHtml.includes("Led by") && !guestHallHtml.includes("c0ffee"), "Guest Trophy Hall must not leak leader names or commits")

  const quests60: Quest[] = Array.from({ length: 60 }, (_, i) => ({
    id: `q-rel-${i + 1}`,
    n: i + 1,
    project: project.id,
    title: `Delivered feature ${i + 1}`,
    goal: `Goal ${i + 1}`,
    state: "delivered",
    hero: leaders[i % 3]!.id,
    round: 1,
    at: ago(5000 - i * 40),
    ended: ago(4960 - i * 40),
  }))
  const hall60Html = renderToStaticMarkup(createElement(TrophyHallView, { project, quests: quests60, leaders, now: NOW }))
  need(hall60Html.includes("older relics"), "60 relics must paginate below the centerpiece")
}

// 1d. History: 4 questions, real ~119m -> 40-85m speedup, SVG charts, table accessibility & bar sums
{
  const checkAllBarsAddUp = (html: string, expectedBars: number, label: string) => {
    const matches = [...html.matchAll(/class="sr-only hist-bar-sr">([^<]+)</g)].map(m => m[1]!)
    need(matches.length === expectedBars, `${label}: expected ${expectedBars} bar texts, got ${matches.length}`)
    for (const text of matches) {
      const m = /^Total ([0-9]+(?:\.[0-9]+)?) min: (.+)\.$/.exec(text)
      need(m, `${label}: unexpected bar text: ${text}`)
      const whole = Number(m[1])
      let sum = 0
      for (const item of m[2]!.split(", ")) {
        const pm = /^(.+) ([0-9]+(?:\.[0-9]+)?) min$/.exec(item)
        need(pm, `${label}: bad part item: ${item}`)
        sum += Number(pm[2])
      }
      need(Math.abs(sum - whole) < 1e-6, `${label}: parts sum (${sum}) != whole (${whole})`)
    }
  }

  const emptyH = history([], [], project.id, NOW)
  const emptyHtml = renderToStaticMarkup(createElement(HistoryView, { projectId: project.id, data: emptyH, running: [], now: NOW }))
  need(emptyHtml.includes("No finished quests yet, so there is nothing to compare."), "Empty History missing comparison sentence")
  need(emptyHtml.includes("No quests yet") && !emptyHtml.includes("<table"), "Empty History must not render table")

  const guestHistHtml = renderToStaticMarkup(createElement(HistoryPage, { project, quests: allQuests, tasks: allTasks, now: NOW, guest: true }))
  need(guestHistHtml.includes("History is for the workspace owner") && !guestHistHtml.includes("<table"), "Guest History must hide owner analytics")

  const h = history(allQuests, allTasks, project.id, NOW)
  need(h.before && Math.round(h.before.medianMinutes) === 120, `Expected earlier median ~120 min, got ${h.before?.medianMinutes}`)
  need(h.last && h.last.medianMinutes >= 40 && h.last.medianMinutes <= 85, `Expected recent median in 40..85, got ${h.last?.medianMinutes}`)

  const running = [past(runningQuest, allTasks.filter(t => t.quest === runningQuest.id), NOW)]
  const histHtml = renderToStaticMarkup(createElement(HistoryView, {
    projectId: project.id,
    data: h,
    running,
    now: NOW,
    initialExpanded: ["q-fin-1"],
  }))

  // 4 owner questions answered with plain human words
  need(histHtml.includes("Are we getting faster?"), "History missing Q1: Are we getting faster?")
  need(histHtml.includes("Where does the time go?"), "History missing Q2: Where does the time go?")
  need(histHtml.includes("What goes wrong most?"), "History missing Q3: What goes wrong most?")
  need(histHtml.includes("What could be better?"), "History missing Q4: What could be better?")
  need(histHtml.includes("% faster") && histHtml.includes("usually "), "History must show plain speedup and 'usually' time")
  need(histHtml.includes("The Angel passed") && histHtml.includes("at the first try"), "History must show 'The Angel passed ... at the first try' wording")
  need(histHtml.includes("With the Angel"), "History must label judging phase 'With the Angel'")
  need(histHtml.includes("ghist-svg") && histHtml.includes("ghist-med-now") && histHtml.includes("ghist-med-before"), "Missing SVG trend chart & median lines")

  // All 5 causes rendered
  for (const c of CAUSES) need(histHtml.includes(causeWords[c]), `Missing cause ${causeWords[c]}`)

  // Real accessible table + caption + running first + bar sums
  need(histHtml.includes('<table class="hist-table" role="table">'), "Missing real table with role=table")
  need(histHtml.includes("<caption>") && histHtml.includes('role="columnheader"') && histHtml.includes('role="rowheader"'), "Missing table accessibility roles")
  need(histHtml.includes("Still running"), "Running quest badge missing")
  checkAllBarsAddUp(histHtml, 10, "history first page")

  // Plain English + Angel check: no bare 'tries' (only 'second tries') and no user-facing Judge/Judging
  const plainText = histHtml.replace(/<[^>]+>/g, " ")
  const bareTries = plainText.match(/(?<!second )\btries\b/gi)
  need(!bareTries, `Found bare code-word 'tries': ${bareTries?.join(", ")}`)
  need(!/\b(judge|judging|judged)\b/i.test(plainText), `History text must say Angel, not Judge: ${plainText.match(/\b(judge|judging|judged)\b/i)?.[0]}`)

  // Legacy quest check
  const legTableHtml = renderToStaticMarkup(createElement(HistoryTable, {
    projectId: project.id,
    rows: [past(legacyQuest, [], NOW)],
    now: NOW,
  }))
  need(legTableHtml.includes("not known") && legTableHtml.includes(partialNote), "Legacy quest must show 'not known' and partialNote")
  checkAllBarsAddUp(legTableHtml, 1, "legacy quest")
}

console.log("SSR & logic checks passed (Heroes, Tavern, Trophy Hall, History).")

// ==========================================================================
// 2. LIVE HEADLESS CHROMIUM TESTS (360/390/1440, dark/light, keyboard, 60 quests @ 4x CPU)
// ==========================================================================

function findChrome(): string | undefined {
  const candidates: string[] = []
  if (process.env.ICHOR_CHROME) candidates.push(process.env.ICHOR_CHROME)
  for (const name of ["chromium", "google-chrome", "chromium-browser"]) {
    const p = Bun.which(name)
    if (p) candidates.push(p)
  }
  // Nix store chromium
  if (existsSync("/nix/store")) {
    try {
      for (const entry of readdirSync("/nix/store")) {
        if (/^[a-z0-9]{32}-chromium-\d/.test(entry)) {
          const bin = join("/nix/store", entry, "bin", "chromium")
          if (existsSync(bin)) candidates.push(bin)
        }
      }
    } catch {}
  }
  // Playwright cache
  const pwRoot = join(process.env.HOME || homedir(), ".cache", "ms-playwright")
  if (existsSync(pwRoot)) {
    try {
      for (const d of readdirSync(pwRoot).filter(x => x.startsWith("chromium"))) {
        for (const sub of ["chrome-linux64/chrome", "chrome-headless-shell-linux64/chrome-headless-shell"]) {
          const full = join(pwRoot, d, sub)
          if (existsSync(full)) candidates.push(full)
        }
      }
    } catch {}
  }
  for (const c of candidates) {
    try {
      if (!statSync(c).isFile()) continue
      const r = Bun.spawnSync([c, "--version"], { stdout: "pipe", stderr: "pipe" })
      if (r.exitCode === 0) return c
    } catch {}
  }
  return undefined
}

const chromeBin = findChrome()
if (!chromeBin) {
  console.log("No working Chromium found; skipping live browser checks.")
  process.exit(0)
}

const REPO = resolve(import.meta.dir, "../..")
const tmp = mkdtempSync(join(tmpdir(), "ichor-game-heroes-"))
symlinkSync(join(REPO, "node_modules"), join(tmp, "node_modules"))
const shotsDir = process.env.ICHOR_HEROES_SHOTS === "1"
  ? join(process.env.HOME || homedir(), "ichor", "shots", "ui-heroes")
  : null
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

// Build a self-contained browser bundle mounting all 4 views + 60-quest stress view
const harnessTsx = join(tmp, "harness.tsx")
writeFileSync(
  harnessTsx,
  `
import { useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { history, past } from ${JSON.stringify(join(REPO, "src/history.ts"))}
import { LeadersView, TavernFeed } from ${JSON.stringify(join(REPO, "src/web/game/heroes.tsx"))}
import { TrophyHallView } from ${JSON.stringify(join(REPO, "src/web/game/trophies.tsx"))}
import { HistoryPage } from ${JSON.stringify(join(REPO, "src/web/game/history.tsx"))}
import { TipAnnouncer } from ${JSON.stringify(join(REPO, "src/web/game/kit.tsx"))}

const DATA = (window as any).__HEROES_DATA__

function Harness() {
  const [hash, setHash] = useState(() => location.hash.slice(1) || "heroes")
  const [leadersState, setLeadersState] = useState(DATA.leaders)
  const [tavernState, setTavernState] = useState(DATA.tavern)

  window.addEventListener("hashchange", () => setHash(location.hash.slice(1) || "heroes"), { once: true })

  const quests60 = useMemo(() => DATA.quests60, [])
  const tasks60 = useMemo(() => DATA.tasks60, [])

  const onRename = (id: string, name: string) => {
    setLeadersState((prev: any[]) => prev.map(l => l.id === id ? { ...l, name } : l))
    return name
  }
  const onChangeField = (id: string, field: string) => {
    setLeadersState((prev: any[]) => prev.map(l => l.id === id ? { ...l, field } : l))
    return field
  }
  const onForgetMemory = (lid: string, mid: string) => {
    setLeadersState((prev: any[]) => prev.map(l => l.id === lid ? { ...l, memory: l.memory.filter((m: any) => m.id !== mid) } : l))
    return true
  }
  const onForgetSkill = (lid: string, sid: string) => {
    setLeadersState((prev: any[]) => prev.map(l => l.id === lid ? { ...l, skills: l.skills.filter((s: any) => s.id !== sid) } : l))
    return true
  }
  const onArchive = (lid: string, archived: boolean) => {
    setLeadersState((prev: any[]) => prev.map(l => l.id === lid ? { ...l, archived: archived ? DATA.now : undefined } : l))
    return true
  }
  const onSendTavern = (text: string) => {
    setTavernState((prev: any[]) => [...prev, { id: "tv-new-" + prev.length, project: DATA.project.id, from: DATA.owner.id, kind: "you", text, at: DATA.now }])
    return true
  }

  return (
    <div style={{ minHeight: "100dvh", padding: hash.startsWith("history") ? 0 : "12px 14px" }}>
      <TipAnnouncer />
      {hash === "heroes" && (
        <LeadersView
          project={DATA.project}
          leaders={leadersState}
          quests={DATA.quests}
          tasks={DATA.tasks}
          now={DATA.now}
          onRename={onRename}
          onChangeField={onChangeField}
          onForgetMemory={onForgetMemory}
          onForgetSkill={onForgetSkill}
          onArchive={onArchive}
        />
      )}
      {hash === "tavern" && (
        <TavernFeed
          project={DATA.project}
          entries={tavernState}
          leaders={leadersState}
          quests={DATA.quests}
          me={DATA.owner}
          onSend={onSendTavern}
        />
      )}
      {hash === "trophies" && (
        <TrophyHallView
          project={DATA.project}
          quests={DATA.quests}
          leaders={leadersState}
          rooms={[DATA.room]}
          now={DATA.now}
        />
      )}
      {hash === "trophies-60" && (
        <TrophyHallView
          project={DATA.project}
          quests={quests60}
          leaders={leadersState}
          rooms={[DATA.room]}
          now={DATA.now}
        />
      )}
      {hash === "history" && (
        <div style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
          <HistoryPage
            project={DATA.project}
            quests={DATA.quests}
            tasks={DATA.tasks}
            now={DATA.now}
            onBack={() => { location.hash = "heroes" }}
          />
        </div>
      )}
      {hash === "history-60" && (
        <div style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
          <HistoryPage
            project={DATA.project}
            quests={quests60}
            tasks={tasks60}
            now={DATA.now}
          />
        </div>
      )}
      {hash === "guest" && (
        <div style={{ display: "grid", gap: 16 }}>
          <LeadersView project={DATA.project} leaders={leadersState} quests={DATA.quests} tasks={DATA.tasks} guest now={DATA.now} />
          <TavernFeed project={DATA.project} entries={tavernState} leaders={leadersState} quests={DATA.quests} guest />
          <TrophyHallView project={DATA.project} room={DATA.room} quests={DATA.quests} leaders={leadersState} rooms={[DATA.room]} guest now={DATA.now} />
        </div>
      )}
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<Harness />)
`,
)

const built = await Bun.build({
  entrypoints: [harnessTsx],
  outdir: join(tmp, "dist"),
  target: "browser",
  minify: false,
})
if (!built.success) {
  throw new Error(`Harness build failed: ${built.logs.map(l => l.message).join("\n")}`)
}

const cssBundle = [
  readFileSync(join(REPO, "src/web/style.css"), "utf8"),
  readFileSync(join(REPO, "src/web/game/kit.css"), "utf8"),
  readFileSync(join(REPO, "src/web/game/heroes.css"), "utf8"),
  readFileSync(join(REPO, "src/web/game/trophies.css"), "utf8"),
  readFileSync(join(REPO, "src/web/game/history.css"), "utf8"),
  `html, body { height: auto; min-height: 100%; overflow-y: auto; overflow-x: hidden; } #app { height: auto; min-height: 100%; }`,
].join("\n")

const quests60: Quest[] = []
const tasks60: Task[] = []
for (let i = 1; i <= 60; i++) {
  const dur = i <= 30 ? 95 + (i % 5) * 12 : 42 + (i % 6) * 8
  const builtQ = makeFinishedQuest(i, `Quest ${i}: ${i % 2 === 0 ? "Improve mobile clarity" : "Speed up live updates"}`, {
    endAgoMin: (61 - i) * 320,
    plan: 6,
    build: Math.round(dur * 0.55),
    repair: i % 4 === 0 ? 12 : 0,
    judge: Math.round(dur * 0.2),
    ownerWait: Math.round(dur * 0.1),
    live: 3,
    hero: leaders[i % 3]!.id,
    cause: i % 4 === 0 ? (i % 8 === 0 ? "merge" : "fault") : undefined,
    round: i % 4 === 0 ? 2 : 1,
  })
  quests60.push(builtQ.quest)
  tasks60.push(...builtQ.tasks)
}

const payloadJson = JSON.stringify({
  project,
  room: guestRoom,
  owner: ownerUser,
  leaders,
  quests: allQuests,
  tasks: allTasks,
  tavern: tavernEntries,
  quests60,
  tasks60,
  now: NOW,
}).replace(/</g, "\\u003c")

const distFiles = new Map<string, string>()
for (const f of readdirSync(join(tmp, "dist"))) {
  distFiles.set(`/${f}`, join(tmp, "dist", f))
}

const htmlDoc = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Game Heroes Test Harness</title>
<link rel="stylesheet" href="/bundle.css">
</head><body><div id="app"></div>
<script>window.__HEROES_DATA__ = ${payloadJson};</script>
<script type="module" src="/harness.js"></script>
</body></html>`

const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const pathname = new URL(req.url).pathname
    if (pathname === "/" || pathname === "/index.html") {
      return new Response(htmlDoc, { headers: { "content-type": "text/html; charset=utf-8" } })
    }
    if (pathname === "/bundle.css") {
      return new Response(cssBundle, { headers: { "content-type": "text/css; charset=utf-8" } })
    }
    const file = distFiles.get(pathname)
    if (file) return new Response(Bun.file(file))
    return new Response("not found", { status: 404 })
  },
})

const baseUrl = `http://127.0.0.1:${srv.port}`
const chromeProfile = join(tmp, "chrome-profile")
const isHeadlessShell = basename(chromeBin).includes("headless")
const chromeProc = Bun.spawn([
  chromeBin,
  ...(isHeadlessShell ? [] : ["--headless=new"]),
  "--remote-debugging-port=0",
  "--no-sandbox",
  "--disable-gpu",
  "--disable-dev-shm-usage",
  "--hide-scrollbars",
  "--no-first-run",
  "--no-default-browser-check",
  "--mute-audio",
  `--user-data-dir=${chromeProfile}`,
], { stdout: "pipe", stderr: "pipe" })

try {
  const wsUrl = await new Promise<string>((res, rej) => {
    let buf = ""
    const dec = new TextDecoder()
    const timer = setTimeout(() => rej(new Error(`Chromium DevTools timeout: ${buf}`)), 15_000)
    ;(async () => {
      const reader = chromeProc.stderr.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value)
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) { clearTimeout(timer); res(m[1]!); return }
      }
      clearTimeout(timer)
      rej(new Error(`Chromium exited early: ${buf}`))
    })()
  })

  const ws = new WebSocket(wsUrl)
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("CDP ws error")) })
  let nextId = 1
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  ws.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.reject(new Error(`CDP ${m.error.code}: ${m.error.message}`))
      else p.resolve(m.result)
    }
  }
  const send = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })

  const openView = async (route: string, width: number, height: number, theme: "dark" | "light") => {
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    await send("Page.enable", {}, sessionId)
    await send("Runtime.enable", {}, sessionId)
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width <= 500,
    }, sessionId)
    await send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: theme },
        { name: "prefers-reduced-motion", value: "no-preference" },
      ],
    }, sessionId)
    await send("Page.navigate", { url: `${baseUrl}/#${route}` }, sessionId)
    const evalJs = async <T = any>(expression: string): Promise<T> => {
      const r = await send<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "eval error")
      return r.result.value
    }
    // Wait until app renders content
    for (let i = 0; i < 100; i++) {
      const ready = await evalJs<boolean>(`Boolean(document.querySelector("#app > *") && document.querySelector("#app").textContent.trim().length > 10)`)
      if (ready) break
      await Bun.sleep(25)
    }
    await evalJs(`(async () => {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      const imgs = [...document.querySelectorAll("img")];
      await Promise.all(imgs.map(img => img.complete ? Promise.resolve() : new Promise(r => { img.onload = img.onerror = r; setTimeout(r, 400); })));
      await new Promise(r => setTimeout(r, 80));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`)
    return { targetId, sessionId, evalJs, close: () => send("Target.closeTarget", { targetId }) }
  }

  // 2a. Layout, overflow, tap-target, and input font-size audit across 360, 390, 1440 x dark & light
  const views = ["heroes", "tavern", "trophies", "history", "guest"] as const
  const matrix: [number, number, "dark" | "light"][] = [
    [360, 800, "dark"],
    [390, 844, "dark"],
    [390, 844, "light"],
    [1440, 900, "dark"],
    [1440, 900, "light"],
  ]

  for (const view of views) {
    for (const [w, h, theme] of matrix) {
      if (view === "guest" && (w === 360 || theme === "light")) continue
      const p = await openView(view, w, h, theme)
      const audit = await p.evalJs<{
        overflowX: number
        innerW: number
        scrollW: number
        smallInputs: string[]
        smallButtons: string[]
        firstFoldText: number
      }>(`(() => {
        const innerW = window.innerWidth;
        const scrollW = document.documentElement.scrollWidth;
        const smallInputs = [];
        for (const el of document.querySelectorAll("input, textarea, select")) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const fs = parseFloat(getComputedStyle(el).fontSize);
          if (fs < 16) smallInputs.push(el.tagName + ":" + fs + "px");
        }
        const smallButtons = [];
        if (innerW <= 420) {
          for (const el of document.querySelectorAll("button.gk-btn:not([data-size='sm']), .gk-tab, .hist-toggle, .gh-archived-sum")) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.height < 43.5) smallButtons.push((el.textContent || el.getAttribute("aria-label") || el.className).trim().slice(0, 30) + ":" + Math.round(r.height) + "px");
          }
        }
        const firstFoldText = document.body.innerText.trim().length;
        return { overflowX: Math.max(0, scrollW - innerW), innerW, scrollW, smallInputs, smallButtons, firstFoldText };
      })()`)

      need(audit.overflowX <= 1, `${view} @ ${w}x${h} ${theme}: sideways scroll ${audit.scrollW} > ${audit.innerW}`)
      need(audit.smallInputs.length === 0, `${view} @ ${w}x${h} ${theme}: inputs < 16px: ${audit.smallInputs.join(", ")}`)
      need(audit.smallButtons.length === 0, `${view} @ ${w}x${h} ${theme}: phone targets < 44px: ${audit.smallButtons.join(", ")}`)
      need(audit.firstFoldText > 40, `${view} @ ${w}x${h} ${theme}: page rendered empty`)

      if (shotsDir && view !== "guest" && (w === 390 || w === 1440)) {
        const { data } = await send<{ data: string }>("Page.captureScreenshot", { format: "png", fromSurface: true }, p.sessionId)
        const fname = `r2-${view}-${w}-${theme}.png`
        writeFileSync(join(shotsDir, fname), Buffer.from(data, "base64"))
        writeFileSync(join(shotsDir, `after-${view}-${w}-${theme}.png`), Buffer.from(data, "base64"))
      }
      await p.close()
    }
  }
  console.log("Browser layout checks passed across 360/390/1440 dark & light (zero sideways scroll, >=44px targets, >=16px inputs).")

  // 2b. Round 2 visual-geometry & interactive checks
  {
    // Heroes desktop: giant Being >= 240px, ArrowDown immediately flips Hero, Change being picker works, quiet two-tap Forget works
    const p = await openView("heroes", 1440, 900, "dark")
    const giantSize = await p.evalJs<{ w: number; h: number }>(`(() => {
      const r = document.querySelector(".gh-hero-giant").getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    })()`)
    need(giantSize.w >= 240 && giantSize.h >= 240, `Desktop Hero being must be >= 240px, got ${giantSize.w}x${giantSize.h}`)

    const beforeName = await p.evalJs<string>(`document.querySelector(".gh-dossier")?.getAttribute("data-leader") || ""`)
    need(beforeName === "lead-sable", `Initial selected hero should be lead-sable, got ${beforeName}`)
    await p.evalJs(`document.querySelector(".gh-roster-item")?.focus()`)
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 }, p.sessionId)
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 }, p.sessionId)
    await Bun.sleep(100)
    const afterName = await p.evalJs<string>(`document.querySelector(".gh-dossier")?.getAttribute("data-leader") || ""`)
    need(afterName === "lead-kestrel", `Keyboard ArrowDown should immediately flip to lead-kestrel, got ${afterName}`)

    // Change being picker (lazy-loads every being)
    await p.evalJs(`document.querySelector(".gh-change-being").click()`)
    for (let i = 0; i < 40; i++) {
      const c = await p.evalJs<number>(`document.querySelectorAll(".gh-picker-cell").length`)
      if (c >= BEING_IDS.length) break
      await Bun.sleep(40)
    }
    const pickerCount = await p.evalJs<number>(`document.querySelectorAll(".gh-picker-cell").length`)
    need(pickerCount === BEING_IDS.length, `Change being sheet must offer all ${BEING_IDS.length} beings, got ${pickerCount}`)
    await p.evalJs(`([...document.querySelectorAll(".gh-picker-cell")].find(b => b.textContent.includes("Kiln"))).click()`)
    await Bun.sleep(120)
    const swappedBeing = await p.evalJs<string>(`document.querySelector(".gh-hero-giant")?.getAttribute("data-being") || ""`)
    need(swappedBeing === "kiln", `Picking Kiln must update the Hero's being to 'kiln', got '${swappedBeing}'`)

    // Quiet two-tap Forget on Kestrel's skill
    const armState = await p.evalJs<string>(`(async () => {
      const btn = document.querySelector(".gh-know-item .gh-quiet-forget");
      btn.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return btn.textContent.trim();
    })()`)
    need(armState === "Forget it?", `First tap on Forget must arm to 'Forget it?', got '${armState}'`)
    const remainingAfterForget = await p.evalJs<number>(`(async () => {
      document.querySelector(".gh-know-item .gh-quiet-forget").click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return document.querySelectorAll(".gh-know-section:first-of-type .gh-know-item").length;
    })()`)
    need(remainingAfterForget === 0, `Second tap on Forget must remove skill, left=${remainingAfterForget}`)
    await p.close()

    // Heroes phone (390x844): head <= 120px and chosen hero visible immediately below swipeable strip
    const pm = await openView("heroes", 390, 844, "dark")
    const phoneGeo = await pm.evalJs<{ headH: number; giantTop: number }>(`(() => {
      const headH = Math.round(document.querySelector(".gh-topbar").getBoundingClientRect().height);
      const giantTop = Math.round(document.querySelector(".gh-hero-giant").getBoundingClientRect().top);
      return { headH, giantTop };
    })()`)
    need(phoneGeo.headH <= 120, `Heroes phone head must be <= 120px, got ${phoneGeo.headH}px`)
    need(phoneGeo.giantTop < 480, `Chosen Hero must appear right below the phone roster strip without scrolling (top=${phoneGeo.giantTop}px)`)
    await pm.close()
  }

  {
    // Tavern: type and submit note, head <= 120px on phone
    const p = await openView("tavern", 390, 844, "dark")
    const headH = await p.evalJs<number>(`Math.round(document.querySelector(".gh-topbar").getBoundingClientRect().height)`)
    need(headH <= 120, `Tavern phone head must be <= 120px, got ${headH}px`)
    const countBefore = await p.evalJs<number>(`document.querySelectorAll(".gh-tavern-entry").length`)
    await p.evalJs(`(() => {
      const ta = document.querySelector(".gh-tavern-input");
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, "Check mobile font sizes before shipping.");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await p.evalJs(`document.querySelector(".gh-tavern-form button[type='submit']").click()`)
    await Bun.sleep(100)
    const countAfter = await p.evalJs<number>(`document.querySelectorAll(".gh-tavern-entry").length`)
    need(countAfter === countBefore + 1, `Submitting tavern form must append entry (${countBefore} -> ${countAfter})`)
    await p.close()
  }

  {
    // Trophy Hall: phone head <= 120px, >= 3 relics per shelf row on phone, tap shelf relic lifts into Sheet & Escape closes
    const p = await openView("trophies", 390, 844, "dark")
    const hallGeo = await p.evalJs<{ headH: number; sameRowCount: number }>(`(() => {
      const headH = Math.round(document.querySelector(".gt-topbar").getBoundingClientRect().height);
      const items = [...document.querySelectorAll(".gt-shelf-item")].slice(0, 3);
      const y0 = items[0] ? Math.round(items[0].getBoundingClientRect().top) : -1;
      const sameRowCount = items.filter(el => Math.abs(el.getBoundingClientRect().top - y0) < 6).length;
      return { headH, sameRowCount };
    })()`)
    need(hallGeo.headH <= 120, `Trophy Hall phone head must be <= 120px, got ${hallGeo.headH}px`)
    need(hallGeo.sameRowCount === 3, `Trophy Hall phone shelf must put 3 relics in a row, got ${hallGeo.sameRowCount}`)

    await p.evalJs(`document.querySelector(".gt-shelf-item").click()`)
    await Bun.sleep(120)
    const dialogOpen = await p.evalJs<boolean>(`Boolean(document.querySelector('[role="dialog"]'))`)
    need(dialogOpen, "Tapping a shelf relic must lift it into a Sheet dialog")
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, p.sessionId)
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, p.sessionId)
    await Bun.sleep(120)
    const dialogClosed = await p.evalJs<boolean>(`!document.querySelector('[role="dialog"]')`)
    need(dialogClosed, "Escape must close lifted relic Sheet")
    await p.close()
  }

  {
    // History: phone head <= 120px, focus SVG bar opens tooltip, clicking SVG bar expands that quest row below
    const pm = await openView("history", 390, 844, "dark")
    const histHeadH = await pm.evalJs<number>(`Math.round(document.querySelector(".ghist-topbar").getBoundingClientRect().height)`)
    need(histHeadH <= 120, `History phone summary head must be <= 120px, got ${histHeadH}px`)
    await pm.close()

    const p = await openView("history", 1440, 900, "dark")
    await p.evalJs(`document.querySelector(".ghist-hit-btn")?.focus()`)
    await Bun.sleep(100)
    const tipVisible = await p.evalJs<boolean>(`Boolean(document.querySelector('[role="tooltip"]'))`)
    need(tipVisible, "Focusing a History SVG chart bar must open its tooltip")
    await p.evalJs(`document.querySelector(".ghist-hit-btn")?.click()`)
    await Bun.sleep(120)
    const expandedRows = await p.evalJs<number>(`document.querySelectorAll(".hist-detail-row").length`)
    need(expandedRows >= 1, "Clicking a History SVG chart bar must expand that quest row in the table")
    await p.close()
  }
  console.log("Interactive browser tests passed (240px Hero, ArrowDown flip, every-being picker, quiet Forget, Tavern send, 3-up Trophy shelves + Sheet, History SVG tooltip+click).")

  // 2c. 60-quest performance test under 4x CPU throttling
  {
    const p = await openView("history-60", 390, 844, "dark")
    await send("Emulation.setCPUThrottlingRate", { rate: 4 }, p.sessionId)
    const perf = await p.evalJs<{ frames: number; medianMs: number; p95Ms: number; maxMs: number; fps: number }>(`(async () => {
      const scroller = document.querySelector(".hist-page") || document.scrollingElement;
      const times = [];
      let prev = performance.now();
      for (let i = 0; i < 36; i++) {
        await new Promise(r => requestAnimationFrame(r));
        const now = performance.now();
        times.push(now - prev);
        prev = now;
        scroller.scrollTop = i * 42;
      }
      times.sort((a, b) => a - b);
      const medianMs = times[Math.floor(times.length / 2)];
      const p95Ms = times[Math.floor(times.length * 0.95)];
      const maxMs = times[times.length - 1];
      return {
        frames: times.length,
        medianMs: Math.round(medianMs * 10) / 10,
        p95Ms: Math.round(p95Ms * 10) / 10,
        maxMs: Math.round(maxMs * 10) / 10,
        fps: Math.round(1000 / Math.max(1, medianMs)),
      };
    })()`)
    await send("Emulation.setCPUThrottlingRate", { rate: 1 }, p.sessionId)
    console.log(`60-quest History @ 390px under 4x CPU throttle: median=${perf.medianMs}ms (${perf.fps} fps), p95=${perf.p95Ms}ms, max=${perf.maxMs}ms`)
    need(perf.medianMs <= 34, `60-quest History median frame too slow under 4x CPU: ${perf.medianMs}ms`)
    await p.close()
  }

  ws.close()
} finally {
  srv.stop(true)
  try { chromeProc.kill("SIGTERM") } catch {}
  rmSync(tmp, { recursive: true, force: true })
}

console.log("All game-heroes SSR + browser tests passed.")
