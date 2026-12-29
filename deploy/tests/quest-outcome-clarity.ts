/**
 * Red/green regression test for post-delivery quest outcome clarity:
 * 1. VictoryHero never renders raw 64-char SHA-256 hashes, raw proof logs, or code/type dumps as the headline.
 * 2. Full raw q.built is preserved verbatim inside folded Verification details (easy to reach, no data loss).
 * 3. QuestSummary never duplicates a raw SHA, never emits capitalized SHA-256 ("Cb05..."),
 *    never falls back to a last repair task note as "Changed: Task finished · ..." on delivered quests,
 *    and never duplicates the VictoryHero fallback sentence in Progress.
 * 4. Unlinked extra checks explain WHY they are incomplete (optional not runnable, optional timed out,
 *    extra timed out, extra not run, extra not recorded) without inventing "optional" when not stated.
 * 5. Linked partial proof (e.g. 4 of 5 checks passed + 1 missing) names what is missing instead of bare "Partial proof.",
 *    accounts for saved pictures accurately, keeps calm tone (never falsely green/verified), and never mutes real failures.
 * 6. ProofOverview agrees with QuestSummary when an unlinked check failed or is missing/optional/not runnable.
 */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { liveProof } from "../../src/live-proof.ts"
import { say } from "../../src/status.ts"
import type { Proof, Project, Quest, Task } from "../../src/types.ts"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { ProofOverview } from "../../src/web/game/quest/proof-overview.tsx"
import { questSummary } from "../../src/web/game/quest/summary.ts"
import { QuestSummary } from "../../src/web/game/quest/summary.tsx"
import { hasCodeWords, cleanPlain } from "../../src/web/game/glance/text.ts"
import { leaders, NOW, titleOf } from "../made-up.ts"

const SHA256 = "cb05cfbd4c5b0f0b77f61c5380eb1a9b1be67f8ab2510b708e8e7d5d69e182cf"
const SHA40 = "a".repeat(40)
const LIVE_URL = "https://ichor.mariogk.com/health"

const project: Project = {
  id: "ichor",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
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
  now: { key: id, commit: SHA40, tree: SHA40, code: 0, ms: 4200, at: NOW - 60_000, server: "delta", last: "ok" },
})

const unrecorded = (id: string, cmd: string, why?: string): Proof => ({
  id,
  state: "none",
  what: { run: cmd },
  ...(why !== undefined ? { why } : {}),
})

const repairTask = (questId: string, result: string): Task => ({
  id: `t-${questId}`,
  quest: questId,
  n: 1,
  title: "Repair finding",
  brief: "Fix review issue.",
  after: [],
  state: "done",
  tries: 2,
  result,
})

function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replace(/\s+/g, " ")
    .trim()
}

function renderVictory(q: Quest, tasks: Task[], proj: Project = project): string {
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks,
    project: proj,
    leaders,
    users: [],
    media: [],
    usualMap: {},
    titleOf,
    backTo: `w/${proj.id}/board`,
    backLabel: "Back",
    backShort: "Board",
    now: NOW,
    connected: true,
    tell: () => true,
    agents: [],
  }))
}

function heroHeadline(html: string): string {
  const m = html.match(/class="jf-v-new"[^>]*>([\s\S]*?)<\/(?:div|p)>/)
  return m ? plainText(m[1]!) : ""
}

function verificationDetailsHtml(html: string): string {
  const m = html.match(/<summary[^>]*>[\s\S]*?Verification details[\s\S]*?<\/summary>([\s\S]*?)<\/details>/)
  return m ? m[1]! : ""
}

function summaryField(html: string, field: string): string | undefined {
  const re = new RegExp(`<div[^>]*data-field="${field}"[^>]*>(?:(?!<\\/div>)[\\s\\S])*?<dd[^>]*>([\\s\\S]*?)<\\/dd>`)
  const m = html.match(re)
  return m ? plainText(m[1]!) : undefined
}

const failures: string[] = []
function check(name: string, fn: () => void) {
  try { fn() } catch (e) { failures.push(`FAIL ${name}: ${(e as Error).message}`) }
}

// 1. SHA-256 detection in glance/text.ts
check("sha256-detected", () => {
  assert.equal(hasCodeWords(SHA256), true, "64-char SHA-256 must be recognized as code")
  assert.equal(cleanPlain(SHA256), "", "bare 64-char SHA-256 must not be capitalized as prose")
})

