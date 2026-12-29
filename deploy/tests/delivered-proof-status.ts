/**
 * Targeted regression checks for delivered/historical quest proof & cleared-findings status:
 * - delivered quest with passing recorded checks + partial/unrecorded check reports recorded counts
 *   instead of erasing evidence with bare "Proof incomplete."
 * - delivered quest with all planned/asked rows verified + extra unrecorded check keeps "N of N verified."
 * - delivered quest with leftover waits/runs proofs never claims "Checks pending." (distinguishes pending vs historical)
 * - delivered quest with picture-only proof reports pictures saved + no command checks (not active "Proof incomplete.")
 * - delivered quest with a real failed proof STILL reports "A check failed." and blocker (never mutes real failures)
 * - QuestFindings distinguishes all-cleared historical findings from open "Problems found"
 * - ProofOverview on a delivered quest marks leftover waits/runs rows as unrun, not active "Checks pending"
 */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { liveProof } from "../../src/live-proof.ts"
import { say } from "../../src/status.ts"
import type { Proof, Project, Quest, Task } from "../../src/types.ts"
import { buildWounds } from "../../src/web/game/fight.tsx"
import { QuestFindings } from "../../src/web/game/quest-summary.tsx"
import { ProofOverview } from "../../src/web/game/quest/proof-overview.tsx"
import { questSummary } from "../../src/web/game/quest/summary.ts"
import { QuestSummary } from "../../src/web/game/quest/summary.tsx"

const NOW = Date.parse("2026-07-01T12:00:00Z")
const COMMIT = "a".repeat(40)
const LIVE_URL = "https://harbor.example.invalid/health"

const project: Project = {
  id: "harbor",
  name: "Harbor",
  url: "https://example.invalid/harbor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  live: LIVE_URL,
  models: {
    god: "atelier/quill:high",
    leader: "atelier/quill:high",
    party: "atelier/spark:medium",
    judge: "atelier/quill:high",
    helper: "atelier/reed:low",
  },
  fallback: "ask",
}

const okCmd = (id: string, cmd: string): Proof => ({
  id,
  state: "ok",
  what: { run: cmd },
  now: { key: id, commit: COMMIT, tree: COMMIT, code: 0, ms: 4200, at: NOW - 60_000, server: "north", last: "ok" },
})

const unrecordedCmd = (id: string, cmd: string): Proof => ({
  id,
  state: "none",
  what: { run: cmd },
  why: "Timed out during optional full suite.",
})

const baseDelivered: Quest = {
  id: "q-deliv-1",
  n: 190,
  project: project.id,
  title: "Move Agents beside Settings in footer",
  goal: "Place Agents beside Settings in the footer.",
  state: "delivered",
  small: true,
  round: 2,
  at: NOW - 30 * 60_000,
  ended: NOW - 5 * 60_000,
  commit: COMMIT,
  liveProof: liveProof(COMMIT, NOW - 5 * 60_000, LIVE_URL),
  shots: [{ id: "shot-1", what: "Footer layout at 390px", by: "judge" }],
  findings: [{ n: 1, weight: "must", text: "Phone label measurement was off by 2px.", open: false, rounds: [1] }],
}

const doneTask: Task = {
  id: "t-deliv-1",
  quest: baseDelivered.id,
  n: 1,
  title: "Move footer button",
  brief: "Move footer button.",
  after: [],
  state: "done",
  tries: 2,
  result: "Sent the phone label measurement correction.",
}

// 1. Delivered quest with 4 verified checks + 1 timed-out/unrecorded check linked to the wish row
//    preserves the recorded check evidence instead of saying bare "Pictures available. · Proof incomplete."
{
  const proofs = [
    okCmd("P0", "bun deploy/tests/starts.ts"),
    okCmd("P2", "bun deploy/tests/world.ts"),
    okCmd("P3", "bun deploy/tests/product-docs.ts"),
    okCmd("P5", "bun deploy/tests/coverage.ts"),
    unrecordedCmd("P6", "bun run check"),
  ]
  const q: Quest = {
    ...baseDelivered,
    proofs,
    asked: [{ of: 1, there: true, what: "Place Agents beside Settings", saw: "Verified.", proofs: ["P0", "P2", "P3", "P5", "P6"] }],
  }
  const s = questSummary({ q, tasks: [doneTask], status: say(q, [doneTask], { live: LIVE_URL }), connected: true })
  assert.equal(s.progress, "This quest is live.")
  assert.equal(s.proof, "Pictures available. · 4 of 5 checks passed · 1 optional check timed out.")
  assert.ok(!s.proof.includes("Proof incomplete"), "must not erase 4 passing checks with bare Proof incomplete")
  assert.ok(!s.proof.includes("verified"), "partial check set must not falsely claim verified")
  assert.equal(s.blocker, "", "non-failed historical partiality must not invent a failure blocker")

  const html = renderToStaticMarkup(createElement(QuestSummary, {
    q,
    tasks: [doneTask],
    status: say(q, [doneTask], { live: LIVE_URL }),
    connected: true,
    variant: "victory",
  }))
  assert.ok(html.includes('data-field="proof" data-tone="calm"'), "partial historical proof must stay calm, never falsely done")
}

