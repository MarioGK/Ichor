/**
 * Board reviews, progress, release policy, and recovery test
 * (ported from deploy/tests/atlas-cathedral-model.ts and atlas-cathedral-panel.ts).
 * Asserts against the board entry point (src/web/game/board.tsx) and board/reviews.ts + progress.tsx.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Finding, Leader, Project, Proof, Quest, Run, Task, User } from "../../src/types.ts"
import { proofHref, questHref } from "../../src/web/places.ts"
import { NOW, project } from "../made-up.ts"

const boardMod = await import("../../src/web/game/board.tsx")
assert.equal(typeof boardMod.workspaceReviews, "function", "board.tsx must export workspaceReviews")
assert.equal(typeof boardMod.classifyStuckRecovery, "function", "board.tsx must export classifyStuckRecovery")
assert.equal(typeof boardMod.WorkspaceProgress, "function", "board.tsx must export WorkspaceProgress")
assert.equal(typeof boardMod.WorkspaceReviewsList, "function", "board.tsx must export WorkspaceReviewsList")
assert.equal(typeof boardMod.workspaceGrowth, "function", "board.tsx must export workspaceGrowth")
assert.equal(typeof boardMod.releasePolicyLabel, "function", "board.tsx must export releasePolicyLabel")

const {
  QuestsView,
  WorkspaceProgress,
  WorkspaceReviewsList,
  classifyStuckRecovery,
  releasePolicyLabel,
  workspaceGrowth,
  workspaceReviews,
} = boardMod

function quest(n: number, extra: Partial<Quest> = {}): Quest {
  return { id: `q${n}`, n, project: "home", title: "Wish", goal: "", state: "judging", round: 1, at: 1, ...extra }
}

function run(thread: string): Run {
  return { server: "beta", thread, started: 1, link: "", model: "" }
}

function task(q: Quest, n: number, ...proofs: Proof[]): Task {
  return { id: `${q.id}-${n}`, quest: q.id, n, title: "Part", brief: "", after: [], state: "done", tries: 1, proofs }
}

function rows(quests: Quest[], tasks: Task[] = []) {
  return workspaceReviews("home", quests, tasks).map(r =>
    [r.quest.n, r.state, r.active, r.round, r.proven, r.total, r.pending, r.failed])
}

function visible(html: string) {
  return html.replace(/<style[^>]*>[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
}

// 1. Live review selection & concurrency (ported from atlas-cathedral-model.ts)
const ok: Proof = { id: "ok", what: { page: "/" }, state: "ok", status: 200 }
const bad: Proof = { id: "bad", what: { run: "private command" }, state: "bad", why: "private output" }
const pending: Proof = { id: "pending", what: { run: "check" }, state: "runs" }
const picture: Proof = { id: "shot", what: { picture: "Page" }, state: "ok", shot: "image" }
const first = quest(1, { hero: "same", judge: run("one") })
const second = quest(2, { hero: "same", judge: run("two") })
const queued = quest(3)
const away = quest(4, { project: "away", judge: run("one") })
assert.deepEqual(rows([]), [])
assert.deepEqual(rows([away], [task(away, 1, bad)]), [])

const concurrent = [away, queued, second, first, first, quest(5, { judge: run("one") })]
const parts = [
  task(first, 1, ok),
  task(first, 2, picture),
  task(first, 3, pending),
  { ...task(first, 4, bad), role: "scout" as const },
  task(away, 1, bad),
  task(second, 1, bad, pending),
]
const expected = [
  [2, "failed", true, 1, 0, 1, 0, 1],
  [1, "reviewing", true, 1, 1, 3, 1, 0],
  [3, "waiting", false, 1, 0, 0, 0, 0],
]
assert.deepEqual(rows(concurrent, parts), expected)
assert.deepEqual(rows([...concurrent].reverse(), parts), expected)
assert.equal(rows(Array.from({ length: 10 }, (_, i) => quest(i, { hero: "same", judge: run(String(i)) }))).length, 10)
assert.deepEqual(rows([first, quest(6, { judge: { ...run("one"), server: "gamma" } })]).map(r => r[0]), [1, 6])

// 2. Findings, repairs, retries, and failure vs delivery recovery
const finding: Finding = { n: 1, weight: "must", open: true, rounds: [1], text: "private finding" }
const repair = quest(7, { state: "working", round: 2, findings: [finding] })
assert.deepEqual(rows([repair]), [[7, "failed", false, 2, 0, 0, 0, 0]])
assert.deepEqual(rows([{ ...repair, findings: [{ ...finding, open: false }, { ...finding, weight: "later" }] }]), [])
const retry = quest(7, { round: 2, findings: [finding], judge: run("retry") })
assert.deepEqual(rows([retry], [task(retry, 1, ok)]), [[7, "reviewing", true, 2, 1, 1, 0, 0]])
assert.deepEqual(rows([quest(8, { state: "stuck", proofs: [bad] })]), [[8, "failed", false, 1, 0, 0, 0, 0]])

const release = quest(11, { state: "stuck", commit: "abc1234", proofs: [bad] })
for (const cause of ["send", "live", "error"] as const) {
  const stuck = { ...release, pushed: cause === "send" ? undefined : 2, events: [{ what: "stuck" as const, cause, at: 3 }] }
  assert.equal(classifyStuckRecovery(stuck), "delivery", `Expected delivery classification for ${cause}`)
  assert.deepEqual(rows([stuck]), [], `Delivery stuck on ${cause} after review must stay out of reviews`)
}
const stalledReview = { ...release, events: [{ what: "stuck" as const, cause: "rounds" as const, at: 3 }] }
assert.equal(classifyStuckRecovery(stalledReview), "review")
assert.deepEqual(rows([stalledReview]), [[11, "failed", false, 1, 0, 0, 0, 0]])
assert.deepEqual(rows([quest(8, { state: "working", proofs: [ok], events: [{ what: "back", at: 1, cause: "fault" }] })]), [])

// 3. Asked checks, missing evidence, Angel wording only
const asked = quest(9, {
  proofs: [ok, pending, bad],
  asked: ["ok", "pending", "missing", "bad"].map((id, of) => ({ of, what: id, there: true, saw: "", proofs: [id] })),
})
assert.deepEqual(rows([asked], [task(asked, 1, ok)]), [[9, "failed", false, 1, 1, 4, 1, 1]])
assert.equal(workspaceReviews("home", [asked], [task(asked, 1, ok)])[0]?.missingEvidence, 1)
assert.deepEqual(rows([{ ...asked, asked: asked.asked!.slice(0, 1) }]), [[9, "waiting", false, 1, 1, 1, 0, 0]])
assert.deepEqual(rows([queued], [task(queued, 1)]), [[3, "waiting", false, 1, 0, 1, 0, 0]])
for (const review of workspaceReviews("home", [repair, second, asked], parts)) {
  assert.doesNotMatch(review.detail, /private|judge/i)
}

assert.deepEqual(rows([
  quest(10, { judge: { ...run("ended"), ended: 0 } }),
  quest(11, { judge: run("helper"), short: { judged: "commit", by: run("helper") } }),
  quest(12, { events: [{ what: "passed", n: 1, at: 1 }] }),
  quest(13, { state: "working", behind: [1] }),
  quest(14, { state: "stuck", why: "No server" }),
  quest(15, { state: "paused", before: "judging", judge: run("paused") }),
]), [])
for (const state of ["push?", "pushing", "going", "delivered", "stopped"] as const) {
  assert.deepEqual(rows([{ ...first, state, findings: [finding], proofs: [bad] }]), [])
}

// 4. Scoped quest & proof links, quiet/concurrent rendering, no Judge wording
const scopedProject: Project = { ...project, id: "lantern/west" }
const emptyHtml = renderToStaticMarkup(createElement(WorkspaceReviewsList, { project, reviews: [] }))
assert.match(emptyHtml, /data-state="empty"/)
assert.match(visible(emptyHtml), /No Angels are reviewing quests right now\./)
assert.doesNotMatch(visible(emptyHtml), /\bjudge\b|\bjudging\b/i)

const q1: Quest = { ...quest(101, { project: scopedProject.id, title: "Verify review entry" }), judge: run("r1") }
const singleReviews = workspaceReviews(scopedProject.id, [q1], [
  task(q1, 1, ok),
  task(q1, 2, picture),
  task(q1, 3, pending),
  task(q1, 4),
])
const singleHtml = renderToStaticMarkup(createElement(WorkspaceReviewsList, { project: scopedProject, reviews: singleReviews }))
assert.match(visible(singleHtml), /#101 Verify review entry/)
assert.match(visible(singleHtml), /1\/4 proven/)
assert.match(visible(singleHtml), /1 pending/)
assert.match(visible(singleHtml), /2 missing evidence/)
assert.ok(singleHtml.includes(`href="${questHref({ at: "w", id: "lantern/west" }, "q101")}"`))
assert.ok(singleHtml.includes(`href="${proofHref({ at: "w", id: "lantern/west" }, "q101")}"`))
assert.doesNotMatch(visible(singleHtml), /\bjudge\b|\bjudging\b/i)

// 5. Workspace level, specialties, release policy — no city-specific growth or simulated travel
const leaders: Leader[] = [
  { id: "l1", project: project.id, name: "Backend", avatar: 1, level: 2, at: NOW } as Leader,
  { id: "l2", project: project.id, name: "Design", avatar: 2, level: 1, at: NOW } as Leader,
]
const growthQuests: Quest[] = [
  ...Array.from({ length: 5 }, (_, i) => ({ ...quest(i + 1, { project: project.id, state: "delivered", hero: "l1" }) })),
  { ...quest(6, { project: project.id, state: "working", hero: "l2" }) },
]
const g = workspaceGrowth(project, growthQuests, leaders)
assert.equal(g.level, 2)
assert.equal(g.delivered, 5)
assert.equal(g.nextAt, 15)
assert.equal(g.specialty, "Backend")
assert.equal(releasePolicyLabel({ push: "ask", live: "yes" }), "Ask before release")
assert.equal(releasePolicyLabel({ push: "alone", live: "yes" }), "Auto deploy")
assert.equal(releasePolicyLabel({ push: "alone" }), "Auto merge")
assert.equal(releasePolicyLabel({ push: "ask", archived: NOW }), "Archived · Read only")

// 6. WorkspaceProgress disclosure & board entry point (QuestsView)
const deliveryStuck: Quest = {
  ...quest(105, { project: project.id, title: "Deployment stalled", state: "stuck", round: 2, pushed: 2 }),
  events: [{ what: "stuck", cause: "live", at: 3 }],
  proofs: [bad],
}
const reviewStuck: Quest = {
  ...quest(106, { project: project.id, title: "Review stalled", state: "stuck", round: 2 }),
  events: [{ what: "stuck", cause: "rounds", at: 3 }],
  proofs: [bad],
}
const progressClosed = renderToStaticMarkup(createElement(WorkspaceProgress, {
  project,
  quests: [...growthQuests, deliveryStuck, reviewStuck],
  tasks: [],
  leaders,
  owner: true,
}))
assert.match(progressClosed, /<details class="gb-progress"/)
assert.doesNotMatch(progressClosed, /<details class="gb-progress"[^>]*open=/)
assert.match(visible(progressClosed), /Lv 2/)
assert.match(visible(progressClosed), /Backend/)
assert.match(visible(progressClosed), /1 review · 1 failed/)
assert.match(visible(progressClosed), /1 delivery stuck/)

const progressOpen = renderToStaticMarkup(createElement(WorkspaceProgress, {
  project,
  quests: [...growthQuests, deliveryStuck, reviewStuck],
  tasks: [],
  leaders,
  owner: true,
  defaultOpen: true,
}))
assert.match(visible(progressOpen), /Delivery recovery/)
assert.match(visible(progressOpen), /Recover delivery/)
assert.match(progressOpen, /#106/)
assert.match(progressOpen, new RegExp(proofHref({ at: "w", id: project.id }, "q106").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
assert.doesNotMatch(visible(progressOpen), /city|realm|fort|simulated travel/i)

const owner: User = { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW }
const boardOwner = renderToStaticMarkup(createElement(QuestsView, {
  quests: [...growthQuests, deliveryStuck, reviewStuck],
  tasks: [],
  leaders,
  notes: [],
  projects: [project],
  project,
  me: owner,
  chosen: "",
  connected: true,
  now: NOW,
}))
assert.match(boardOwner, /data-workspace-progress=/)
assert.match(boardOwner, /Delivery recovery/)

const boardGuest = renderToStaticMarkup(createElement(QuestsView, {
  quests: [...growthQuests, deliveryStuck, reviewStuck],
  tasks: [],
  leaders,
  notes: [],
  projects: [project],
  project,
  guest: true,
  chosen: "",
  connected: true,
  now: NOW,
}))
assert.doesNotMatch(boardGuest, /Delivery recovery|Recover delivery|Angel reviews/)

// 7. Touch targets, safe-area, dark-only CSS, and zero atlas imports
for (const file of ["reviews.ts", "progress.tsx"]) {
  const src = readFileSync(new URL(`../../src/web/game/board/${file}`, import.meta.url), "utf8")
  assert.doesNotMatch(src, /from\s+["'][^"']*atlas\//, `${file} must not import from atlas/`)
}
const css = readFileSync(new URL("../../src/web/game/board/progress.css", import.meta.url), "utf8")
assert.match(css, /min-height:\s*44px/)
assert.match(css, /safe-area-inset-bottom/)
assert.match(css, /overflow-wrap:\s*anywhere/)
assert.doesNotMatch(css, /prefers-color-scheme:\s*light|color-scheme:\s*light|data-theme=["']?light/)

console.log("Workspace reviews, progress, specialties, release policy, recovery and scoped proof links passed.")