// 2. #152: Delivered quest where q.built is literally a 64-char SHA-256 hash
check("q152-raw-sha-hero-and-summary", () => {
  const q152: Quest = {
    id: "q-152",
    n: 152,
    project: project.id,
    title: "Handle omitted background-task fields in historical worker checks",
    goal: "Handle omitted background-task fields cleanly.",
    state: "delivered",
    round: 3,
    at: NOW - 40 * 60_000,
    ended: NOW - 5 * 60_000,
    commit: SHA256,
    built: SHA256,
    findings: [
      { n: 1, weight: "must", text: "Issue 1", open: false, rounds: [1] },
      { n: 2, weight: "must", text: "Issue 2", open: false, rounds: [2] },
      { n: 3, weight: "must", text: "Issue 3", open: false, rounds: [2] },
    ],
    proofs: [
      okCmd("P1", "bun deploy/tests/worker-history.ts"),
      okCmd("P2", "bun deploy/tests/worker-schema.ts"),
      unrecorded("P3", "bun run extra-suite"),
    ],
    asked: [
      { of: 1, there: true, what: "Omitted fields handled", saw: "Verified.", proofs: ["P1"] },
      { of: 2, there: true, what: "Historical checks pass", saw: "Verified.", proofs: ["P2"] },
    ],
  }
  const projNoLive = { ...project, live: undefined }
  const html = renderVictory(q152, [], projNoLive)
  const head = heroHeadline(html)
  assert.ok(!head.toLowerCase().includes(SHA256.slice(0, 12)), `hero must not show raw SHA-256, got: ${head}`)
  assert.equal(head, "The changes are in the repository.")
  assert.equal(summaryField(html, "changed"), undefined, "summary Changed must not repeat raw/capitalized SHA-256")
  assert.equal(summaryField(html, "progress"), undefined, "summary Progress must not duplicate hero headline")
  const proofText = summaryField(html, "proof") ?? ""
  assert.match(proofText, /2 of 2 verified/)
  assert.match(proofText, /1 extra check not recorded/)
  assert.ok(!proofText.includes("Extra check unrecorded"), "must replace unexplained Extra check unrecorded")
  const details = plainText(verificationDetailsHtml(html))
  assert.ok(details.includes(SHA256), "full raw SHA-256 must stay preserved in Verification details")
  assert.ok(html.includes('data-field="proof" data-tone="calm"'), "unrecorded extra check must stay calm, not green")
})

// 3. #190: Live quest where q.built is dense raw proof logs + unlinked optional check not runnable
check("q190-raw-logs-and-optional-unrunnable", () => {
  const rawLogs = "Recorded proof: P0 starts.ts exit 0 (14.8s); P2 world.ts exit 0 (28.3s); P3 product-docs.ts exit 0 (12.6s); P5 admin-coverage.ts exit 0 (13.6s); tsc diagnostics none at c4294c71c. P6 bun run check timed out at 240.6s with an unrelated test."
  const q190: Quest = {
    id: "q-190",
    n: 190,
    project: project.id,
    title: "Move Agents beside Settings in the navigation footer",
    goal: "Place Agents beside Settings in the footer.",
    state: "delivered",
    small: true,
    round: 2,
    at: NOW - 2 * 3600_000,
    ended: NOW - 5 * 60_000,
    commit: SHA40,
    liveProof: liveProof(SHA40, NOW - 5 * 60_000, LIVE_URL),
    built: rawLogs,
    shots: [{ id: "s1", what: "Footer at 390px", by: "judge" }],
    proofs: [
      okCmd("P0", "bun deploy/tests/starts.ts"),
      okCmd("P2", "bun deploy/tests/world.ts"),
      unrecorded("P6", "bun deploy/tests/optional-browser.ts", "Optional check was not runnable without browser display."),
    ],
    asked: [
      { of: 1, there: true, what: "Startup passes", saw: "Verified.", proofs: ["P0"] },
      { of: 2, there: true, what: "World layout passes", saw: "Verified.", proofs: ["P2"] },
    ],
  }
  const tasks = [repairTask(q190.id, "Sent the phone label measurement correction.")]
  const html = renderVictory(q190, tasks)
  const head = heroHeadline(html)
  assert.ok(!/exit 0|starts\.ts|tsc diagnostics|Recorded proof/i.test(head), `hero must not show raw proof logs, got: ${head}`)
  assert.equal(head, "This quest is live.")
  assert.equal(summaryField(html, "changed"), undefined, "delivered quest must not fall back to last repair task note")
  assert.equal(summaryField(html, "progress"), undefined, "summary Progress must not duplicate hero headline")
  assert.equal(summaryField(html, "proof"), "Pictures available. · 2 of 2 verified · 1 optional check couldn't run.")
  const details = plainText(verificationDetailsHtml(html))
  assert.ok(details.includes("P6 bun run check timed out"), "raw q.built must stay preserved verbatim in Verification details")

  const overview = renderToStaticMarkup(createElement(ProofOverview, {
    quest: q190, project, tasks, headingRef: { current: null }, onQuest: () => {},
  }))
  assert.ok(overview.includes("2 of 2 proven"), "ProofOverview preserves 2 of 2 proven")
  assert.ok(overview.includes("1 optional check couldn&#x27;t run") || overview.includes("1 optional check couldn't run"), "ProofOverview explains unlinked optional check consistently")
})