// 2. Delivered quest where all asked rows ARE verified (1 of 1) plus one extra unlinked/unrecorded check in q.proofs
//    must keep "1 of 1 verified." alongside noting the extra unrecorded check.
{
  const proofs = [
    okCmd("P0", "bun deploy/tests/starts.ts"),
    unrecordedCmd("P6", "bun run check"),
  ]
  const q: Quest = {
    ...baseDelivered,
    proofs,
    asked: [{ of: 1, there: true, what: "Place Agents beside Settings", saw: "Verified.", proofs: ["P0"] }],
  }
  const s = questSummary({ q, tasks: [doneTask], connected: true })
  assert.equal(s.proof, "Pictures available. · 1 of 1 verified · 1 optional check timed out.")
}

// 3. Delivered quest with leftover waits/runs proofs must NEVER say "Checks pending." (pending vs historical).
{
  const pendingProof: Proof = { id: "P9", state: "waits", what: { run: "bun deploy/tests/extra.ts" } }
  const q: Quest = {
    ...baseDelivered,
    shots: undefined,
    proofs: [pendingProof],
    asked: [{ of: 1, there: true, what: "Place Agents beside Settings", saw: "", proofs: ["P9"] }],
  }
  const s = questSummary({ q, tasks: [doneTask], connected: true })
  assert.ok(!/pending/i.test(s.proof), `delivered quest must never say Checks pending, got: ${s.proof}`)
  assert.equal(s.proof, "Historical proof incomplete.")

  const overviewHtml = renderToStaticMarkup(createElement(ProofOverview, {
    quest: q,
    project,
    tasks: [doneTask],
    headingRef: { current: null },
    onQuest: () => {},
  }))
  assert.ok(!overviewHtml.includes("Checks pending"), "delivered ProofOverview must not claim Checks pending")
  assert.ok(overviewHtml.includes("1 unrun"), "delivered ProofOverview must label leftover waits/runs as unrun")
  assert.ok(overviewHtml.includes("Proof incomplete"), "delivered ProofOverview must keep incomplete verdict")
}

// 4. Delivered small visible quest with only saved picture evidence does not say "Proof incomplete."
{
  const pic: Proof = { id: "P1", state: "none", what: { picture: "Footer screenshot" }, shot: "shot-1" }
  const q: Quest = {
    ...baseDelivered,
    proofs: [pic],
    asked: [{ of: 1, there: true, what: "Footer screenshot", saw: "Looks good", proofs: ["P1"] }],
  }
  const s = questSummary({ q, tasks: [doneTask], connected: true })
  assert.equal(s.proof, "Pictures available. · No command checks recorded.")
  assert.ok(!s.proof.includes("verified"), "picture-only proof must never claim verified")
}

// 5. Real failed proof on a delivered quest is NEVER muted.
{
  const failed: Proof = {
    id: "P-bad",
    state: "bad",
    what: { run: "bun deploy/tests/footer.ts" },
    why: "Footer label clipped.",
  }
  const q: Quest = {
    ...baseDelivered,
    proofs: [okCmd("P0", "bun deploy/tests/starts.ts"), failed],
    asked: [{ of: 1, there: true, what: "Footer", saw: "", proofs: ["P0", "P-bad"] }],
  }
  const s = questSummary({ q, tasks: [doneTask], connected: true })
  assert.match(s.proof, /A check failed\./, "real failure must remain visible in proof line")
  assert.equal(s.blocker, "A check failed.", "real failure must remain visible as blocker")
  assert.equal(s.next, "Review the outstanding issue in Proof.")
}

// 6. QuestFindings: all-cleared findings say "Cleared problems" (not "Problems found"),
//    while open findings keep "Problems found".
{
  const clearedWounds = buildWounds(baseDelivered, [doneTask])
  const clearedHtml = renderToStaticMarkup(createElement(QuestFindings, { quest: baseDelivered, wounds: clearedWounds }))
  assert.ok(clearedHtml.includes("Cleared problems"), "all-cleared findings must not headline as Problems found")
  assert.ok(!clearedHtml.includes("Problems found"), "all-cleared findings must not shout Problems found")
  assert.ok(clearedHtml.includes("1 cleared in earlier review"), "cleared count and review context must be preserved")

  const openQuest: Quest = {
    ...baseDelivered,
    state: "working",
    findings: [
      { n: 1, weight: "must", text: "Cleared issue.", open: false, rounds: [1] },
      { n: 2, weight: "must", text: "Still broken.", open: true, rounds: [2] },
    ],
  }
  const openWounds = buildWounds(openQuest, [doneTask])
  const openHtml = renderToStaticMarkup(createElement(QuestFindings, { quest: openQuest, wounds: openWounds }))
  assert.ok(openHtml.includes("Problems found"), "open findings must keep Problems found heading")
  assert.ok(openHtml.includes("Still broken."), "open finding text must remain visible")
  assert.ok(openHtml.includes("Cleared (1)"), "mixed open+cleared findings keep cleared count")
}

console.log("Delivered proof and cleared-findings regression checks passed.")
