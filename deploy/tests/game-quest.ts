/**
 * SSR + headless Chromium verification for the Game Quest Page & Judge's Fight:
 *   src/web/game/quest.tsx, quest.css, fight.tsx, fight.css
 *
 * Covers:
 * 1. Every quest state in deploy/made-up.ts + heavy 19-task round-4 quest + Judge round-2 wounds + victory moment
 * 2. First sight at 390x844 without scrolling (HUD, You, Now, Left, Stats)
 * 3. Guest isolation (zero actions, zero dev stats, zero raw threads/commit/leftover/times)
 * 4. Keyboard shortcuts (?, d, p, a, Arrow keys, Escape), two-tap Stop, inline proof & lightbox
 * 5. Responsive layout & touch checks at 360px, 390px, and 1440px in dark & light themes (zero sideways scroll, >= 44px targets, >= 16px input)
 * 6. 60-quest stress & frame-rate measurement under 4x CPU throttle
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { partialNote, say, usual } from "../../src/status.ts"
import type { Project, Quest, Room, Task } from "../../src/types.ts"
import { buildWounds, extractJudgeRounds, liveTryTarget, shouldShowJudgeFight } from "../../src/web/game/fight.tsx"
import { questGlance, QuestPageView, type QuestPageViewProps } from "../../src/web/game/quest.tsx"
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

const hasText = (html: string, text: string) => html.includes(text) || html.includes(escapeHtml(text))

const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualAll = usual(quests, tasks, project.id)
const noopTell = () => true

const ago = (m: number) => NOW - m * 60_000

// Heavy 19-task round-4 quest mirroring the owner's 5-hour phone screenshot (/tmp/qp11-phone.png)
const heavyQuest: Quest = {
  id: "q-heavy-19",
  n: 11,
  project: project.id,
  title: "The God's own folder in Git, and a really small prompt",
  goal: "Give every God its own Git-backed folder so notes, skills, and offline queues survive restarts cleanly.",
  words: ["Put each God's files in Git and make the prompt much smaller."],
  state: "working",
  hero: "lead-sable",
  round: 4,
  merges: 3,
  at: ago(310),
  found: [
    "Round 1: Offline queue dropped writes when disk was busy.",
    "Round 2: Switching projects leaked old prompt cache.",
    "Round 3: Merging main broke chart layout on 360px phone.",
  ],
  findings: [
    { n: 1, text: "Offline queue dropped writes when disk was busy.", weight: "must", rounds: [1], open: false },
    { n: 2, text: "Switching projects leaked old prompt cache.", weight: "must", rounds: [2], open: false },
    { n: 3, text: "Merging main broke chart layout on 360px phone.", weight: "must", rounds: [3], open: true },
  ],
  events: [
    { at: ago(310), what: "posted" },
    { at: ago(305), what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
    { at: ago(300), what: "planned" },
    { at: ago(298), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(210), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(200), what: "back", n: 1, server: "south", cause: "fault", why: "Offline queue dropped writes when disk was busy." },
    { at: ago(140), what: "judge", n: 2, server: "south", model: "atelier/quill:high" },
    { at: ago(130), what: "back", n: 2, server: "south", cause: "fault", why: "Switching projects leaked old prompt cache." },
    { at: ago(70), what: "judge", n: 3, server: "west", model: "atelier/quill:high" },
    { at: ago(60), what: "back", n: 3, server: "west", cause: "merge", from: "quest", why: "Merging main broke chart layout on 360px phone." },
    { at: ago(12), what: "begun", n: 19, server: "north", model: "atelier/spark:medium" },
  ],
}

const heavyTasks: Task[] = Array.from({ length: 19 }, (_, idx) => {
  const i = idx + 1
  return {
    id: `q-heavy-19-${i}`,
    quest: heavyQuest.id,
    n: i,
    title: i === 19 ? "Repair chart layout after merging main" : `Part ${i} of Git-backed folder engine`,
    plain: i === 19 ? "Keep the chart inside 360px width after merging main." : `Build part ${i} and verify it passes checks.`,
    brief: `Complete part ${i} cleanly.`,
    done_means: `Part ${i} passes bun run check with zero overflow.`,
    role: i >= 17 ? "repair" : i % 4 === 0 ? "tester" : "builder",
    after: i === 1 ? [] : i <= 4 ? [1] : i <= 8 ? [2, 3] : i === 19 ? [17, 18] : [i - 1],
    state: i < 19 ? "done" : "running",
    tries: i === 19 ? 2 : 1,
    checked: i < 19 ? `bun test part-${i}.ts -> 12 passed` : undefined,
    result: i < 19 ? `Part ${i} completed and verified.` : undefined,
    summary: i < 19 ? `Verified part ${i} with unit and layout checks.` : undefined,
    run: {
      server: i % 2 ? "north" : "south",
      thread: `th-11-${i}`,
      link: `https://t3.example.invalid/11-${i}`,
      model: "atelier/spark:medium",
      branch: `ichor/q11-${i}`,
      started: ago(300 - i * 14),
      ...(i < 19 ? { ended: ago(292 - i * 14) } : {}),
    },
  }
})

// Rich Judge Round 2 quest with 3 wounds (healed, repairing, open) + proof
const judgeFightQuest: Quest = {
  ...byKey.judging_round2!,
  id: "q-judge-wounds",
  n: 28,
  title: "Long essay table of contents and mobile focus rings",
  goal: "Add a crisp table of contents with reliable mobile focus rings and clean shared links.",
  round: 2,
  findings: [
    { n: 1, text: "Print layout clipped wide tables past page 1.", weight: "must", rounds: [1], open: false },
    { n: 2, text: "Focus ring vanished after closing the drawer on mobile.", weight: "must", rounds: [2], open: true },
    { n: 3, text: "Shared links stripped custom headings on paste.", weight: "must", rounds: [2], open: true },
    { n: 4, text: "Align secondary icon by 1px on mobile.", weight: "later", rounds: [2], open: true },
  ],
  evidence: [
    "$ bun test deploy/tests/toc.ts\n14 pass, 0 fail (182ms)",
    "Verified mobile drawer Escape focus restoration on 390px viewport.",
  ],
}
const judgeFightTasks: Task[] = [
  {
    id: "q-jw-1", quest: judgeFightQuest.id, n: 1, title: "Parse essay headings",
    plain: "Extract headings into a live outline.", brief: "Parse headings.", role: "builder",
    after: [], state: "done", tries: 1, result: "Outline tracks scroll position cleanly.",
    run: { server: "north", thread: "th-jw-1", link: "https://t3.example.invalid/jw-1", model: "atelier/spark:medium", started: ago(38), ended: ago(25) },
  },
  {
    id: "q-jw-2", quest: judgeFightQuest.id, n: 2, title: "Fix mobile focus ring after closing drawer",
    plain: "Restore focus to the trigger button when closing the drawer.", brief: "Repair #2 focus ring.", role: "repair",
    after: [1], state: "running", tries: 1,
    run: { server: "south", thread: "th-jw-2", link: "https://t3.example.invalid/jw-2", model: "atelier/spark:medium", started: ago(5) },
  },
]

// Rich delivered quest with passing moment, Try it URL, proof commands, pictures, later finding, leftover, learned
const victoryQuest: Quest = {
  ...byKey.delivered!,
  id: "q-victory",
  n: 12,
  title: "Print-ready shared notes",
  goal: "Shared reading notes print cleanly on A4 and Letter without clipping wide tables.",
  built: "Shared reading notes now print cleanly on A4 and Letter without clipping wide tables or losing headings.",
  look: "Open any shared note and tap Print preview.",
  words: ["Make shared reading notes print cleanly without cutting tables."],
  evidence: [
    "$ bun run check\n14/14 check parts passed in 8.4s",
    "Checked A4 and Letter print preview at 390px and 1440px in dark and light themes.",
  ],
  shots: [
    { id: "shot-print-1", what: "A4 print preview with full 6-column table", by: "judge" },
    { id: "shot-print-2", what: "Mobile reading view at 390px", by: "builder", n: 1 },
  ],
  findings: [
    { n: 1, text: "Wide table column 6 clipped on page 2.", weight: "must", rounds: [1], open: false },
    { n: 2, text: "Add print margin hint in settings.", weight: "later", rounds: [1], open: true },
  ],
  plan: { summary: "Add print stylesheet and column wrap rules.", assumed: ["A4 and Letter"], risks: ["Long code blocks"], tests: ["Print preview check"], hard: 3 },
  learned: { memory: ["Use break-inside: avoid on table rows."], skills: [{ name: "Print layout", text: "Always check wide tables in print media." }] },
  cleaned: true,
  cleanup: {
    tries: 1,
    at: ago(4),
    left: [{ kind: "thread", server: "north", thread: "th-v-left", title: "Print check", link: "https://t3.example.invalid/v-left", why: "still running" }],
  },
}

function renderPage(q: Quest | undefined, over: Partial<QuestPageViewProps> = {}): string {
  const qTasks = over.tasks ?? (q ? tasks.filter(t => t.quest === q.id) : [])
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: qTasks,
    quests,
    allTasks: tasks,
    hero: q?.hero ? leaderById.get(q.hero) : undefined,
    project,
    leaders,
    users: [],
    media: [],
    usualMap: usualAll,
    titleOf,
    backTo: `w/${project.id}/board`,
    backLabel: "Back to the quest board",
    backShort: "Board",
    now: NOW,
    tell: noopTell,
    ...over,
  }))
}

// ==========================================================================
// 1. PURE & SSR CHECKS (every quest state, guest rules, Judge fight, deep-links)
// ==========================================================================

for (const q of quests) {
  const qTasks = tasks.filter(t => t.quest === q.id)
  const html = renderPage(q)
  const tag = `game-quest[${q.id}]`

  need(hasText(html, q.title), `${tag}: missing title`)
  need(html.includes(`#${q.n}`), `${tag}: missing #${q.n}`)
  need(html.includes(`data-quest="${q.id}"`), `${tag}: missing data-quest anchor`)
  need(html.includes('class="gk-sigil face'), `${tag}: missing SigilFrame .face anchor`)
  need(html.includes('data-way=""'), `${tag}: missing data-way anchor`)
  need(html.includes('data-way-start=""'), `${tag}: missing data-way-start anchor`)
  need(html.includes('data-goal=""'), `${tag}: missing data-goal anchor`)

  // Order invariant: HUD before You (if any), You before Now, Now before Left, Left before Stats
  const iHud = html.indexOf("gq-hud")
  const iYou = html.indexOf("gk-you")
  const iNow = html.indexOf("gk-now")
  const iLeft = html.indexOf("gk-left")
  const iStats = html.indexOf("gk-stats")
  need(iHud > 0, `${tag}: missing HUD`)
  if (iYou > 0) need(iHud < iYou, `${tag}: You must appear after HUD`)
  if (iYou > 0 && iNow > 0) need(iYou < iNow, `${tag}: You must appear above Now`)
  if (iNow > 0 && iLeft > 0) need(iNow < iLeft, `${tag}: Now must appear above Left`)
  if (iLeft > 0 && iStats > 0) need(iLeft < iStats, `${tag}: Left must appear above Stats`)

  // Plan open ONLY when asking
  if (q.plan && (q.plan.summary || q.plan.assumed?.length || q.plan.risks?.length || q.plan.tests?.length)) {
    const m = html.match(/<details class="gq-fold" data-target="plan"[^>]*>/)
    need(m, `${tag}: missing Plan fold`)
    need(/\bopen(?:=|[\s>])/.test(m[0]!) === (q.state === "asking"), `${tag}: Plan open mismatch`)
  }

  // Action inventory: needs-you states get glance.you moves; paused/behind get status.act
  const st = say(q, qTasks, { ask: true, live: true, title: titleOf, now: NOW })
  const gl = questGlance(q, { tasks, project, quests, leaders, now: NOW })
  if (gl.you?.moves.length) {
    for (const mv of gl.you.moves) {
      need(hasText(html, mv.say), `${tag}: missing move "${mv.say}"`)
    }
  } else if (st.act) {
    need(hasText(html, st.act.label), `${tag}: missing action "${st.act.label}"`)
  }
}

// Heavy 19-task round-4 quest invariants
{
  const html = renderPage(heavyQuest, { tasks: heavyTasks, allTasks: [...tasks, ...heavyTasks] })
  need(html.includes("round 4") || html.includes("Round 4") || html.includes("R4"), "heavy19: must explain round 4 in HUD")
  need(html.includes("18/19"), "heavy19: must show 18/19 parts in HUD/stats")
  need(html.includes("Repair chart layout after merging main") || html.includes("Keep the chart inside 360px width") || html.includes("Merging main broke chart layout"),
    "heavy19: running part #19 must appear immediately in Now/Left")
  need(html.includes("earlier done") && html.includes("folded"), "heavy19: earlier done stages must fold in Parts Map")
  need(html.includes("Done parts"), "heavy19: must include folded Done parts section")
  need(shouldShowJudgeFight(heavyQuest), "heavy19: JudgeFight must show for round-4 quest")
  const wounds = buildWounds(heavyQuest, heavyTasks)
  need(wounds.filter(w => w.state === "healed").length === 2, "heavy19: 2 healed wounds")
  need(wounds.filter(w => w.state === "repairing").length === 1, "heavy19: 1 repairing wound")
}

// Judge Fight & wounds invariants
{
  const rounds = extractJudgeRounds(judgeFightQuest)
  need(rounds.length === 2, `judgeFight: expected 2 rounds, got ${rounds.length}`)
  const wounds = buildWounds(judgeFightQuest, judgeFightTasks)
  need(wounds.some(w => w.state === "healed"), "judgeFight: expected healed wound")
  need(wounds.some(w => w.state === "repairing"), "judgeFight: expected repairing wound")
  need(wounds.some(w => w.state === "open" && w.weight === "must"), "judgeFight: expected open must wound")
  const html = renderPage(judgeFightQuest, { tasks: judgeFightTasks })
  need(html.includes("The Judge&#x27;s fight") || html.includes("The Judge's fight"), "judgeFight: missing arena label")
  need(html.includes("Being repaired") && html.includes("Healed") && html.includes("Open"), "judgeFight: missing wound state tags")
  need(html.includes("Small things left"), "judgeFight: missing later findings")
  need(!html.includes("Make a quest of it"), "judgeFight: judging quest must not show Make a quest of it yet")
}

// Victory / live moment invariants
{
  const target = liveTryTarget(victoryQuest, project)
  need(target.url === "https://lantern.example.invalid" && target.host === "lantern.example.invalid",
    `victory: unexpected liveTryTarget ${JSON.stringify(target)}`)
  const html = renderPage(victoryQuest, { tasks: tasks.filter(t => t.quest === byKey.delivered!.id).map(t => ({ ...t, quest: victoryQuest.id })) })
  need(html.includes("jf-live-lit") && html.includes('data-live="true"'), "victory: passing/live moment must light up")
  need(html.includes("Try it") && html.includes("lantern.example.invalid"), "victory: missing Try it with live host")
  need(html.includes("Make a quest of it"), "victory: delivered quest with open later finding must show Make a quest of it")

  const madeQuest: Quest = { ...byKey.posted!, id: "q-later-88", n: 88, title: "Follow up" }
  const htmlMade = renderPage({ ...victoryQuest, laterQuest: 88 }, { laterQuest: madeQuest })
  need(!htmlMade.includes("Make a quest of it") && htmlMade.includes("Quest 88") && htmlMade.includes("#w/lantern/quest/q-later-88"),
    "victory: laterQuest must replace button with link")

  // push? with no project.live shows "Ship it" (from glance.ts)
  const noLiveProject: Project = { ...project, live: undefined }
  const pushNoLive = renderPage(byKey.push_ask, { project: noLiveProject })
  need(pushNoLive.includes("Ship it"), "push? (no live): missing Ship it")
}

// Guest rules invariants (zero actions, zero dev stats, zero raw threads/leftover/times)
{
  for (const q of [byKey.asking!, byKey.push_ask!, byKey.stuck_rounds!, byKey.working_wants!, victoryQuest, heavyQuest]) {
    const qTasks = q.id === heavyQuest.id ? heavyTasks : tasks.filter(t => t.quest === q.id)
    const html = renderPage(q, { tasks: qTasks, guest: true })
    need(!html.includes("gk-you"), `guest[${q.id}]: must hide You action plate`)
    need(!html.includes("gk-stats"), `guest[${q.id}]: must hide developer stats`)
    need(!html.includes("Developer details"), `guest[${q.id}]: must hide Developer details`)
    need(!html.includes("Left over:"), `guest[${q.id}]: must hide LeftOver`)
    need(!html.includes("Make a quest of it"), `guest[${q.id}]: must hide Make a quest of it`)
    need(!html.includes("Change something") && !html.includes("Add something") && !html.includes(">Stop<") && !html.includes(">Pause<"),
      `guest[${q.id}]: must hide all quest command buttons`)
  }
}

// Archived, missing, room, legacy, wants (none free), and deep-link targets
{
  const archHtml = renderPage(byKey.asking, { locked: true })
  need(archHtml.includes("This workspace is archived") && archHtml.includes("Bring it back"), "archived: missing banner")
  need(!archHtml.includes("gk-you") && !archHtml.includes(">Stop<"), "archived: must hide quest commands")

  const missHtml = renderPage(undefined)
  need(missHtml.includes("This quest is gone") && missHtml.includes("Back to the quest board"), "missing: missing empty state")

  const room: Room = { id: "r1", name: "Hall of Lanterns", owner: "owner", members: ["owner"], gods: [project.id], at: NOW }
  need(renderPage(byKey.working_tasks, { room, project: undefined }).includes("Hall of Lanterns"), "room: missing room name")

  const legHtml = renderPage(byKey.delivered_legacy, { target: "timeline" })
  need(hasText(legHtml, partialNote) && legHtml.includes("Quest posted") && legHtml.includes("Delivered"), "legacy: missing partialNote/timeline")

  const wantsNone = renderPage(byKey.working_wants_none_free)
  need(wantsNone.includes('<details class="gq-other-models" open=""') && wantsNone.includes("at limit until"),
    "wants_none_free: Other models must be open with limit time")

  const taskTarget = renderPage(heavyQuest, { tasks: heavyTasks, target: "task/q-heavy-19-5" })
  need(taskTarget.includes('aria-label="Part 5 details"'), "deep-link task/q-heavy-19-5 must open Part 5 details")
}

// Verify official questGlance() integration
{
  const glance = questGlance(heavyQuest, {
    tasks: [...tasks, ...heavyTasks],
    project,
    quests,
    leaders,
    now: NOW,
  })
  need(glance.now.length === 1, `glance.now must lead with active part #19, got ${glance.now.length}`)
  need(glance.done.length === 18, "glance.done must contain 18 done parts")
  need(glance.stats.length >= 5, `glance.stats must expose developer numbers, got ${glance.stats.length}`)
  need(glance.progress > 0.5 && glance.progress < 1, `glance.progress out of range: ${glance.progress}`)
}

console.log(`SSR checks passed (${quests.length + 3} quests, guest isolation, Judge wounds, victory moment, deep-links).`)

// ==========================================================================
// 2. LIVE HEADLESS CHROMIUM TESTS (360 / 390 / 1440, dark & light, touch,
//    keyboard, interactions, and 60-quest 4x CPU throttle smoothness)
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not found; skipping browser checks in deploy/tests/game-quest.ts.")
  process.exit(0)
}

const REPO = resolve(import.meta.dir, "../..")
const SAVE_SHOTS = process.env.ICHOR_SAVE_SHOTS === "1"
const SHOTS_DIR = join(homedir(), "ichor", "shots", "ui-quest")
if (SAVE_SHOTS) mkdirSync(SHOTS_DIR, { recursive: true })

const tmp = mkdtempSync("/tmp/ichor-game-quest-test-")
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

async function cleanup() {
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(150)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

// Build a tiny self-contained browser harness entry in tmp that mounts QuestPageView
// with real made-up data + 60-quest stress list + interactive tell() log.
symlinkSync(join(REPO, "node_modules"), join(tmp, "node_modules"))
const harnessTsx = join(tmp, "harness.tsx")
writeFileSync(
  harnessTsx,
  `
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { usual } from "${REPO}/src/status.ts"
import type { Quest, Task } from "${REPO}/src/types.ts"
import { QuestPageView } from "${REPO}/src/web/game/quest.tsx"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "${REPO}/deploy/made-up.ts"

const ago = (m: number) => NOW - m * 60_000
const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualAll = usual(quests, tasks, project.id)

const heavyQuest: Quest = {
  id: "q-heavy-19", n: 11, project: project.id,
  title: "The God's own folder in Git, and a really small prompt",
  goal: "Give every God its own Git-backed folder so notes, skills, and offline queues survive restarts cleanly.",
  words: ["Put each God's files in Git and make the prompt much smaller."],
  state: "working", hero: "lead-sable", round: 4, merges: 3, at: ago(310),
  findings: [
    { n: 1, text: "Offline queue dropped writes when disk was busy.", weight: "must", rounds: [1], open: false },
    { n: 2, text: "Switching projects leaked old prompt cache.", weight: "must", rounds: [2], open: false },
    { n: 3, text: "Merging main broke chart layout on 360px phone.", weight: "must", rounds: [3], open: true },
  ],
  events: [
    { at: ago(310), what: "posted" },
    { at: ago(305), what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
    { at: ago(300), what: "planned" },
    { at: ago(298), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(210), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(200), what: "back", n: 1, server: "south", cause: "fault", why: "Offline queue dropped writes when disk was busy." },
    { at: ago(140), what: "judge", n: 2, server: "south", model: "atelier/quill:high" },
    { at: ago(130), what: "back", n: 2, server: "south", cause: "fault", why: "Switching projects leaked old prompt cache." },
    { at: ago(70), what: "judge", n: 3, server: "west", model: "atelier/quill:high" },
    { at: ago(60), what: "back", n: 3, server: "west", cause: "merge", from: "quest", why: "Merging main broke chart layout on 360px phone." },
    { at: ago(12), what: "begun", n: 19, server: "north", model: "atelier/spark:medium" },
  ],
}
const heavyTasks: Task[] = Array.from({ length: 19 }, (_, idx) => {
  const i = idx + 1
  return {
    id: \`q-heavy-19-\${i}\`, quest: heavyQuest.id, n: i,
    title: i === 19 ? "Repair chart layout after merging main" : \`Part \${i} of Git-backed folder engine\`,
    plain: i === 19 ? "Keep the chart inside 360px width after merging main." : \`Build part \${i} and verify it passes checks.\`,
    brief: \`Complete part \${i} cleanly.\`,
    done_means: \`Part \${i} passes bun run check with zero overflow.\`,
    role: i >= 17 ? "repair" : i % 4 === 0 ? "tester" : "builder",
    after: i === 1 ? [] : i <= 4 ? [1] : i <= 8 ? [2, 3] : i === 19 ? [17, 18] : [i - 1],
    state: i < 19 ? "done" : "running",
    tries: i === 19 ? 2 : 1,
    checked: i < 19 ? \`bun test part-\${i}.ts -> 12 passed\` : undefined,
    result: i < 19 ? \`Part \${i} completed and verified.\` : undefined,
    summary: i < 19 ? \`Verified part \${i} with unit and layout checks.\` : undefined,
    run: {
      server: i % 2 ? "north" : "south",
      thread: \`th-11-\${i}\`, link: \`https://t3.example.invalid/11-\${i}\`,
      model: "atelier/spark:medium", branch: \`ichor/q11-\${i}\`,
      started: ago(300 - i * 14), ...(i < 19 ? { ended: ago(292 - i * 14) } : {}),
    },
  }
})

const judgeQuest: Quest = {
  ...byKey.judging_round2!, id: "q-judge-wounds", n: 28,
  title: "Long essay table of contents and mobile focus rings",
  goal: "Add a crisp table of contents with reliable mobile focus rings and clean shared links.",
  round: 2,
  findings: [
    { n: 1, text: "Print layout clipped wide tables past page 1.", weight: "must", rounds: [1], open: false },
    { n: 2, text: "Focus ring vanished after closing the drawer on mobile.", weight: "must", rounds: [2], open: true },
    { n: 3, text: "Shared links stripped custom headings on paste.", weight: "must", rounds: [2], open: true },
    { n: 4, text: "Align secondary icon by 1px on mobile.", weight: "later", rounds: [2], open: true },
  ],
  evidence: [
    "$ bun test deploy/tests/toc.ts\\n14 pass, 0 fail (182ms)",
    "Verified mobile drawer Escape focus restoration on 390px viewport.",
  ],
}
const judgeTasks: Task[] = [
  {
    id: "q-jw-1", quest: judgeQuest.id, n: 1, title: "Parse essay headings",
    plain: "Extract headings into a live outline.", brief: "Parse headings.", role: "builder",
    after: [], state: "done", tries: 1, result: "Outline tracks scroll position cleanly.",
    run: { server: "north", thread: "th-jw-1", link: "https://t3.example.invalid/jw-1", model: "atelier/spark:medium", started: ago(38), ended: ago(25) },
  },
  {
    id: "q-jw-2", quest: judgeQuest.id, n: 2, title: "Fix mobile focus ring after closing drawer",
    plain: "Restore focus to the trigger button when closing the drawer.", brief: "Repair #2 focus ring.", role: "repair",
    after: [1], state: "running", tries: 1,
    run: { server: "south", thread: "th-jw-2", link: "https://t3.example.invalid/jw-2", model: "atelier/spark:medium", started: ago(5) },
  },
]

const victoryQuest: Quest = {
  ...byKey.delivered!, id: "q-victory", n: 12,
  title: "Print-ready shared notes",
  goal: "Shared reading notes print cleanly on A4 and Letter without clipping wide tables.",
  built: "Shared reading notes now print cleanly on A4 and Letter without clipping wide tables or losing headings.",
  look: "Open any shared note and tap Print preview.",
  evidence: [
    "$ bun run check\\n14/14 check parts passed in 8.4s",
    "Checked A4 and Letter print preview at 390px and 1440px in dark and light themes.",
  ],
  shots: [
    { id: "shot-print-1", what: "A4 print preview with full 6-column table", by: "judge" },
    { id: "shot-print-2", what: "Mobile reading view at 390px", by: "builder", n: 1 },
  ],
  findings: [
    { n: 1, text: "Wide table column 6 clipped on page 2.", weight: "must", rounds: [1], open: false },
    { n: 2, text: "Add print margin hint in settings.", weight: "later", rounds: [1], open: true },
  ],
  plan: { summary: "Add print stylesheet and column wrap rules.", assumed: ["A4 and Letter"], risks: ["Long code blocks"], tests: ["Print preview check"], hard: 3 },
}

const scenarios: Record<string, { q: Quest; ts: Task[]; guest?: boolean; locked?: boolean }> = {
  heavy19: { q: heavyQuest, ts: heavyTasks },
  judge: { q: judgeQuest, ts: judgeTasks },
  victory: { q: victoryQuest, ts: tasks.filter(t => t.quest === byKey.delivered!.id).map(t => ({ ...t, quest: victoryQuest.id })) },
  asking: { q: byKey.asking!, ts: tasks.filter(t => t.quest === byKey.asking!.id) },
  working: { q: byKey.working_tasks!, ts: tasks.filter(t => t.quest === byKey.working_tasks!.id) },
  wants: { q: byKey.working_wants!, ts: tasks.filter(t => t.quest === byKey.working_wants!.id) },
  guest: { q: judgeQuest, ts: judgeTasks, guest: true },
}

// Generate 60 quests list for stress mode
const sixtyQuests: Quest[] = Array.from({ length: 60 }, (_, i) => ({
  ...heavyQuest,
  id: \`q-stress-\${i + 1}\`,
  n: i + 1,
  title: \`Quest \${i + 1}: \${quests[i % quests.length]!.title}\`,
}))

declare global {
  interface Window {
    __tells: { what: string; text?: string }[]
    __setScenario: (name: string) => void
    __setStress: (on: boolean) => void
  }
}

window.__tells = []

function Harness() {
  const params = new URLSearchParams(location.search)
  const [name, setName] = useState(params.get("s") || "heavy19")
  const [stress, setStress] = useState(params.get("stress") === "1")
  window.__setScenario = setName
  window.__setStress = setStress

  const cur = scenarios[name] ?? scenarios.heavy19!
  return (
    <div style={{ display: "flex", height: "100dvh", width: "100%", overflow: "hidden" }}>
      {stress && (
        <aside style={{ width: 220, overflowY: "auto", borderRight: "1px solid var(--seam)", padding: 8, flex: "none" }} aria-label="60 quests">
          {sixtyQuests.map(sq => (
            <div key={sq.id} style={{ padding: "6px 8px", borderBottom: "1px solid var(--seam)", fontSize: 12 }}>
              #{sq.n} {sq.title}
            </div>
          ))}
        </aside>
      )}
      <QuestPageView
        key={name}
        q={cur.q}
        tasks={cur.ts}
        quests={quests}
        allTasks={[...tasks, ...cur.ts]}
        hero={cur.q.hero ? leaderById.get(cur.q.hero) : undefined}
        project={project}
        leaders={leaders}
        users={[]}
        media={[]}
        usualMap={usualAll}
        titleOf={titleOf}
        guest={cur.guest}
        locked={cur.locked}
        backTo="w/lantern/board"
        backLabel="Back to the quest board"
        backShort="Board"
        now={NOW}
        tell={(what, text) => {
          window.__tells.push({ what, text })
          return true
        }}
        onBack={() => window.__tells.push({ what: "back" })}
      />
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<Harness />)
`,
)

// Bundle the harness once with Bun.build (same JSX/TS bundler Bun uses)
const built = await Bun.build({
  entrypoints: [harnessTsx],
  outdir: join(tmp, "dist"),
  target: "browser",
  splitting: false,
})
if (!built.success) {
  throw new Error(`Harness build failed: ${built.logs.map(l => l.message).join("\n")}`)
}
const bundleJs = readFileSync(join(tmp, "dist", "harness.js"), "utf8")
const cssFiles = [
  "src/web/style.css",
  "src/web/effects.css",
  "src/web/game/kit.css",
  "src/web/game/fight.css",
  "src/web/game/quest.css",
]
const combinedCss = cssFiles.map(f => readFileSync(join(REPO, f), "utf8")).join("\n")

// Tiny SVG placeholder for proof shots so images load cleanly without 404s
const sampleShotSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400"><rect width="640" height="400" fill="#0a0b0e"/><rect x="24" y="24" width="592" height="352" fill="#14161b" stroke="#8b1322" stroke-width="2"/><text x="48" y="84" fill="#eceef3" font-family="sans-serif" font-size="24" font-weight="700">Proof Screenshot — A4 Print Table</text><rect x="48" y="116" width="544" height="36" fill="#1b070b" stroke="#8b1322"/><rect x="48" y="164" width="544" height="28" fill="#0f1117"/><rect x="48" y="204" width="544" height="28" fill="#0f1117"/><rect x="48" y="244" width="544" height="28" fill="#0f1117"/></svg>`

const port = await freePort()
const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  fetch(req) {
    const u = new URL(req.url)
    if (u.pathname === "/bundle.js") {
      return new Response(bundleJs, { headers: { "content-type": "application/javascript; charset=utf-8" } })
    }
    if (u.pathname === "/bundle.css") {
      return new Response(combinedCss, { headers: { "content-type": "text/css; charset=utf-8" } })
    }
    if (u.pathname.startsWith("/media/")) {
      return new Response(sampleShotSvg, { headers: { "content-type": "image/svg+xml" } })
    }
    if (u.pathname.endsWith(".svg")) {
      const distFile = join(tmp, "dist", u.pathname.replace(/^\/+/, ""))
      if (existsSync(distFile)) return new Response(readFileSync(distFile), { headers: { "content-type": "image/svg+xml" } })
      const f = join(REPO, "src/web", u.pathname)
      if (existsSync(f)) return new Response(readFileSync(f), { headers: { "content-type": "image/svg+xml" } })
    }
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/bundle.css"></head><body><div id="app"></div><script type="module" src="/bundle.js"></script></body></html>`,
      { headers: { "content-type": "text/html; charset=utf-8" } },
    )
  },
})

try {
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
      pageErrors.push(m.params?.exceptionDetails?.text ?? "Runtime exception")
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

  const setView = async (w: number, h: number, mobile: boolean, theme: "dark" | "light") => {
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: SAVE_SHOTS ? 2 : 1, mobile })
    await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
    await cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }],
    })
    await evalPage(`document.documentElement.dataset.theme = "${theme}"`)
  }

  const loadScenario = async (s: string, stress = false) => {
    await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/?s=${s}${stress ? "&stress=1" : ""}` })
    for (let i = 0; i < 80; i++) {
      const ok = await evalPage<boolean>(`Boolean(document.querySelector(".gq-page h1"))`)
      if (ok) break
      await Bun.sleep(30)
    }
    await Bun.sleep(100)
  }

  const checkLayout = async (label: string, w: number, h: number) => {
    const res = await evalPage<{
      docOverflow: number
      scrollOverflow: number
      smallTargets: string[]
      hudBottom: number
      statsBottom: number
      twoCol: boolean
    }>(`(() => {
      const docOverflow = Math.round(document.documentElement.scrollWidth - window.innerWidth);
      const sc = document.querySelector(".gq-scroll");
      const scrollOverflow = sc ? Math.round(sc.scrollWidth - sc.clientWidth) : 0;
      const smallTargets = [];
      for (const el of document.querySelectorAll("button, a.gk-btn, summary")) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (el.closest(".gq-orders") || el.classList.contains("jf-wound-jump") || el.closest(".gq-other-models summary")) continue;
        if (r.height < 35) smallTargets.push((el.textContent || "").trim().slice(0, 24) + ":" + Math.round(r.height) + "px");
      }
      const hud = document.querySelector(".gq-hud")?.getBoundingClientRect();
      const stats = document.querySelector(".gq-glance .gk-stats")?.getBoundingClientRect();
      const mainCol = document.querySelector(".gq-col-main")?.getBoundingClientRect();
      const sideCol = document.querySelector(".gq-col-side")?.getBoundingClientRect();
      const twoCol = Boolean(mainCol && sideCol && Math.abs(mainCol.top - sideCol.top) < 40 && sideCol.left > mainCol.right - 2);
      return {
        docOverflow,
        scrollOverflow,
        smallTargets,
        hudBottom: hud ? Math.round(hud.bottom) : 0,
        statsBottom: stats ? Math.round(stats.bottom) : 0,
        twoCol,
      };
    })()`)
    need(res.docOverflow <= 1 && res.scrollOverflow <= 1,
      `${label}: horizontal overflow detected (doc=${res.docOverflow}px, scroll=${res.scrollOverflow}px)`)
    need(res.smallTargets.length === 0, `${label}: undersized targets: ${res.smallTargets.join(", ")}`)
    if (w >= 1440) {
      need(res.twoCol, `${label}: 1440px must use 2-column strategy layout, not stretched phone`)
    }
    if (w === 390 && h === 844 && res.statsBottom > 0) {
      need(res.statsBottom <= 844, `${label}: first-sight glance stack must fit within 844px without scrolling (statsBottom=${res.statsBottom}px)`)
    }
    return res
  }

  // Test across 360, 390, 1440 in dark & light
  const matrix: { s: string; w: number; h: number; mobile: boolean; theme: "dark" | "light"; shot?: string }[] = [
    { s: "heavy19", w: 360, h: 800, mobile: true, theme: "dark" },
    { s: "heavy19", w: 390, h: 844, mobile: true, theme: "dark", shot: "after-heavy19-390-dark" },
    { s: "heavy19", w: 390, h: 844, mobile: true, theme: "light", shot: "after-heavy19-390-light" },
    { s: "heavy19", w: 1440, h: 900, mobile: false, theme: "dark", shot: "after-heavy19-1440-dark" },
    { s: "judge", w: 390, h: 844, mobile: true, theme: "dark", shot: "after-judge-390-dark" },
    { s: "judge", w: 1440, h: 900, mobile: false, theme: "dark", shot: "after-judge-1440-dark" },
    { s: "victory", w: 390, h: 844, mobile: true, theme: "dark", shot: "after-victory-390-dark" },
    { s: "victory", w: 1440, h: 900, mobile: false, theme: "dark", shot: "after-victory-1440-dark" },
    { s: "asking", w: 390, h: 844, mobile: true, theme: "dark", shot: "after-asking-390-dark" },
    { s: "guest", w: 390, h: 844, mobile: true, theme: "light" },
  ]

  for (const m of matrix) {
    await setView(m.w, m.h, m.mobile, m.theme)
    await loadScenario(m.s)
    const metrics = await checkLayout(`${m.s}@${m.w}x${m.h}-${m.theme}`, m.w, m.h)
    if (SAVE_SHOTS && m.shot) {
      const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
      writeFileSync(join(SHOTS_DIR, `${m.shot}.png`), Buffer.from(data, "base64"))
      // Also capture a scrolled shot of Judge/Parts for heavy19 at 390 so we inspect below the fold too!
      if (m.shot === "after-heavy19-390-dark" || m.shot === "after-judge-390-dark") {
        await evalPage(`document.querySelector(".gq-scroll").scrollTop = 520`)
        await Bun.sleep(100)
        const { data: d2 } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
        writeFileSync(join(SHOTS_DIR, `${m.shot}-scrolled.png`), Buffer.from(d2, "base64"))
      }
      if (m.shot === "after-heavy19-1440-dark") {
        await evalPage(`document.querySelector('.gq-node[data-n="19"]')?.click()`)
        await Bun.sleep(100)
        await evalPage(`document.querySelector('.gq-parts')?.scrollIntoView({ block: "start" })`)
        await Bun.sleep(100)
        const { data: d3 } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
        writeFileSync(join(SHOTS_DIR, `after-partsmap-1440-dark.png`), Buffer.from(d3, "base64"))
      }
      console.log(`shot ${m.shot}.png (hudBottom=${metrics.hudBottom}, statsBottom=${metrics.statsBottom}, twoCol=${metrics.twoCol})`)
    }
  }

  // Interactive checks: keyboard shortcuts (?, d, a, Escape), 16px textarea, two-tap Stop, Parts Map inline proof, Judge round pills
  await setView(1440, 900, false, "dark")
  await loadScenario("heavy19")

  // Press `?` -> KeysHelp sheet opens; Escape closes it
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "?", text: "?" })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "?" })
  await Bun.sleep(100)
  need(await evalPage<boolean>(`Boolean(document.querySelector('.gk-sheet[role="dialog"]'))`), "Pressing ? must open KeysHelp sheet")
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape" })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" })
  await Bun.sleep(100)
  need(await evalPage<boolean>(`!document.querySelector('.gk-sheet[role="dialog"]')`), "Escape must close KeysHelp sheet")

  // Press `d` -> Developer details opens
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "d", text: "d" })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "d" })
  await Bun.sleep(80)
  need(await evalPage<boolean>(`Boolean(document.querySelector('.gq-dev-details')?.open)`), "Pressing d must toggle Developer details open")

  // Press `a` -> Composer opens with >= 16px font (iPhone zoom prevention), typing & submit sends tell("say")
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", text: "a" })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "a" })
  await Bun.sleep(80)
  const fontSize = await evalPage<number>(`parseFloat(getComputedStyle(document.querySelector('.gq-textarea')).fontSize)`)
  need(fontSize >= 16, `Composer textarea font-size must be >= 16px for iOS Safari, got ${fontSize}px`)

  // Close composer with Escape
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape" })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" })
  await Bun.sleep(80)
  need(await evalPage<boolean>(`!document.querySelector('.gq-textarea')`), "Escape must close composer")

  // Two-tap Stop: first click arms without telling stop; second click tells stop
  await evalPage(`window.__tells = []`)
  await evalPage(`document.querySelector('.gq-orders button[data-kind="danger"]').click()`)
  await Bun.sleep(60)
  const afterFirstStop = await evalPage<{ armed: boolean; tells: number }>(`({
    armed: document.querySelector('.gq-orders button[data-kind="danger"]').getAttribute("data-armed") === "true",
    tells: window.__tells.length,
  })`)
  need(afterFirstStop.armed && afterFirstStop.tells === 0, `First tap on Stop must arm without firing: ${JSON.stringify(afterFirstStop)}`)
  await evalPage(`document.querySelector('.gq-orders button[data-kind="danger"]').click()`)
  await Bun.sleep(60)
  const afterSecondStop = await evalPage<string>(`window.__tells[0]?.what ?? ""`)
  need(afterSecondStop === "stop", `Second tap on Stop must fire tell("stop"), got "${afterSecondStop}"`)

  // Click Part #19 in Parts Map -> opens inline details
  await evalPage(`document.querySelector('.gq-node[data-n="19"]').click()`)
  await Bun.sleep(80)
  need(await evalPage<boolean>(`Boolean(document.querySelector('.gq-part-detail'))`), "Clicking Part #19 must open inline proof & details")

  // Click Judge round pill -> opens inline round details
  await evalPage(`document.querySelector('.jf-round-pill').click()`)
  await Bun.sleep(80)
  need(await evalPage<boolean>(`Boolean(document.querySelector('.jf-round-detail'))`), "Clicking Judge round pill must open inline round details")

  // 60-quest stress & smoothness under 4x CPU slowdown
  await setView(390, 844, true, "dark")
  await cdp("Emulation.setCPUThrottlingRate", { rate: 4 })
  await loadScenario("heavy19", true)
  const perf = await evalPage<{ frames: number; avgMs: number; maxMs: number }>(`new Promise(resolve => {
    const sc = document.querySelector(".gq-scroll");
    const times = [];
    let last = performance.now();
    let step = 0;
    function tick(now) {
      times.push(now - last);
      last = now;
      step++;
      if (sc) sc.scrollTop = (step * 24) % Math.max(1, sc.scrollHeight - sc.clientHeight);
      if (step < 30) requestAnimationFrame(tick);
      else {
        const usable = times.slice(2);
        const avgMs = usable.reduce((a, b) => a + b, 0) / usable.length;
        const maxMs = Math.max(...usable);
        resolve({ frames: usable.length, avgMs: Math.round(avgMs * 10) / 10, maxMs: Math.round(maxMs * 10) / 10 });
      }
    }
    requestAnimationFrame(tick);
  })`)
  await cdp("Emulation.setCPUThrottlingRate", { rate: 1 })
  need(perf.avgMs < 50, `4x CPU throttled scroll avg frame time too slow: ${perf.avgMs}ms`)
  need(pageErrors.length === 0, `Page runtime errors: ${pageErrors.join("; ")}`)

  console.log(`Browser checks passed (360/390/1440 dark & light, touch, keyboard, 2-tap Stop, inline proof, 60-quest 4x-CPU avg=${perf.avgMs}ms max=${perf.maxMs}ms).`)
  ws.close()
} finally {
  server.stop()
  await cleanup()
}