// 4. #111: Live quest where q.built is dense C# code + 4 of 5 checks passed + 1 optional timeout (and 1 non-optional timeout)
check("q111-code-dump-and-partial-proof-explained", () => {
  const rawCode = "ListPage<TRow>.FilteredTotalMinor (WhenWritingNull) is populated by all three ListPayables paths for null/Open/Partial status filters (0 if empty, null for Paid/Void) using the full authorized filtered query before pagination;"
  const q111: Quest = {
    id: "q-111",
    n: 111,
    project: project.id,
    title: "Ticket #16 — Financeiro · Total de contas a pagar conforme filtros",
    goal: "Show filtered payables total.",
    state: "delivered",
    round: 3,
    at: NOW - 17 * 3600_000,
    ended: NOW - 10 * 60_000,
    commit: SHA40,
    liveProof: liveProof(SHA40, NOW - 10 * 60_000, LIVE_URL),
    built: rawCode,
    proofs: [
      okCmd("P0", "dotnet test a"),
      okCmd("P1", "dotnet test b"),
      okCmd("P2", "dotnet test c"),
      okCmd("P3", "dotnet test d"),
      unrecorded("P4", "dotnet test slow-e2e", "Timed out after 240s."),
    ],
    asked: [{ of: 1, there: true, what: "Filtered totals match", saw: "Verified.", proofs: ["P0", "P1", "P2", "P3", "P4"] }],
  }
  const tasks = [repairTask(q111.id, "Conflitos resolvidos e commit enviado à branch, preservando o totalizador e o scroll infinito.")]
  const html = renderVictory(q111, tasks)
  const head = heroHeadline(html)
  assert.ok(!/ListPage|FilteredTotalMinor|WhenWritingNull/i.test(head), `hero must not show raw code dump, got: ${head}`)
  assert.equal(head, "This quest is live.")
  assert.equal(summaryField(html, "changed"), undefined, "delivered quest must not emit Portuglish repair task fallback")
  const proofText = summaryField(html, "proof") ?? ""
  assert.equal(proofText, "4 of 5 checks passed · 1 check timed out.")
  assert.ok(!proofText.includes("Partial proof"), "must explain what is missing instead of bare Partial proof")
  assert.ok(!/optional/i.test(proofText), "must NOT invent 'optional' when p.why does not say optional")
  assert.ok(!/verified/i.test(proofText), "linked partial proof must never claim verified")
  const details = plainText(verificationDetailsHtml(html))
  assert.ok(details.includes("FilteredTotalMinor"), "raw technical note must stay preserved in Verification details")

  // Same case when the 5th check explicitly says optional + not runnable
  const q111Opt: Quest = {
    ...q111,
    proofs: [
      ...q111.proofs!.slice(0, 4),
      unrecorded("P4", "dotnet test optional-ui", "Optional UI check not runnable on Linux worker."),
    ],
  }
  const sOpt = questSummary({ q: q111Opt, tasks, status: say(q111Opt, tasks, { live: LIVE_URL }), connected: true })
  assert.equal(sOpt.proof, "4 of 5 checks passed · 1 optional check couldn't run.")

  // ProofOverview also shows the concrete breakdown for linked partial proof
  const ov = renderToStaticMarkup(createElement(ProofOverview, {
    quest: q111Opt, project, tasks, headingRef: { current: null }, onQuest: () => {},
  }))
  assert.ok(ov.includes("Proof incomplete"), "ProofOverview must stay incomplete when a linked check did not run")
  assert.ok(ov.includes("4 of 5 checks passed"), "ProofOverview shows passing command count")
  assert.ok(ov.includes("1 optional check couldn&#x27;t run") || ov.includes("1 optional check couldn't run"), "ProofOverview explains why check is missing")
  assert.ok(!ov.includes("FilteredTotalMinor"), "ProofOverview must not render raw C# code dump as its summary line")
})

