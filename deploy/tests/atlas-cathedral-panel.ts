import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { CathedralReview } from "../../src/web/atlas/cathedral-model.ts"
import { proofHref, questHref } from "../../src/web/places.ts"
import type { Project, Quest } from "../../src/types.ts"
import { project, quests } from "../made-up.ts"

const panel = "../../src/web/atlas/cathedral-panel.tsx"
assert.ok(await Bun.file(new URL(panel, import.meta.url)).exists(), "The Atlas must provide a Cathedral review panel")
const { CathedralPanel } = await import("../../src/web/atlas/cathedral-panel.tsx")
const { cathedralReviews } = await import("../../src/web/atlas/cathedral-model.ts")

function render(reviews: readonly CathedralReview[], target: Project = project) {
  return renderToStaticMarkup(createElement(CathedralPanel, {
    project: target,
    reviews,
    onClose() {},
  }))
}

function visible(html: string) {
  return html.replace(/<style[^>]*>[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
}

function reviewOf(quest: Quest, over: Partial<CathedralReview> = {}): CathedralReview {
  return {
    quest,
    state: "reviewing",
    active: true,
    round: 1,
    proven: 2,
    total: 3,
    pending: 1,
    failed: 0,
    detail: "Checking live browser evidence.",
    ...over,
  }
}

const q1: Quest = { ...quests[0]!, id: "q-cat-1", n: 101, title: "Verify cathedral entry" }
const q2: Quest = { ...quests[0]!, id: "q-cat-2", n: 102, title: "Handle waiting verification queue" }
const q3: Quest = { ...quests[0]!, id: "q-cat-3", n: 103, title: "Fix failing screenshot check" }
const q4: Quest = { ...quests[0]!, id: "q-cat-4", n: 104, title: "Quest with very long title ".repeat(6).trim() }

// 1. Empty / quiet state + accessible dialog structure
const emptyHtml = render([])
const emptyText = visible(emptyHtml)
assert.match(emptyHtml, /role="dialog"/)
assert.match(emptyHtml, /aria-modal="true"/)
assert.match(emptyHtml, /aria-labelledby="[^"]+"/)
assert.match(emptyHtml, /aria-label="Close"/)
assert.match(emptyHtml, /data-state="empty"/)
assert.match(emptyHtml, /data:image\/svg\+xml;utf8,/)
assert.match(emptyText, /Lantern Cathedral/)
assert.match(emptyText, /No Angels are reviewing quests right now\./)
assert.doesNotMatch(emptyHtml, /class="[^"]*\batlas-cathedral-row\b[^"]*"/)
assert.doesNotMatch(emptyText, /\bjudge\b|\bjudging\b/i)

// A failed deployment with retained proof must not crowd out a real failed review.
const release: Quest = {
  id: "release", n: 105, project: project.id, title: "Deployment stalled", goal: "", at: 1,
  state: "stuck", round: 2, pushed: 2, events: [{ what: "stuck", cause: "live", at: 3 }],
  proofs: [{ id: "old", what: { run: "check" }, state: "bad" }],
}
const failedReview: Quest = {
  ...release, id: "review", n: 106, title: "Review stalled", pushed: undefined,
  events: [{ what: "stuck", cause: "rounds", at: 3 }],
}
assert.match(render(cathedralReviews(project.id, [release], [])), /data-state="empty"/)
const mixed = render(cathedralReviews(project.id, [release, failedReview], []))
assert.match(visible(mixed), /1 quest in the Cathedral\./)
assert.match(visible(mixed), /#106 Review stalled/)
assert.doesNotMatch(mixed, /Deployment stalled|Proof for quest #105/)
assert.match(mixed, /Proof for quest #106/)

// 2. Single active review with correct workspace-scoped quest and proof links
const scopedProject: Project = { ...project, id: "lantern/west" }
const singleHtml = render([reviewOf(q1, { round: 2, proven: 3, total: 5, pending: 1, failed: 0 })], scopedProject)
const singleText = visible(singleHtml)
assert.match(singleText, /1 quest in the Cathedral\./)
assert.match(singleText, /#101 Verify cathedral entry/)
assert.match(singleText, /Reviewing/)
assert.match(singleText, /Round 2/)
assert.match(singleText, /3\/5 proven/)
assert.match(singleText, /1 pending/)
assert.match(singleText, /1 missing evidence/)
assert.ok(singleHtml.includes(`href="${questHref({ at: "w", id: "lantern/west" }, "q-cat-1")}"`), "Quest link must use encoded questHref")
assert.ok(singleHtml.includes(`href="${proofHref({ at: "w", id: "lantern/west" }, "q-cat-1")}"`), "Proof link must use encoded proofHref")
assert.doesNotMatch(singleText, /\bjudge\b|\bjudging\b/i)

// 3. Concurrent reviewing, waiting, and failed reviews; active review keeps failed checks visible
const multiReviews: CathedralReview[] = [
  reviewOf(q1, {
    state: "reviewing",
    active: true,
    round: 3,
    proven: 2,
    total: 4,
    pending: 1,
    failed: 1,
    detail: "Judging round 3 with failing mobile check still open.",
  }),
  reviewOf(q2, {
    state: "waiting",
    active: false,
    round: 0,
    proven: 0,
    total: 0,
    pending: 0,
    failed: 0,
    detail: "Waiting for an available Angel server.",
  }),
  reviewOf(q3, {
    state: "failed",
    active: true,
    round: 2,
    proven: 1,
    total: 3,
    pending: 0,
    failed: 2,
    detail: "Two browser checks failed on the latest commit.",
  }),
  reviewOf(q4, {
    state: "reviewing",
    active: true,
    round: 1,
    proven: 1,
    total: 1,
    pending: 0,
    failed: 0,
    detail: "Verifying final layout.",
  }),
]
const multiHtml = render(multiReviews)
const multiText = visible(multiHtml)

assert.equal(multiHtml.match(/class="atlas-cathedral-row"/g)?.length, 4, "Every concurrent review must render")
assert.match(multiText, /4 quests in the Cathedral\./)
assert.match(multiText, /2 reviewing/)
assert.match(multiText, /1 waiting/)
assert.match(multiText, /1 failed/)
assert.match(multiText, /#101 Verify cathedral entry/)
assert.match(multiText, /#102 Handle waiting verification queue/)
assert.match(multiText, /#103 Fix failing screenshot check/)
assert.match(multiText, /#104 Quest with very long title/)
assert.match(multiHtml, /data-review-state="reviewing"[^>]*data-has-failed="true"/, "Active review must keep failed check marker visible")
assert.match(multiHtml, /data-kind="failed"[^>]*>[\s\S]*?1 failed/, "Active review must display failed check count")
assert.match(multiText, /Angel active/, "Failed row with active Angel must show active Angel badge")
assert.match(multiText, /No checks recorded yet/, "Zero-total waiting row must indicate missing checks")
assert.match(multiText, /Waiting for an available Angel server\./)
assert.match(multiText, /Two browser checks failed on the latest commit\./)
assert.match(multiText, /Angel/)
assert.doesNotMatch(multiText, /\bjudge\b|\bjudging\b/i)

for (const q of [q1, q2, q3, q4]) {
  assert.ok(multiHtml.includes(`href="${questHref({ at: "w", id: project.id }, q.id)}"`), `Missing questHref for ${q.id}`)
  assert.ok(multiHtml.includes(`href="${proofHref({ at: "w", id: project.id }, q.id)}"`), `Missing proofHref for ${q.id}`)
}

// 4. Touch targets, dark-only and safe-area CSS checks
const css = readFileSync(new URL("../../src/web/atlas/cathedral-panel.css", import.meta.url), "utf8")
assert.match(css, /min-height:\s*44px/)
assert.match(css, /safe-area-inset-bottom/)
assert.match(css, /overflow-wrap:\s*anywhere/)
assert.doesNotMatch(css, /prefers-color-scheme:\s*light|color-scheme:\s*light|data-theme=["']?light/)

console.log("Cathedral panel renders quiet, single, concurrent, waiting and failed states with scoped links.")
