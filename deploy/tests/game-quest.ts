/**
 * SSR + headless Chromium verification for the Game Quest Page & Judge's Fight (Round 2):
 *   src/web/game/quest.tsx, quest.css, fight.tsx, fight.css
 *
 * Covers:
 * 1. Every quest state in deploy/made-up.ts + heavy 19-task round-4 + 3-parallel + Judge round-2 + Victory
 * 2. Zero repetition (no "Judge Judge", no "P5m B4h58m", no 8 shouty stat boxes, single ETA)
 * 3. Zero T3 Code "Thread" links; repairs in arterial red with stitch mark (never gold)
 * 4. Victory mode: lit arterial red (never green; green ONLY on passed proof), quest sigil lit up,
 *    one sentence of what is new, big "Try it", inline proof, small beaten Judge, everything else folded
 * 5. First sight at 390x844 without scrolling + Judge stage <= 1/3 viewport height on phone
 * 6. 1440px decision and evidence layout
 * 7. Guest isolation, keyboard shortcuts (?, d, p, a, Escape), two-tap quiet Stop, inline proof & lightbox
 * 8. 60-quest stress & frame-rate measurement under 4x CPU throttle
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { partialNote, say, usual } from "../../src/status.ts"
import type { Project, Quest, Task } from "../../src/types.ts"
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

// Heavy 19-task round-4 quest (like Q11 in /tmp/qp11-phone.png)
const heavyQuest: Quest = {
  id: "q-heavy-19",
  n: 11,
  project: project.id,
  title: "The God's own folder in Git, and a really small prompt",
  goal: "Keep each workspace's notes and skills in its own folder so nothing is lost on restart.",
  words: ["Put each God's files in Git and make the prompt much smaller."],
  state: "working",
  hero: "lead-sable",
  round: 4,
  merges: 3,
  at: ago(310),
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
    title: i === 19 ? "Repair chart layout after merging main" : `Part ${i} of workspace folder engine`,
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

// Three at work side by side (for the 7-state stranger test)
const threeQuest: Quest = {
  id: "q-three-parallel",
  n: 14,
  project: project.id,
  title: "Weekly reading chart with keyboard and streak",
  goal: "See your seven-day reading chart with streak counter and arrow-key navigation.",
  state: "working",
  hero: "lead-sable",
  round: 1,
  at: ago(32),
  events: [
    { at: ago(32), what: "posted" },
    { at: ago(31), what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
    { at: ago(26), what: "planned" },
    { at: ago(25), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(18), what: "done", n: 1, server: "north" },
    { at: ago(16), what: "begun", n: 2, server: "north", model: "atelier/spark:medium" },
    { at: ago(15), what: "begun", n: 3, server: "south", model: "atelier/spark:medium" },
    { at: ago(12), what: "begun", n: 4, server: "west", model: "atelier/spark:medium" },
  ],
}
const threeTasks: Task[] = [
  { id: "q-3-1", quest: threeQuest.id, n: 1, title: "Compute weekly totals", plain: "Sum daily reading minutes.", brief: "Totals.", role: "scout", after: [], state: "done", tries: 1, result: "Weekly totals ready.", run: { server: "north", thread: "th-3-1", link: "", model: "atelier/spark:medium", started: ago(25), ended: ago(18) } },
  { id: "q-3-2", quest: threeQuest.id, n: 2, title: "Draw seven-day bar chart", plain: "Render the seven-day bar chart in light and dark.", brief: "Chart.", role: "builder", after: [1], state: "running", tries: 1, run: { server: "north", thread: "th-3-2", link: "", model: "atelier/spark:medium", started: ago(16) } },
  { id: "q-3-3", quest: threeQuest.id, n: 3, title: "Add streak badge", plain: "Show the current reading streak above the chart.", brief: "Streak.", role: "builder", after: [1], state: "running", tries: 1, run: { server: "south", thread: "th-3-3", link: "", model: "atelier/spark:medium", started: ago(15) } },
  { id: "q-3-4", quest: threeQuest.id, n: 4, title: "Wire keyboard arrow keys", plain: "Step across days using left and right arrow keys.", brief: "Keys.", role: "tester", after: [1], state: "running", tries: 1, run: { server: "west", thread: "th-3-4", link: "", model: "atelier/spark:medium", started: ago(12) } },
  { id: "q-3-5", quest: threeQuest.id, n: 5, title: "Check phone layout", plain: "Verify zero sideways scroll at 360px and 390px.", brief: "Phone.", role: "tester", after: [2, 3, 4], state: "waiting", tries: 0 },
]

// Judge Round 2 with 3 wounds (healed, repairing, open) + proof
const judgeFightQuest: Quest = {
  ...byKey.judging_round2!,
  id: "q-judge-wounds",
  n: 28,
  title: "Long essay table of contents and mobile focus rings",
  goal: "Navigate long essays with a floating outline that keeps focus rings intact on mobile.",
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

// Live Victory quest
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
const victoryTasks: Task[] = tasks
  .filter(t => t.quest === byKey.delivered!.id)
  .map(t => ({ ...t, quest: victoryQuest.id }))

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
// 1. PURE & SSR CHECKS (all states, zero repetition, zero T3 links, Victory, guest)
// ==========================================================================

for (const q of quests) {
  const qTasks = tasks.filter(t => t.quest === q.id)
  const html = renderPage(q)
  const tag = `game-quest[${q.id}]`

  need(hasText(html, q.title), `${tag}: missing title`)
  need(html.includes(`#${q.n}`), `${tag}: missing #${q.n}`)
  need(html.includes(`data-quest="${q.id}"`), `${tag}: missing data-quest anchor`)
  need(html.includes("face"), `${tag}: missing .face effect anchor`)
  need(html.includes('data-way=""'), `${tag}: missing data-way anchor`)

  // Zero T3 Code "Thread" links anywhere on the page!
  need(!html.includes("https://t3.example.invalid/"), `${tag}: must not render external T3 Code links`)
  // No 8-box shouty stats grid!
  need(!html.includes('class="gk-stats"'), `${tag}: must use quiet frameless developer line, not boxed gk-stats`)
  // No "Judge Judge" or "Angel Angel" repetition, and no visible "Judge" word in UI chrome!
  need(!/>(?:Judge|Angel)<\/span><span[^>]*>(?:judge|angel)<\/span>/i.test(html), `${tag}: must never repeat Angel/Judge`)
  need(!html.includes("The Judge") && !html.includes("Judge, round"), `${tag}: visible text must say Angel, not Judge`)
  // No "P5m B4h58m" letter-soup!
  need(!/\bP\d+m\s+B\d+/.test(html), `${tag}: must not show P5m B4h58m letter soup`)

  for (const anchor of ['class="gq-orders-wrap"', 'data-target="asked"', 'data-target="plan"', 'data-target="details"']) {
    need(html.indexOf(anchor) === html.lastIndexOf(anchor), `${tag}: duplicate ${anchor} across layouts`)
  }

  // Action inventory
  const st = say(q, qTasks, { ask: true, live: project.live, title: titleOf, now: NOW })
  const gl = questGlance(q, { tasks, project, quests, leaders, now: NOW })
  if (gl.you?.moves.length) {
    for (const mv of gl.you.moves) {
      need(hasText(html, mv.say), `${tag}: missing move "${mv.say}"`)
    }
  } else if (st.act) {
    need(hasText(html, st.act.label), `${tag}: missing action "${st.act.label}"`)
  }
}

// A question can offer a guarded rejection. Keep only one of those for the whole quest.
{
  const q = byKey.question_choices!
  const first = q.questions![0]!
  for (const state of ["planning", "working", "asking"] as const) {
    const html = renderPage({ ...q, state, questions: [first, { ...first, id: "second-question", n: 2 }] })
    need((html.match(/>Reject quest</g) ?? []).length === 1, `${state}: one Reject quest for multiple open questions`)
    need(!html.includes(`href="#w/${q.project}/quest/${q.id}"`), `${state}: a question must not link back to the page already open`)
  }
  const timeline = renderPage(byKey.working_tasks!, { target: "timeline" })
  need(timeline.includes('class="gq-timeline"') && !timeline.includes('class="gq-recent"'),
    "Opening the full timeline must replace the recent events preview")
  const restricted = renderPage({ ...q, may: [] })
  need(!restricted.includes("Add something") && !restricted.includes("Reject quest"), "restricted: no note or rejection without permission")
}

// Heavy 19-task round-4 quest: unified head, quiet dev line, red-with-stitch repair, folded done
{
  const html = renderPage(heavyQuest, { tasks: heavyTasks, allTasks: [...tasks, ...heavyTasks] })
  need(html.includes("Round 4") && html.includes("18 of 19 parts"), "heavy19: quiet dev line must show Round 4 and 18 of 19 parts")
  need(html.includes("jf-stitch-icon"), "heavy19: repair must carry red-with-stitch icon")
  need(html.includes("earlier done") && html.includes("folded"), "heavy19: earlier done stages must fold in Parts Map")
  need(html.includes("gq-stop-quiet"), "heavy19: Stop must be quiet at rest")
  need(!html.includes('<button type="button" class="gq-dev-strip"') && html.includes('class="gq-dev-strip"'),
    "heavy19: telemetry belongs to the Developer details disclosure")
  need(shouldShowJudgeFight(heavyQuest), "heavy19: JudgeFight must show")
  const wounds = buildWounds(heavyQuest, heavyTasks)
  need(wounds.filter(w => w.state === "healed").length === 2 && wounds.filter(w => w.state === "repairing").length === 1, "heavy19: wounds mismatch")
}

// Judge Fight & wounds: Boss Judge SVG + scales + round faces
{
  const rounds = extractJudgeRounds(judgeFightQuest)
  need(rounds.length === 2, `judgeFight: expected 2 rounds, got ${rounds.length}`)
  const html = renderPage(judgeFightQuest, { tasks: judgeFightTasks })
  need(html.includes("jf-boss-figure") && html.includes("jf-scale-rig") && html.includes("jf-wounded-sigil"),
    "judgeFight: must render real Boss Judge with quest sigil in scales")
  need(html.includes("jf-round-face"), "judgeFight: rounds must render as Judge faces row")
  need(html.includes("Being repaired") && html.includes("Healed") && html.includes("Open"), "judgeFight: missing wound badges")
  need(!html.includes("https://t3.example.invalid/"), "judgeFight: zero T3 Code links")
}

// Victory / live moment: lit red, quest sigil large, small beaten Judge, Try it, green ONLY on passed proof
{
  const target = liveTryTarget(victoryQuest, project)
  need(target.url === "https://lantern.example.invalid" && target.host === "lantern.example.invalid",
    `victory: unexpected liveTryTarget ${JSON.stringify(target)}`)
  const html = renderPage(victoryQuest, { tasks: victoryTasks })
  need(html.includes('aria-label="Quest progress"') && html.includes('aria-valuenow="100"'), "victory: missing completed journey")
  const limited = renderPage({ ...victoryQuest, events: [
    { what: "posted", at: NOW - 4_000 },
    { what: "passed", at: NOW - 3_000, n: 2, why: "hidden review detail" },
    { what: "pushing", at: NOW - 2_000 },
    { what: "delivered", at: NOW - 1_000 },
  ] }, { tasks: victoryTasks, project: { ...project, live: undefined } })
  const recent = limited.match(/<ol class="gq-recent"[^>]*>(.*?)<\/ol>/s)?.[1] ?? ""
  const milestones = Array.from(recent.matchAll(/<li>(.*?)<\/li>/gs), row => row[1]?.match(/<span>(.*?)<\/span>/s)?.[1])
  need(milestones.length === 3 && milestones[0] === "Delivered" && milestones[1] === "Publishing update"
    && milestones[2] === "The Angel passed it, round 2" && !recent.includes("Quest posted") && !recent.includes("hidden review detail"),
    `victory: expected the last three milestones, newest first, got ${JSON.stringify(milestones)}`)
  need(limited.includes(">Ship</span>") && !limited.includes(">Live</span>"), "delivery without a live address must not claim to be live")
  const delivered = renderPage({ ...victoryQuest, liveProof: undefined }, { tasks: victoryTasks })
  need(delivered.includes('aria-label="Quest delivered"') && delivered.includes(">Ship</span>") && !delivered.includes(">Live</span>"),
    "A configured address alone must not mark a completed quest as Live")
  need(html.includes("jf-victory-hero") && html.includes('data-live="true"'), "victory: must render lit VictoryHero")
  need(html.includes("The Angel passed it"), "victory: must show The Angel passed it (bows, not broken)")
  need(html.includes("Try it") && html.includes("lantern.example.invalid"), "victory: missing Try it with live host")
  // Green is for what Ichor ran itself: the Angel's words alone are never green.
  need(!html.includes("jf-proof-ok"), "victory: nothing proven by Ichor, so no green check mark")
  const provenHtml = renderPage({ ...victoryQuest, proofs: byKey.proof_all!.proofs, asked: byKey.proof_all!.asked }, { tasks: victoryTasks })
  need(provenHtml.includes("jf-proof-ok"), "victory: passed proof must carry green check mark")
  need(html.includes("Parts, plan &amp; history"), "victory: everything else must be folded")
  need(html.includes("Make a quest of it"), "victory: open later finding must show Make a quest of it")

  const madeQuest: Quest = { ...byKey.posted!, id: "q-later-88", n: 88, title: "Follow up" }
  const htmlMade = renderPage({ ...victoryQuest, laterQuest: 88 }, { tasks: victoryTasks, laterQuest: madeQuest })
  need(!htmlMade.includes("Make a quest of it") && htmlMade.includes("Quest 88") && htmlMade.includes("#w/lantern/quest/q-later-88"),
    "victory: laterQuest must replace button with link")

  const noLiveProject: Project = { ...project, live: undefined }
  const pushAskHtml = renderPage(byKey.push_ask, { project: noLiveProject })
  need(pushAskHtml.includes("Update repository") && !pushAskHtml.includes("Go live") && pushAskHtml.includes("The Angel passed it"), "Without a live address the Angel-approved action must only update the repository")

  const failed = tasks.find(t => t.quest === byKey.proof_failed!.id)!.proofs
  for (const [q, connected, warning] of [
    [{ ...byKey.push_ask!, proofs: failed }, true, "A check failed."],
    [byKey.push_ask!, false, "Reconnect for the latest update."],
  ] as const) {
    const page = renderPage(q, { connected })
    const proof = renderPage(q, { connected, target: "proof" })
    need(page.includes(warning) && page.indexOf(warning) < page.indexOf('data-golive-card="true"'),
      `${warning} must be above release approval`)
    need(!page.includes("Ready for live") && !page.includes("goes live when you approve") && !proof.includes("Ready for live"),
      `${warning} must not be paired with a ready-to-release message`)
  }
}

// Guest isolation
{
  for (const q of [byKey.asking!, byKey.push_ask!, byKey.stuck_rounds!, byKey.working_wants!, victoryQuest, heavyQuest]) {
    const qTasks = q.id === heavyQuest.id ? heavyTasks : q.id === victoryQuest.id ? victoryTasks : tasks.filter(t => t.quest === q.id)
    const html = renderPage(q, { tasks: qTasks, guest: true })
    need(!html.includes("gk-you"), `guest[${q.id}]: must hide You action plate`)
    need(!html.includes("gq-recent"), "guest must not receive the private activity excerpt")
    need(!html.includes("gq-dev-strip"), `guest[${q.id}]: must hide developer strip`)
    need(!html.includes("Developer details"), `guest[${q.id}]: must hide Developer details`)
    need(!html.includes("Left over"), `guest[${q.id}]: must hide LeftOver`)
    need(!html.includes("Make a quest of it"), `guest[${q.id}]: must hide Make a quest of it`)
    need(!html.includes("Change something") && !html.includes("Add something") && !html.includes("gq-stop-quiet"),
      `guest[${q.id}]: must hide all quest command buttons`)
  }
}

// Archived, missing, legacy, wants, deep-link
{
  const archHtml = renderPage(byKey.asking, { locked: true })
  need(archHtml.includes("This workspace is archived") && archHtml.includes("Bring it back"), "archived: missing banner")
  need(!archHtml.includes("gk-you") && !archHtml.includes("gq-stop-quiet"), "archived: must hide quest commands")

  const missHtml = renderPage(undefined)
  need(missHtml.includes("This quest is gone") && missHtml.includes("Back to the quest board"), "missing: missing empty state")


  const legHtml = renderPage(byKey.delivered_legacy, { target: "timeline" })
  need(hasText(legHtml, partialNote) && legHtml.includes("Quest posted") && legHtml.includes("Delivered"), "legacy: missing partialNote/timeline")

  const wantsNone = renderPage(byKey.working_wants_none_free)
  need(wantsNone.includes("mp-limit-primary") && wantsNone.includes("Other models"),
    "wants_none_free: Other models selector must be the prominent control")

  const taskTarget = renderPage(heavyQuest, { tasks: heavyTasks, target: "task/q-heavy-19-5" })
  need(taskTarget.includes('aria-label="Part 5 details"'), "deep-link task/q-heavy-19-5 must open Part 5 details")

  // Addition status lines below buttons: open -> sorting now with words; next quest -> link; steered into same quest -> gone; guest -> hidden.
  const nextQuestObj: Quest = { ...byKey.posted!, id: "q-next-91", n: 91, title: "Webhook retry dashboard" }
  const addMsgs = [
    { id: "m-add-open", project: project.id, from: "you" as const, text: "Also add Slack alerts for overdue invoices", about: byKey.working_tasks!.id, note: "open" as const, at: NOW - 2_000 },
    { id: "m-add-next", project: project.id, from: "you" as const, text: "Add webhook retry dashboard", about: byKey.working_tasks!.id, note: "done" as const, became: { kind: "quest" as const, quest: nextQuestObj.id }, quest: nextQuestObj.id, at: NOW - 1_000 },
    { id: "m-add-same", project: project.id, from: "you" as const, text: "Use UTF-8 BOM in CSV", about: byKey.working_tasks!.id, note: "done" as const, became: { kind: "steer" as const, quest: byKey.working_tasks!.id }, quest: byKey.working_tasks!.id, at: NOW - 500 },
  ]
  const addHtml = renderPage(byKey.working_tasks, { quests: [...quests, nextQuestObj], messages: addMsgs })
  need(addHtml.includes("Addition arrived, sorting now:") && addHtml.includes("Also add Slack alerts for overdue invoices"),
    "quest page must show plain sorting line with words for open addition")
  need(addHtml.includes("Became next quest #91: Webhook retry dashboard") && addHtml.includes(`#w/${project.id}/quest/${nextQuestObj.id}`),
    "quest page must link to the next quest when addition became one")
  need(!addHtml.includes("Use UTF-8 BOM in CSV"),
    "quest page must hide addition line once words went into this quest")
  const guestAddHtml = renderPage(byKey.working_tasks, { quests: [...quests, nextQuestObj], messages: addMsgs, guest: true })
  need(!guestAddHtml.includes("gq-additions") && !guestAddHtml.includes("sorting now"),
    "guest view must not show owner addition sorting lines")

  // What is said on the Go live card goes through the God too, and has its one line there.
  const goLiveAddHtml = renderPage(byKey.push_ask, { messages: [{ id: "m-golive", project: project.id, from: "you" as const, text: "Make the export button red", about: byKey.push_ask!.id, note: "open" as const, at: NOW - 1_000 }] })
  need(goLiveAddHtml.includes('data-golive-card="true"') && (goLiveAddHtml.match(/Addition arrived, sorting now:/g) ?? []).length === 1 && goLiveAddHtml.includes("Make the export button red"),
    `the page of a quest that waits for Go live must show exactly one line for an addition: ${goLiveAddHtml.includes("data-golive-card=\"true\"")} ${(goLiveAddHtml.match(/Addition arrived, sorting now:/g) ?? []).length}`)

  // Victory mode (isLive early return without QuestOrders) renders additions exactly once.
  const victoryAddMsgs = [
    { id: "m-vic-next", project: project.id, from: "you" as const, text: "Add webhook retry dashboard", about: victoryQuest.id, note: "done" as const, became: { kind: "quest" as const, quest: nextQuestObj.id }, quest: nextQuestObj.id, at: NOW - 1_000 },
  ]
  const victoryAddHtml = renderPage(victoryQuest, { tasks: victoryTasks, quests: [...quests, nextQuestObj], messages: victoryAddMsgs })
  need((victoryAddHtml.match(/class="gq-additions"/g) ?? []).length === 1,
    "victory mode must render gq-additions exactly once (no QuestOrders duplicate)")
  need(victoryAddHtml.includes("Became next quest #91: Webhook retry dashboard"),
    "victory mode must link to the next quest made from an addition")
}

const LONG_PRIORITY_REASON = "Blocks tomorrow's customer release across phone and desktop sign-in flows until the shared session queue clears after tonight's deployment check."
const UPDATED_PRIORITY_REASON = "Owner escalated after confirming the login retry banner blocks release."
const PRIVATE_PRIORITY_REASON = "Private owner billing escalation reason that must never appear to members or guests."

const priorityWaitQuest: Quest = {
  ...byKey.working_behind!,
  id: "q-priority-wait",
  n: 41,
  priority: "high",
  priorityReason: LONG_PRIORITY_REASON,
  first: undefined,
}
const priorityWaitTasks: Task[] = tasks
  .filter(t => t.quest === byKey.working_behind!.id)
  .map(t => ({ ...t, quest: priorityWaitQuest.id }))

const priorityDefaultQuest: Quest = {
  ...byKey.working_behind!,
  id: "q-priority-default",
  n: 42,
  priority: undefined,
  priorityReason: undefined,
  first: undefined,
}
const priorityDefaultTasks: Task[] = tasks
  .filter(t => t.quest === byKey.working_behind!.id)
  .map(t => ({ ...t, quest: priorityDefaultQuest.id }))

const priorityDeliveredQuest: Quest = {
  ...victoryQuest,
  id: "q-priority-delivered",
  n: 43,
  priority: "critical",
  priorityReason: "Security fix shipped ahead of older queued work.",
}
const priorityDeliveredTasks: Task[] = victoryTasks.map(t => ({ ...t, quest: priorityDeliveredQuest.id }))

const priorityRestrictedQuest: Quest = {
  ...priorityWaitQuest,
  id: "q-priority-restricted",
  n: 44,
  priority: "high",
  priorityReason: PRIVATE_PRIORITY_REASON,
}
const priorityRestrictedMemberQuest: Quest = {
  ...priorityRestrictedQuest,
  id: "q-priority-member",
  n: 45,
  may: [],
}

// Priority display: four levels, legacy default, long wrapping reason, delivered view, and restricted isolation
{
  const defaultHtml = renderPage(priorityDefaultQuest, { tasks: priorityDefaultTasks })
  need(defaultHtml.includes('data-priority="normal"') && hasText(defaultHtml, "Normal")
    && hasText(defaultHtml, "Default priority. Starts after higher-priority quests, ordered by age."),
    "priority default: legacy owner quest must show Normal with plain default explanation")

  const waitHtml = renderPage(priorityWaitQuest, { tasks: priorityWaitTasks })
  need(waitHtml.includes('data-priority="high"') && hasText(waitHtml, "High") && hasText(waitHtml, LONG_PRIORITY_REASON),
    "priority wait: active quest heading must show High and full long reason")
  need(hasText(waitHtml, "This one first"),
    "priority wait: This one first button must remain separate and reachable")

  for (const [level, label] of [["critical", "Critical"], ["high", "High"], ["normal", "Normal"], ["low", "Low"]] as const) {
    const levelReason = `Reason for ${label} level`
    const html = renderPage({ ...priorityWaitQuest, priority: level, priorityReason: levelReason }, { tasks: priorityWaitTasks })
    need(html.includes(`data-priority="${level}"`) && html.includes(`aria-label="Priority: ${label}"`) && hasText(html, label) && hasText(html, levelReason),
      `priority[${level}]: must render accessible label and reason`)
  }

  const deliveredHtml = renderPage(priorityDeliveredQuest, { tasks: priorityDeliveredTasks })
  need(deliveredHtml.includes('data-priority="critical"') && hasText(deliveredHtml, "Critical")
    && hasText(deliveredHtml, "Security fix shipped ahead of older queued work."),
    "priority delivered: delivered quest view must show priority level and reason")

  const legacyDeliveredHtml = renderPage({ ...victoryQuest, priority: undefined, priorityReason: undefined }, { tasks: victoryTasks })
  need(legacyDeliveredHtml.includes('data-priority="normal"') && hasText(legacyDeliveredHtml, "Normal")
    && hasText(legacyDeliveredHtml, "Default priority."),
    "priority delivered legacy: delivered legacy owner quest must show Normal with default explanation")

  const guestRestrictedHtml = renderPage(priorityRestrictedQuest, { tasks: priorityWaitTasks, guest: true })
  need(!guestRestrictedHtml.includes("gq-priority") && !guestRestrictedHtml.includes(PRIVATE_PRIORITY_REASON) && !guestRestrictedHtml.includes("Default priority."),
    "priority guest: restricted guest view must hide priority reason and never invent a default")

  const memberRestrictedHtml = renderPage(priorityRestrictedMemberQuest, { tasks: priorityWaitTasks })
  need(!memberRestrictedHtml.includes("gq-priority") && !memberRestrictedHtml.includes(PRIVATE_PRIORITY_REASON) && !memberRestrictedHtml.includes("Default priority."),
    "priority member: member-projected quest with may must hide priority reason and never invent a default")

  const memberRedactedDefaultHtml = renderPage({ ...priorityDefaultQuest, id: "q-priority-member-redacted", may: [] }, { tasks: priorityDefaultTasks })
  need(!memberRedactedDefaultHtml.includes("gq-priority") && !memberRedactedDefaultHtml.includes("Default priority."),
    "priority member redacted: redacted record without priority must not invent a Normal default")
}

console.log(`SSR checks passed (${quests.length + 4} quests, zero repetition, zero T3 links, red-stitch repairs, Victory red-lit, guest isolation, priority & privacy).`)

// ==========================================================================
// 2. LIVE HEADLESS CHROMIUM CHECKS & ROUND 2 SCREENSHOTS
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

const heavyQuest: Quest = ${JSON.stringify(heavyQuest)}
const heavyTasks: Task[] = ${JSON.stringify(heavyTasks)}
const threeQuest: Quest = ${JSON.stringify(threeQuest)}
const threeTasks: Task[] = ${JSON.stringify(threeTasks)}
const judgeQuest: Quest = ${JSON.stringify(judgeFightQuest)}
const judgeTasks: Task[] = ${JSON.stringify(judgeFightTasks)}
const victoryQuest: Quest = ${JSON.stringify(victoryQuest)}
const victoryTasks: Task[] = ${JSON.stringify(victoryTasks)}
const priorityWaitQuest: Quest = ${JSON.stringify(priorityWaitQuest)}
const priorityWaitTasks: Task[] = ${JSON.stringify(priorityWaitTasks)}
const priorityDefaultQuest: Quest = ${JSON.stringify(priorityDefaultQuest)}
const priorityDefaultTasks: Task[] = ${JSON.stringify(priorityDefaultTasks)}
const priorityDeliveredQuest: Quest = ${JSON.stringify(priorityDeliveredQuest)}
const priorityDeliveredTasks: Task[] = ${JSON.stringify(priorityDeliveredTasks)}
const priorityRestrictedQuest: Quest = ${JSON.stringify(priorityRestrictedQuest)}
const priorityRestrictedMemberQuest: Quest = ${JSON.stringify(priorityRestrictedMemberQuest)}

const scenarios: Record<string, { q: Quest; ts: Task[]; guest?: boolean; locked?: boolean }> = {
  heavy19: { q: heavyQuest, ts: heavyTasks },
  working: { q: byKey.working_tasks!, ts: tasks.filter(t => t.quest === byKey.working_tasks!.id) },
  checking: { q: byKey.working_checks_only!, ts: tasks.filter(t => t.quest === byKey.working_checks_only!.id) },
  planning: { q: byKey.planning!, ts: tasks.filter(t => t.quest === byKey.planning!.id) },
  three: { q: threeQuest, ts: threeTasks },
  behind: { q: byKey.working_behind!, ts: tasks.filter(t => t.quest === byKey.working_behind!.id) },
  judge: { q: judgeQuest, ts: judgeTasks },
  asking: { q: byKey.asking!, ts: tasks.filter(t => t.quest === byKey.asking!.id) },
  stuck: { q: byKey.stuck_rounds!, ts: tasks.filter(t => t.quest === byKey.stuck_rounds!.id) },
  victory: { q: victoryQuest, ts: victoryTasks },
  links: { q: { ...victoryQuest, findings: [{
    n: 1, weight: "must", rounds: [1], open: false,
    text: "Check /home/author/book/deploy/tests/print.ts:38 first.\\nThen /home/author/book/deploy/tests/print.ts:309 before printing.",
  }] }, ts: victoryTasks },
  guest: { q: judgeQuest, ts: judgeTasks, guest: true },
  priority_wait: { q: priorityWaitQuest, ts: priorityWaitTasks },
  priority_default: { q: priorityDefaultQuest, ts: priorityDefaultTasks },
  priority_delivered: { q: priorityDeliveredQuest, ts: priorityDeliveredTasks },
  priority_restricted_guest: { q: priorityRestrictedQuest, ts: priorityWaitTasks, guest: true },
  priority_restricted_member: { q: priorityRestrictedMemberQuest, ts: priorityWaitTasks },
}

const sixtyQuests: Quest[] = Array.from({ length: 60 }, (_, i) => ({
  ...heavyQuest,
  id: \`q-stress-\${i + 1}\`,
  n: i + 1,
  title: \`Quest \${i + 1}: \${quests[i % quests.length]!.title}\`,
}))

declare global {
  interface Window {
    __tells: { what: string; text?: string }[]
    __setQuestPatch?: (patch: Partial<Quest>) => void
  }
}
window.__tells = []

function Harness() {
  const params = new URLSearchParams(location.search)
  const [name] = useState(params.get("s") || "heavy19")
  const [stress] = useState(params.get("stress") === "1")
  const patchKey = "ichor-priority-patch:" + name
  const [patch, setPatch] = useState<Partial<Quest>>(() => {
    try {
      const saved = sessionStorage.getItem(patchKey)
      return saved ? (JSON.parse(saved) as Partial<Quest>) : {}
    } catch {
      return {}
    }
  })
  window.__setQuestPatch = next => {
    const merged = { ...patch, ...next }
    try { sessionStorage.setItem(patchKey, JSON.stringify(merged)) } catch {}
    setPatch(merged)
  }
  const cur = scenarios[name] ?? scenarios.heavy19!
  const effectiveQ = Object.keys(patch).length ? { ...cur.q, ...patch } : cur.q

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
      {params.has("rail") && <div style={{ flex: "0 0 268px" }} aria-hidden="true" />}
      <QuestPageView
        key={name}
        q={effectiveQ}
        changedFiles={name === "links" ? ["deploy/tests/print.ts"] : undefined}
        tasks={cur.ts}
        quests={quests}
        allTasks={tasks}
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

const built = await Bun.build({
  entrypoints: [harnessTsx],
  outdir: join(tmp, "dist"),
  target: "browser",
  splitting: true,
})
if (!built.success) {
  throw new Error(`Harness build failed: ${built.logs.map(l => l.message).join("\n")}`)
}
const bundleJs = readFileSync(join(tmp, "dist", "harness.js"), "utf8")
const cssFiles = [
  "src/web/design/tokens.css",
  "src/web/style.css",
  "src/web/now.css",
  "src/web/effects.css",
  "src/web/game/kit.css",
  "src/web/game/golive.css",
  "src/web/game/fight.css",
  "src/web/game/quest.css",
]
const combinedCss = cssFiles.map(f => readFileSync(join(REPO, f), "utf8")).join("\n")

const sampleShotSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400"><rect width="640" height="400" fill="#0a0b0e"/><rect x="24" y="24" width="592" height="352" fill="#14161b" stroke="#8b1322" stroke-width="2"/><text x="48" y="84" fill="#eceef3" font-family="sans-serif" font-size="24" font-weight="700">Proof Screenshot — A4 Print Table</text><rect x="48" y="116" width="544" height="36" fill="#1b070b" stroke="#8b1322"/><rect x="48" y="164" width="544" height="28" fill="#0f1117"/><rect x="48" y="204" width="544" height="28" fill="#0f1117"/><rect x="48" y="244" width="544" height="28" fill="#0f1117"/></svg>`

const port = await freePort()
const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  fetch(req) {
    const u = new URL(req.url)
    const cache = "public, max-age=3600"
    if (u.pathname === "/bundle.js") return new Response(bundleJs, { headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": cache } })
    if (u.pathname.endsWith(".js")) {
      const distFile = join(tmp, "dist", u.pathname.replace(/^\/+/, ""))
      if (existsSync(distFile)) return new Response(readFileSync(distFile), { headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": cache } })
    }
    if (u.pathname === "/bundle.css") return new Response(combinedCss, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": cache } })
    if (u.pathname.startsWith("/media/")) return new Response(sampleShotSvg, { headers: { "content-type": "image/svg+xml" } })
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
      pageErrors.push(m.params?.exceptionDetails?.exception?.description?.slice(0, 300) ?? m.params?.exceptionDetails?.text ?? "Runtime exception")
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
    await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] })
    await evalPage(`document.documentElement.dataset.theme = "${theme}"`)
  }

  let navSeq = 0
  const loadScenario = async (s: string, stress = false, rail = false) => {
    const seq = ++navSeq
    await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/?s=${s}${stress ? "&stress=1" : ""}${rail ? "&rail=1" : ""}&nav=${seq}` })
    let loaded = false
    for (const end = Date.now() + 15_000; Date.now() < end;) {
      const ok = await evalPage<boolean>(`location.search.includes("nav=${seq}") && Boolean(document.querySelector(".gq-page h1"))`).catch(() => false)
      if (ok) { loaded = true; break }
      await Bun.sleep(30)
    }
    need(loaded, `Scenario ${s} did not mount within 15s`)
    await Bun.sleep(100)
  }

  const checkLayout = async (label: string, w: number, h: number, s: string) => {
    const res = await evalPage<{
      docOverflow: number
      scrollOverflow: number
      firstSightBottom: number
      judgeStageHeight: number
      twoCol: boolean
    }>(`(() => {
      const docOverflow = Math.round(document.documentElement.scrollWidth - window.innerWidth);
      const sc = document.querySelector(".gq-scroll");
      const scrollOverflow = sc ? Math.round(sc.scrollWidth - sc.clientWidth) : 0;
      const controls = document.querySelector(".gk-you-moves") || document.querySelector(".gq-page .gq-orders");
      const firstSightBottom = controls ? Math.round(controls.getBoundingClientRect().bottom) : 0;
      const stage = document.querySelector(".jf-stage");
      const judgeStageHeight = stage ? Math.round(stage.getBoundingClientRect().height) : 0;
      const c1 = document.querySelector(".gq-col-identity")?.getBoundingClientRect();
      const c2 = document.querySelector(".gq-col-pulse")?.getBoundingClientRect();
      const c3 = document.querySelector(".gq-col-battle")?.getBoundingClientRect();
      const twoCol = Boolean(c1 && c2 && c3 && Math.abs(c1.top - c2.top) < 20 && c2.left >= c1.right && c3.left >= c2.left - 1 && c3.right <= c2.right + 1 && c1.width > c2.width);
      return { docOverflow, scrollOverflow, firstSightBottom, judgeStageHeight, twoCol };
    })()`)
    need(res.docOverflow <= 1 && res.scrollOverflow <= 1,
      `${label}: horizontal overflow (doc=${res.docOverflow}px, scroll=${res.scrollOverflow}px)`)
    if (w >= 1440 && s !== "victory" && s !== "planning") {
      need(res.twoCol, `${label}: 1440px must keep verification within the second column`)
    }
    if (s === "asking" && w <= 390) {
      need(res.firstSightBottom > 0 && res.firstSightBottom <= h - 44,
        `${label}: plan controls must fit above the bottom bar (${res.firstSightBottom}px)`)
    }
    if (w === 390 && h === 844) {
      if (s !== "victory" && res.firstSightBottom > 0) {
        need(res.firstSightBottom <= 844, `${label}: first sight exceeded 844px (${res.firstSightBottom}px)`)
      }
      if (res.judgeStageHeight > 0) {
        need(res.judgeStageHeight <= Math.ceil(h / 3), `${label}: Judge stage exceeds 1/3 phone viewport (${res.judgeStageHeight}px > ${Math.ceil(h / 3)}px)`)
      }
    }
    return res
  }

  // Matrix covering 360, 390 dark/light, 1440 dark + all 7 stranger-test states
  const matrix: { s: string; w: number; h: number; mobile: boolean; theme: "dark" | "light"; shot?: string }[] = [
    { s: "heavy19", w: 360, h: 800, mobile: true, theme: "dark" },
    { s: "heavy19", w: 390, h: 844, mobile: true, theme: "dark", shot: "r2-heavy19-390-dark" },
    { s: "heavy19", w: 390, h: 844, mobile: true, theme: "light", shot: "r2-heavy19-390-light" },
    { s: "heavy19", w: 1440, h: 900, mobile: false, theme: "dark", shot: "r2-heavy19-1440-dark" },
    { s: "planning", w: 390, h: 844, mobile: true, theme: "dark", shot: "r2-planning-390-dark" },
    { s: "three", w: 390, h: 844, mobile: true, theme: "dark", shot: "r2-three-390-dark" },
    { s: "three", w: 1440, h: 900, mobile: false, theme: "dark", shot: "r2-three-1440-dark" },
    { s: "behind", w: 390, h: 844, mobile: true, theme: "dark", shot: "r2-behind-390-dark" },
    { s: "judge", w: 390, h: 844, mobile: true, theme: "dark", shot: "r2-judge-390-dark" },
    { s: "judge", w: 1440, h: 900, mobile: false, theme: "dark", shot: "r2-judge-1440-dark" },
    { s: "asking", w: 360, h: 800, mobile: true, theme: "dark" },
    { s: "asking", w: 390, h: 844, mobile: true, theme: "dark", shot: "r2-asking-390-dark" },
    { s: "stuck", w: 390, h: 844, mobile: true, theme: "dark", shot: "r2-stuck-390-dark" },
    { s: "victory", w: 390, h: 844, mobile: true, theme: "dark", shot: "r2-victory-390-dark" },
    { s: "victory", w: 1440, h: 900, mobile: false, theme: "dark", shot: "r2-victory-1440-dark" },
    { s: "guest", w: 390, h: 844, mobile: true, theme: "light" },
  ]

  for (const m of matrix) {
    await setView(m.w, m.h, m.mobile, m.theme)
    await loadScenario(m.s)
    const metrics = await checkLayout(`${m.s}@${m.w}x${m.h}-${m.theme}`, m.w, m.h, m.s)
    if (SAVE_SHOTS && m.shot) {
      const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
      writeFileSync(join(SHOTS_DIR, `${m.shot}.png`), Buffer.from(data, "base64"))
      if (m.shot === "r2-judge-390-dark") {
        await evalPage(`document.querySelector('[data-target="rounds"]')?.scrollIntoView({ block: "start" })`)
        await Bun.sleep(100)
        const { data: d2 } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
        writeFileSync(join(SHOTS_DIR, `r2-judge-390-arena.png`), Buffer.from(d2, "base64"))
      }
      console.log(`shot ${m.shot}.png (firstSight=${metrics.firstSightBottom}px, judgeStage=${metrics.judgeStageHeight}px, twoCol=${metrics.twoCol})`)
    }
  }

  for (const width of [1200, 1280, 1440]) {
    await setView(width, 900, false, "dark")
    await loadScenario("heavy19", false, true)
    await checkLayout(`active quest with navigation at ${width}px`, width, 900, "heavy19")
  }
  console.log("Active quest fits beside desktop navigation at 1200, 1280 and 1440 px.")

  await setView(390, 844, true, "dark")
  await loadScenario("victory")
  const summary = await evalPage<{
    result: string; findings: string; evidenceVisible: boolean; historyOpen: boolean; tapHeight: number
  }>(`({
    result: document.querySelector(".jf-v-new").innerText,
    findings: document.querySelector(".gq-findings").innerText,
    evidenceVisible: document.querySelector(".jf-v-proof").closest("details").open,
    historyOpen: document.querySelector(".gq-fold:has(.gq-fold-title):not(.jf-victory-hero *)").open,
    tapHeight: document.querySelector(".jf-victory-hero .gq-fold-head").getBoundingClientRect().height,
  })`)
  need(summary.result.includes("print cleanly") && summary.findings.includes("Cleared") && summary.findings.includes("Optional"),
    "Quest opens on the result and the problems found, with both statuses")
  need(!summary.evidenceVisible && !summary.historyOpen && summary.tapHeight >= 44, `Evidence and history start folded with a phone-sized tap target: ${JSON.stringify(summary)}`)
  await evalPage(`document.querySelector(".jf-victory-hero .gq-fold-head").click()`)
  await Bun.sleep(80)
  need(await evalPage<boolean>(`document.querySelector(".jf-v-proof").closest("details").open`), "Verification can be opened from the result")
  console.log("Quest summary visible on phone. Findings show Cleared and Optional. Evidence and history start folded.")

  // Use the opened disclosure. Chromium can report layout boxes for hidden descendants.
  for (const w of [360, 390, 1440]) {
    await setView(w, w === 1440 ? 1000 : 800, w < 700, "dark")
    await loadScenario("links")
    const targets = await evalPage<{ line: string | null; height: number; hit: boolean }[]>(`(async () => {
      document.querySelector(".jf-victory-hero summary").click()
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      return [...document.querySelectorAll(".jf-later-list .md a")].map(a => {
        a.scrollIntoView({block:"center",behavior:"instant"})
        const r = a.getBoundingClientRect()
        const hit = [r.top+2,r.bottom-2].every(y => a.contains(document.elementFromPoint(r.left+r.width/2,y)))
        return {line:a.getAttribute("href")?.split("?line=")[1],height:r.height,hit}
      })
    })()`)
    need(targets.map(t => t.line).join(",") === "38,309" && targets.every(t => t.height >= 44 && t.hit),
      w + "px verification file links need separate touch targets " + JSON.stringify(targets))
    console.log(w + "px verification file links", JSON.stringify(targets))
  }

  // Interactive checks: ?, d, a (16px font), Escape, 2-tap quiet Stop, Parts Map inline proof, Judge face round pill
  await setView(1440, 900, false, "dark")
  await loadScenario("heavy19")

  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "?", text: "?" })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "?" })
  await Bun.sleep(100)
  need(await evalPage<boolean>(`Boolean(document.querySelector('.gk-sheet[role="dialog"]'))`), "Pressing ? must open KeysHelp")
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape" })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" })
  await Bun.sleep(100)
  need(await evalPage<boolean>(`!document.querySelector('.gk-sheet[role="dialog"]')`), "Escape must close KeysHelp")

  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "d", text: "d" })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "d" })
  await Bun.sleep(80)
  need(await evalPage<boolean>(`Boolean(document.querySelector('.gq-page .gq-dev-details')?.open)`), "Pressing d must open Developer details")

  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", text: "a" })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "a" })
  await Bun.sleep(80)
  const fontSize = await evalPage<number>(`parseFloat(getComputedStyle(document.querySelector('.gq-page .gq-textarea')).fontSize)`)
  need(fontSize >= 16, `Composer textarea font-size must be >= 16px, got ${fontSize}px`)
  await cdp("Input.insertText", { text: "Keep this draft" })
  await evalPage(`window.__editor = document.querySelector(".gq-textarea"); window.__editor.setSelectionRange(2, 8)`)
  for (const width of [1120, 390, 360, 1440]) {
    await setView(width, 800, width < 760, "dark")
    await Bun.sleep(80)
    need(await evalPage<boolean>(`(() => {
      const editor = document.querySelector(".gq-textarea")
      return editor === window.__editor && editor === document.activeElement && editor.getClientRects().length > 0
        && editor.value === "Keep this draft" && editor.selectionStart === 2 && editor.selectionEnd === 8
        && [".gq-orders-wrap", ".gq-asked", ".gq-dev-details", ".gq-textarea"].every(s => document.querySelectorAll(s).length === 1)
    })()`), `Single visible editor must preserve focus, draft and selection at ${width}px`)
  }
  console.log("One set of controls and history. Composer kept focus, draft and selection at 1120, 390, 360 and 1440 px.")
  await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape" })
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" })
  await Bun.sleep(80)

  // Two-tap quiet Stop
  await evalPage(`window.__tells = []`)
  await evalPage(`document.querySelector('.gq-page button[data-stop-btn="true"]').click()`)
  await Bun.sleep(60)
  const firstStop = await evalPage<{ armed: boolean; tells: number }>(`({
    armed: document.querySelector('.gq-page button[data-stop-btn="true"]').getAttribute("data-armed") === "true",
    tells: window.__tells.length,
  })`)
  need(firstStop.armed && firstStop.tells === 0, `First tap on quiet Stop must arm without firing: ${JSON.stringify(firstStop)}`)
  await evalPage(`document.querySelector('.gq-page button[data-stop-btn="true"]').click()`)
  await Bun.sleep(60)
  need(await evalPage<string>(`window.__tells[0]?.what ?? ""`) === "stop", "Second tap on quiet Stop must send stop")

  // Exercise the visible disclosure first. Part and round details render in transitions.
  const expectVisible = async (selector: string) => {
    for (const end = Date.now() + 3000; Date.now() < end;) {
      if (await evalPage<boolean>(`document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect().height > 0`)) return
      if (pageErrors.length) break
      await Bun.sleep(30)
    }
    throw new Error(`Missing visible ${selector}. ${pageErrors.join(", ")}`)
  }
  await evalPage(`document.querySelector(".gq-col-battle .gq-fold-head").click()`)
  await expectVisible('.gq-node[data-n="19"]')
  await evalPage(`document.querySelector('.gq-node[data-n="19"]').click()`)
  await expectVisible('.gq-part-detail[aria-label="Part 19 details"]')
  await expectVisible(".jf-round-face")
  await evalPage(`document.querySelector('.jf-round-face').click()`)
  await expectVisible(".jf-round-detail")

  await setView(360, 800, true, "dark")
  for (const [scenario, row, id] of [
    ["working", ".gq-now button.gq-now-row", "q-working-4"],
    ["checking", ".gq-now button.gq-now-row", "q-wc-3"],
    ["behind", ".gq-left button.gq-line", "q-wb-1"],
  ] as const) {
    await loadScenario(scenario)
    await expectVisible(row)
    const tapRow = () => evalPage(`document.querySelector(${JSON.stringify(row)}).click()`)
    const detail = `[data-task-detail="${id}"]`
    await tapRow()
    await expectVisible(detail)
    await evalPage(`document.querySelector(".gq-col-battle .gq-fold-head").click()`)
    need(await evalPage<boolean>(`!document.querySelector(".gq-col-battle details").open`), "Verification closes on request")
    await tapRow()
    await expectVisible(detail)
  }
  console.log("Now and Left opened the matching builder, checker and waiting part at 360px, even after folding verification.")

  // Priority display, live updates, reload persistence, wrapping, touch targets, focus, overlap, and restricted privacy at 360, 390, and 1440
  for (const vp of [
    { w: 360, h: 800, mobile: true, shot: "r2-priority-wait-360-dark" },
    { w: 390, h: 844, mobile: true, shot: "r2-priority-wait-390-dark" },
    { w: 1440, h: 900, mobile: false, shot: "r2-priority-wait-1440-dark" },
  ]) {
    await setView(vp.w, vp.h, vp.mobile, "dark")
    await loadScenario("priority_wait")
    await evalPage(`sessionStorage.clear()`)
    await loadScenario("priority_wait")

    const initial = await evalPage<{
      level: string | null
      text: string
      reasonText: string
      docOverflow: number
      scrollOverflow: number
      reasonClipped: boolean
      firstFound: boolean
      firstHeight: number
      firstFocusable: boolean
      overlaps: boolean
      inPriority: boolean
    }>(`(() => {
      const pr = document.querySelector(".gq-priority");
      const reason = document.querySelector(".gq-priority-reason");
      const btn = [...document.querySelectorAll(".gq-orders button")].find(el =>
        el.textContent?.trim() === "This one first" && el.getClientRects().length > 0
      );
      const sc = document.querySelector(".gq-scroll");
      const docOverflow = Math.round(document.documentElement.scrollWidth - window.innerWidth);
      const scrollOverflow = sc ? Math.round(sc.scrollWidth - sc.clientWidth) : 0;
      const reasonClipped = reason ? reason.scrollWidth > reason.clientWidth + 1 : true;
      let overlaps = false;
      let firstHeight = 0;
      let firstFocusable = false;
      let inPriority = false;
      if (btn && pr) {
        const a = pr.getBoundingClientRect();
        const b = btn.getBoundingClientRect();
        firstHeight = Math.round(b.height);
        overlaps = !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
        inPriority = pr.contains(btn);
        btn.focus();
        firstFocusable = document.activeElement === btn;
      }
      return {
        level: pr?.getAttribute("data-priority") ?? null,
        text: pr?.textContent ?? "",
        reasonText: reason?.textContent ?? "",
        docOverflow,
        scrollOverflow,
        reasonClipped,
        firstFound: Boolean(btn),
        firstHeight,
        firstFocusable,
        overlaps,
        inPriority,
      };
    })()`)
    const tag = `priority_wait@${vp.w}x${vp.h}`
    need(initial.level === "high" && initial.text.includes("High") && initial.reasonText.includes(LONG_PRIORITY_REASON),
      `${tag}: expected High with full long reason, got ${JSON.stringify(initial)}`)
    need(initial.docOverflow <= 1 && initial.scrollOverflow <= 1,
      `${tag}: horizontal overflow (doc=${initial.docOverflow}px, scroll=${initial.scrollOverflow}px)`)
    need(!initial.reasonClipped, `${tag}: long priority reason clipped sideways`)
    need(initial.firstFound && initial.firstHeight >= 44 && initial.firstFocusable && !initial.overlaps && !initial.inPriority,
      `${tag}: This one first control must be visible, separate, >=44px, focusable and non-overlapping: ${JSON.stringify(initial)}`)

    if (SAVE_SHOTS) {
      const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
      writeFileSync(join(SHOTS_DIR, `${vp.shot}.png`), Buffer.from(data, "base64"))
    }

    // Live update without reloading
    await evalPage(`window.__setQuestPatch({ priority: "critical", priorityReason: ${JSON.stringify(UPDATED_PRIORITY_REASON)} })`)
    await Bun.sleep(80)
    const liveUpdated = await evalPage<{ level: string | null; text: string }>(`({
      level: document.querySelector(".gq-priority")?.getAttribute("data-priority") ?? null,
      text: document.querySelector(".gq-priority")?.textContent ?? "",
    })`)
    need(liveUpdated.level === "critical" && liveUpdated.text.includes("Critical") && liveUpdated.text.includes(UPDATED_PRIORITY_REASON),
      `${tag}: live priority update did not appear without reloading: ${JSON.stringify(liveUpdated)}`)

    // Persist after reload
    await cdp("Page.reload")
    let reloaded = false
    for (const end = Date.now() + 15_000; Date.now() < end;) {
      const ok = await evalPage<boolean>(`Boolean(document.querySelector(".gq-priority"))`).catch(() => false)
      if (ok) { reloaded = true; break }
      await Bun.sleep(30)
    }
    need(reloaded, `${tag}: page did not remount after reload`)
    const afterReload = await evalPage<{ level: string | null; text: string }>(`({
      level: document.querySelector(".gq-priority")?.getAttribute("data-priority") ?? null,
      text: document.querySelector(".gq-priority")?.textContent ?? "",
    })`)
    need(afterReload.level === "critical" && afterReload.text.includes("Critical") && afterReload.text.includes(UPDATED_PRIORITY_REASON),
      `${tag}: updated priority did not persist after reload: ${JSON.stringify(afterReload)}`)

    // Default legacy owner record
    await loadScenario("priority_default")
    const defView = await evalPage<{ level: string | null; text: string }>(`({
      level: document.querySelector(".gq-priority")?.getAttribute("data-priority") ?? null,
      text: document.querySelector(".gq-priority")?.textContent ?? "",
    })`)
    need(defView.level === "normal" && defView.text.includes("Normal") && defView.text.includes("Default priority."),
      `priority_default@${vp.w}x${vp.h}: expected Normal with default explanation: ${JSON.stringify(defView)}`)

    // Delivered quest view
    await loadScenario("priority_delivered")
    const delivView = await evalPage<{ level: string | null; text: string }>(`({
      level: document.querySelector(".gq-priority")?.getAttribute("data-priority") ?? null,
      text: document.querySelector(".gq-priority")?.textContent ?? "",
    })`)
    need(delivView.level === "critical" && delivView.text.includes("Critical") && delivView.text.includes("Security fix shipped"),
      `priority_delivered@${vp.w}x${vp.h}: expected Critical priority in delivered view: ${JSON.stringify(delivView)}`)

    await loadScenario("priority_restricted_member")
    need(await evalPage<boolean>(`(() => {
      const bar = document.querySelector('.qp-tabs')
      const tabs = [...bar.querySelectorAll('[role=tab]')]
      return tabs.map(tab => tab.dataset.tab).join(",") === "quest,proof"
        && tabs.every(tab => tab.clientHeight >= 44 && tab.offsetWidth >= bar.clientWidth / 2 - 1)
    })()`), tag + ": permitted tabs must fill the bar")
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", text: "a" })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "a" })
    await Bun.sleep(60)
    need(await evalPage<boolean>(`!document.querySelector(".gq-textarea")`), tag + ": keyboard cannot bypass note permissions")
    await evalPage(`window.__setQuestPatch({ may: ["first", "pause", "say", "change"] })`)
    await Bun.sleep(80)
    const pressed = await evalPage<boolean>(`(() => {
      const button = [...document.querySelectorAll(".gq-orders button")].find(b => b.textContent.trim() === "This one first" && b.getClientRects().length > 0)
      if (!button || button.getBoundingClientRect().height < 44 || document.documentElement.scrollWidth > innerWidth) return false
      button.click()
      return window.__tells.at(-1)?.what === "first"
    })()`)
    need(pressed, tag + ": project Owner cannot put the quest first")
    await evalPage(`window.__setQuestPatch({ projectFirst: true })`)
    await Bun.sleep(80)
    need(await evalPage<boolean>(`![...document.querySelectorAll(".gq-orders button")].some(el => el.textContent.trim() === "This one first" && el.getClientRects().length) && document.body.innerText.includes("First in this workspace")`),
      tag + ": missing workspace confirmation after putting the quest first")
    await evalPage(`sessionStorage.clear()`)

    // Restricted guest & member views
    for (const rs of ["priority_restricted_guest", "priority_restricted_member"]) {
      await loadScenario(rs)
      const restricted = await evalPage<{ hasPriority: boolean; bodyText: string }>(`({
        hasPriority: Boolean(document.querySelector(".gq-priority")),
        bodyText: document.body.innerText,
      })`)
      need(!restricted.hasPriority && !restricted.bodyText.includes(PRIVATE_PRIORITY_REASON) && !restricted.bodyText.includes("Default priority."),
        `${rs}@${vp.w}x${vp.h}: restricted view leaked priority or invented default`)
    }
  }
  console.log("Priority browser checks passed at 360, 390 and 1440 px (live updates, reload, defaults, long wrapping, This one first reachability/focus/no-overlap, restricted privacy).")

  // 60-quest 4x-CPU smoothness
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
  need(perf.avgMs < 50, `4x CPU scroll too slow: ${perf.avgMs}ms`)
  need(pageErrors.length === 0, `Page runtime errors: ${pageErrors.join("; ")}`)

  console.log(`Browser checks passed (360/390/1440 dark & light, 2-col 1440, <=1/3 phone Judge stage, keyboard, quiet 2-tap Stop, 60-quest 4x-CPU avg=${perf.avgMs}ms max=${perf.maxMs}ms).`)
  ws.close()
} finally {
  server.stop()
  await cleanup()
}