// 5. Unlinked FAILED check is NEVER hidden by ProofOverview ("All checks proven") or QuestSummary
check("unlinked-failed-check-never-hidden", () => {
  const failed: Proof = { id: "P-bad", state: "bad", what: { run: "bun deploy/tests/regress.ts" }, why: "Crash on empty input." }
  const qBad: Quest = {
    id: "q-bad",
    n: 201,
    project: project.id,
    title: "Save empty drafts",
    goal: "Save empty drafts.",
    state: "delivered",
    round: 1,
    at: NOW - 10 * 60_000,
    ended: NOW - 60_000,
    commit: SHA40,
    liveProof: liveProof(SHA40, NOW - 60_000, LIVE_URL),
    proofs: [okCmd("P1", "bun test a"), failed],
    asked: [{ of: 1, there: true, what: "Empty draft saves", saw: "Verified.", proofs: ["P1"] }],
  }
  const ov = renderToStaticMarkup(createElement(ProofOverview, {
    quest: qBad, project, tasks: [], headingRef: { current: null }, onQuest: () => {},
  }))
  assert.ok(ov.includes("A proof check failed"), "ProofOverview must surface an unlinked failed check")
  assert.ok(!ov.includes("All checks proven"), "ProofOverview must never claim All checks proven when an unlinked check failed")
  assert.ok(ov.includes("1 failed"), "ProofOverview counts the failed unlinked check")
  assert.ok(ov.includes('data-result="failed" style="flex:1"'), "ProofOverview meter must show failed unlinked check segment instead of 100% green")
  const s = questSummary({ q: qBad, tasks: [], connected: true })
  assert.match(s.proof, /A check failed\./)
  assert.equal(s.blocker, "A check failed.")
})

// 6. Saved picture + command checks denominator stays honest (3 cmd passed + 1 pic saved + 1 timed out => 3 of 4 checks passed)
check("picture-plus-command-denominator", () => {
  const pic: Proof = { id: "P-pic", state: "none", what: { picture: "Screen" }, shot: "shot-1" }
  const qMix: Quest = {
    id: "q-mix",
    n: 202,
    project: project.id,
    title: "Mix proof",
    goal: "Mix proof.",
    state: "delivered",
    round: 1,
    at: NOW - 10 * 60_000,
    ended: NOW - 60_000,
    proofs: [
      okCmd("P1", "a"), okCmd("P2", "b"), okCmd("P3", "c"),
      pic,
      unrecorded("P4", "d", "Timed out after 60s."),
    ],
    asked: [{ of: 1, there: true, what: "Mix", saw: "", proofs: ["P1", "P2", "P3", "P-pic", "P4"] }],
  }
  const s = questSummary({ q: qMix, tasks: [], connected: true })
  assert.equal(s.proof, "Pictures available. · 3 of 4 checks passed · 1 check timed out.")
})

// 7. Clean q.customers wins over raw q.built while still preserving raw q.built in Verification details
check("clean-customers-beats-raw-built", () => {
  const qCust: Quest = {
    id: "q-cust",
    n: 203,
    project: project.id,
    title: "Cleaner footer",
    goal: "Move Agents beside Settings.",
    customers: "Agents now sits beside Settings in the footer.",
    built: "Recorded proof: P0 starts.ts exit 0 (14.8s); tsc diagnostics none.",
    state: "delivered",
    round: 1,
    at: NOW - 10 * 60_000,
    ended: NOW - 60_000,
    commit: SHA40,
    liveProof: liveProof(SHA40, NOW - 60_000, LIVE_URL),
    proofs: [okCmd("P0", "bun test")],
    asked: [{ of: 1, there: true, what: "Footer moved", saw: "Verified.", proofs: ["P0"] }],
  }
  const html = renderVictory(qCust, [])
  assert.equal(heroHeadline(html), "Agents now sits beside Settings in the footer.")
  assert.match(summaryField(html, "changed") ?? "", /^Delivered · Agents now sits beside Settings in the footer/)
  assert.ok(plainText(verificationDetailsHtml(html)).includes("Recorded proof: P0 starts.ts exit 0"))
})

// 8. Restricted/guest views never leak raw p.why text
check("restricted-never-leaks-proof-why", () => {
  const qPriv: Quest = {
    id: "q-priv",
    n: 204,
    project: project.id,
    title: "Private check",
    goal: "Private check.",
    state: "delivered",
    round: 1,
    at: NOW - 10 * 60_000,
    ended: NOW - 60_000,
    may: [],
    proofs: [
      okCmd("P1", "secret-cmd"),
      unrecorded("P2", "secret-opt", "Optional check not runnable on SECRET_HOST token=xyz."),
    ],
    asked: [{ of: 1, there: true, what: "Private", saw: "", proofs: ["P1"] }],
  }
  const s = questSummary({ q: qPriv, tasks: [], guest: true, connected: true })
  assert.equal(s.proof, "1 of 1 verified · 1 optional check couldn't run.")
  assert.doesNotMatch(s.proof, /SECRET_HOST|token|xyz|secret-opt|secret-cmd/i)
})

// 9. Tone of proof row stays calm (never green) whenever any extra/partial/unrun check remains
check("proof-tone-never-falsely-done", () => {
  for (const [label, proofs, askedIds] of [
    ["extra-optional", [okCmd("P1", "a"), unrecorded("P2", "b", "Optional check not runnable.")], ["P1"]],
    ["extra-timeout", [okCmd("P1", "a"), unrecorded("P2", "b", "Timed out.")], ["P1"]],
    ["extra-unrecorded", [okCmd("P1", "a"), unrecorded("P2", "b")], ["P1"]],
    ["partial-linked", [okCmd("P1", "a"), unrecorded("P2", "b", "Timed out.")], ["P1", "P2"]],
  ] as const) {
    const q: Quest = {
      id: `q-tone-${label}`,
      n: 210,
      project: project.id,
      title: "Tone check",
      goal: "Tone check.",
      state: "delivered",
      round: 1,
      at: NOW - 10 * 60_000,
      ended: NOW - 60_000,
      proofs: [...proofs],
      asked: [{ of: 1, there: true, what: "Check", saw: "", proofs: [...askedIds] }],
    }
    const html = renderToStaticMarkup(createElement(QuestSummary, { q, tasks: [], connected: true, variant: "victory" }))
    assert.ok(html.includes('data-field="proof" data-tone="calm"'), `${label}: expected calm tone, got ${html}`)
  }
  const qOk: Quest = {
    id: "q-tone-ok",
    n: 211,
    project: project.id,
    title: "All good",
    goal: "All good.",
    state: "delivered",
    round: 1,
    at: NOW - 10 * 60_000,
    ended: NOW - 60_000,
    proofs: [okCmd("P1", "a")],
    asked: [{ of: 1, there: true, what: "Check", saw: "", proofs: ["P1"] }],
  }
  const okHtml = renderToStaticMarkup(createElement(QuestSummary, { q: qOk, tasks: [], connected: true, variant: "victory" }))
  assert.ok(okHtml.includes('data-field="proof" data-tone="done"'), "complete verified proof must get done tone")
})

// 10. Leftover waits/runs on delivered quest says "not run", never "pending"
check("delivered-leftover-waits-says-not-run", () => {
  const qWait: Quest = {
    id: "q-wait-deliv",
    n: 212,
    project: project.id,
    title: "Leftover wait",
    goal: "Leftover wait.",
    state: "delivered",
    round: 1,
    at: NOW - 10 * 60_000,
    ended: NOW - 60_000,
    proofs: [okCmd("P1", "a"), { id: "P2", state: "waits", what: { run: "b" } }],
    asked: [{ of: 1, there: true, what: "Check", saw: "", proofs: ["P1"] }],
  }
  const s = questSummary({ q: qWait, tasks: [], connected: true })
  assert.equal(s.proof, "1 of 1 verified · 1 extra check not run.")
  assert.ok(!/pending/i.test(s.proof))
})

// 11. "could not run" / "couldn't run" phrasing maps accurately without overstating "optional"
check("could-not-run-wording", () => {
  const mk = (why: string): Quest => ({
    id: "q-cnr",
    n: 213,
    project: project.id,
    title: "Browser check",
    goal: "Browser check.",
    state: "delivered",
    round: 1,
    at: NOW - 10 * 60_000,
    ended: NOW - 60_000,
    proofs: [okCmd("P1", "a"), unrecorded("P2", "b", why)],
    asked: [{ of: 1, there: true, what: "Check", saw: "", proofs: ["P1"] }],
  })
  assert.equal(
    questSummary({ q: mk("Optional WebKit check could not run on this worker."), tasks: [], connected: true }).proof,
    "1 of 1 verified · 1 optional check couldn't run.",
  )
  assert.equal(
    questSummary({ q: mk("Check could not run because display was absent."), tasks: [], connected: true }).proof,
    "1 of 1 verified · 1 extra check couldn't run.",
  )
})

if (failures.length) {
  console.error(`RED: ${failures.length} check(s) failed:\n` + failures.join("\n"))
  process.exit(1)
}
console.log("GREEN: all quest outcome clarity checks passed.")
