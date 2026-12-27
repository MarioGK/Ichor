/** Offline regression tests for deploy/flash-usage.ts (no server or credentials required). */
import { deepStrictEqual, equal, match, ok } from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { API_FLASH, FLASH_ANGEL, OPEN_CODE_FLASH } from "../../src/model-list.ts"
import type { Happened, Project } from "../../src/types.ts"
import type { FlashUsageFixture, FlashUsageQuest, FlashUsageReport } from "../flash-usage.ts"

ok(await Bun.file(new URL("../flash-usage.ts", import.meta.url)).exists(), "The Flash worker usage report must be available")
const {
  analyzeFlashUsage,
  collectFromApi,
  formatFlashUsageReport,
  parseDurationMs,
  parseTimestampMs,
  runCli,
} = await import("../flash-usage.ts")

const H = 60 * 60 * 1000
const M = 60 * 1000
const CUTOFF = Date.parse("2026-12-26T18:00:00.000Z")
const WINDOW = 24 * H

const baseModels = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: FLASH_ANGEL,
  helper: "claudeAgent/claude-haiku-5-5:low",
}

const ichorProject: Project = {
  id: "ichor",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: baseModels,
  allowed: { party: [FLASH_ANGEL, "antigravity/gemini-4-neon:high"] },
}

const brytaProject: Project = {
  id: "bryta",
  name: "Bryta",
  url: "https://example.invalid/bryta.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { ...baseModels, party: "antigravity/gemini-4-neon:high" },
}

const otherProject: Project = {
  id: "other",
  name: "Other",
  url: "https://example.invalid/other.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: baseModels,
}

// 1. Parsing and CLI help / validation (no credentials needed for --help or --fixture).
equal(parseDurationMs("24h"), 24 * H)
equal(parseDurationMs("60m"), H)
equal(parseDurationMs("7d"), 7 * 24 * H)
equal(parseDurationMs("1.5h"), 90 * M)
equal(parseDurationMs("5000"), 5000)
equal(parseTimestampMs("2026-12-26T18:00:00Z"), CUTOFF)
equal(parseTimestampMs(String(CUTOFF)), CUTOFF)

const helpRes = await runCli(["--help"], {})
equal(helpRes.code, 0)
match(helpRes.stdout, /--cutoff/)
match(helpRes.stdout, /--window/)
match(helpRes.stdout, /--fixture/)
match(helpRes.stdout, /Ichor/)
match(helpRes.stdout, /Bryta/)
match(helpRes.stdout, /deepSeekWork/)
match(helpRes.stdout, /account-qualified/i)
match(helpRes.stdout, /Queued-before/i)
match(helpRes.stdout, /Zero worker starts/i)

const missingCutoff = await runCli(["--window", "24h"], {})
equal(missingCutoff.code, 2)
match(missingCutoff.stderr, /--cutoff/)

const missingKey = await runCli(["--cutoff", String(CUTOFF)], { HOME: "/nonexistent-ichor-test-home" })
equal(missingKey.code, 2)
match(missingKey.stderr, /--fixture/)

// 2. Main deterministic fixture covering:
//    - Multiple Flash starts on the same server (no deepSeekWork per-server dedup)
//    - Account-qualified routes preserved separately (cliproxy, opencode-go, cliproxyapi, direct deepseek)
//    - Exact exclusions: planning, Angel, check, non-task begun, merge tasks, proposed-only tasks,
//      incomplete begun events, duplicate begun records, outside-window events, other workspace
//    - Retries separated from initial starts (including retry across cutoff)
//    - Roles separated (builder, scout, tester, repair, unknown pre-large)
//    - Queued-before and started-after work distinguished from post-cutoff tasks & post-cutoff repairs
//    - Zero denominators & Bryta provider block surfaced read-only
//    - Missing/inaccessible workspace reported without inventing zeroes
const qIchorBeforeAndRetry: FlashUsageQuest = {
  id: "q-ichor-1",
  n: 101,
  project: "ichor",
  title: "Pre-cutoff quest with queued task and cross-cutoff retry",
  goal: "Exercise before/after windows, retries, queued tasks, and exclusions",
  state: "delivered",
  round: 2,
  at: CUTOFF - 10 * H,
  ended: CUTOFF + 3 * H,
  events: [
    // Outside before window (older than 24h before cutoff): still counts as attempt #1 for task 6!
    { at: CUTOFF - 30 * H, what: "begun", n: 6, server: "gamma", model: "claudeAgent/claude-opus-5-6:medium" },
    { at: CUTOFF - 29 * H, what: "again", n: 6, who: "task", cause: "fault" },
    // Planning, Angel, helper check, non-task begun — all excluded
    { at: CUTOFF - 9 * H, what: "leader", server: "beta", model: "claudeAgent/claude-opus-5-6:high" },
    { at: CUTOFF - 8 * H, what: "planned" },
    // Task 1 (builder): initial start in before window (Opus), fails before cutoff, retries in after (CLI Proxy Flash)
    { at: CUTOFF - 6 * H, what: "begun", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:medium" },
    // Exact duplicate record of task 1's before start — deduplicated
    { at: CUTOFF - 6 * H, what: "begun", n: 1, server: "gamma", model: "claudeAgent/claude-opus-5-6:medium" },
    { at: CUTOFF - 5 * H, what: "check", n: 1, server: "gamma", model: "claudeAgent/claude-haiku-5-5:low" },
    { at: CUTOFF - 4 * H, what: "again", n: 1, who: "task", cause: "fault" },
    // Task 6 (builder): retry in before window (attempt #2 because attempt #1 was at cutoff - 30h)
    { at: CUTOFF - 3 * H, what: "begun", n: 6, server: "delta", model: `${OPEN_CODE_FLASH}:medium` },
    { at: CUTOFF - 2 * H, what: "done", n: 6, server: "delta" },
    // Merge task 9 — excluded even though it has a begun event
    { at: CUTOFF - 2 * H + 10 * M, what: "begun", n: 9, server: "gamma", model: "claudeAgent/claude-opus-5-6:high", why: "The Leader’s model resolves the merge." },
    // Angel review — excluded
    { at: CUTOFF - 1 * H, what: "judge", n: 1, server: "beta", model: FLASH_ANGEL },
    // Non-task begun — excluded
    { at: CUTOFF - 30 * M, what: "begun", n: 1, who: "judge", server: "beta", model: FLASH_ANGEL },
    // After window:
    // Task 1 retries with CLI Proxy Flash (attempt #2, queued before cutoff via again at cutoff - 4h)
    { at: CUTOFF + 10 * M, what: "begun", n: 1, server: "gamma", model: `${FLASH_ANGEL}:high` },
    { at: CUTOFF + 20 * M, what: "done", n: 1, server: "gamma" },
    // Task 2 (builder): planned at cutoff - 8h, first start in after window -> queuedBeforeCutoff = true
    { at: CUTOFF + 15 * M, what: "begun", n: 2, server: "gamma", model: `${FLASH_ANGEL}:medium` },
    { at: CUTOFF + 25 * M, what: "done", n: 2, server: "gamma" },
    // Task 7 (builder): direct DeepSeek route (not OpenCode Go Flash) -> counted in totalStarts, NOT flashStarts
    { at: CUTOFF + 30 * M, what: "begun", n: 7, server: "delta", model: "deepseek/deepseek-v4.1-flash:low" },
    // Angel sends quest back AFTER cutoff, then repair task 5 runs AFTER cutoff -> queuedBeforeCutoff = false
    { at: CUTOFF + 40 * M, what: "back", server: "beta", model: FLASH_ANGEL },
    { at: CUTOFF + 45 * M, what: "begun", n: 5, server: "gamma", model: `${API_FLASH}:low` },
    // Incomplete begun inside window (missing model) — excluded & marks workspace partial
    { at: CUTOFF + 50 * M, what: "begun", n: 8, server: "gamma" },
  ],
  tasks: [
    { id: "q-ichor-1-1", quest: "q-ichor-1", n: 1, title: "Task 1", brief: "b", role: "builder", model: FLASH_ANGEL, after: [], state: "done", tries: 2 },
    { id: "q-ichor-1-2", quest: "q-ichor-1", n: 2, title: "Task 2", brief: "b", role: "builder", model: FLASH_ANGEL, after: [1], state: "done", tries: 1 },
    { id: "q-ichor-1-5", quest: "q-ichor-1", n: 5, title: "Repair what the Angel found", brief: "b", role: "repair", model: API_FLASH, after: [], state: "done", tries: 1 },
    { id: "q-ichor-1-6", quest: "q-ichor-1", n: 6, title: "Task 6", brief: "b", role: "builder", model: OPEN_CODE_FLASH, after: [], state: "done", tries: 2 },
    { id: "q-ichor-1-7", quest: "q-ichor-1", n: 7, title: "Task 7", brief: "b", role: "builder", model: FLASH_ANGEL, after: [], state: "done", tries: 1 },
    // Proposed Flash model that never began — must NOT be counted
    { id: "q-ichor-1-8", quest: "q-ichor-1", n: 8, title: "Unstarted proposed Flash", brief: "b", role: "builder", model: FLASH_ANGEL, after: [], state: "waiting", tries: 0 },
    // Merge task — excluded
    { id: "q-ichor-1-9", quest: "q-ichor-1", n: 9, title: "Bring it together with what others changed", brief: "b", role: "repair", merge: { other: "Q99" }, after: [], state: "done", tries: 1 },
  ],
}

const qIchorPostRelease: FlashUsageQuest = {
  id: "q-ichor-2",
  n: 102,
  project: "ichor",
  title: "Post-cutoff multi-role quest with fast-lane large reset",
  goal: "Verify scout, tester, and large-reset generation separation",
  state: "delivered",
  round: 1,
  at: CUTOFF + 1 * H,
  ended: CUTOFF + 4 * H,
  events: [
    // Generation 0 (before large reset): task n=1 starts on gamma with Flash -> role unknown (discarded task)
    { at: CUTOFF + 1 * H + 5 * M, what: "begun", n: 1, server: "gamma", model: FLASH_ANGEL },
    { at: CUTOFF + 1 * H + 10 * M, what: "large" },
    { at: CUTOFF + 1 * H + 15 * M, what: "planned" },
    // Generation 1 (after large reset): task n=1 (scout) is attempt #1 (NOT retry #2!)
    { at: CUTOFF + 1 * H + 20 * M, what: "begun", n: 1, server: "gamma", model: FLASH_ANGEL },
    // Task n=2 (tester) on delta with Flash
    { at: CUTOFF + 1 * H + 30 * M, what: "begun", n: 2, server: "delta", model: OPEN_CODE_FLASH },
    // Outside after window (>= cutoff + 24h) — excluded
    { at: CUTOFF + 24 * H, what: "begun", n: 2, server: "delta", model: FLASH_ANGEL },
  ],
  tasks: [
    { id: "q-ichor-2-1", quest: "q-ichor-2", n: 1, title: "Scout task", brief: "b", role: "scout", model: FLASH_ANGEL, after: [], state: "done", tries: 1 },
    { id: "q-ichor-2-2", quest: "q-ichor-2", n: 2, title: "Tester task", brief: "b", role: "tester", model: OPEN_CODE_FLASH, after: [1], state: "done", tries: 1 },
  ],
}

// Bryta: zero starts in both windows, plus an open quest blocked by a provider configuration error.
const qBrytaBlocked: FlashUsageQuest = {
  id: "q-bryta-1",
  n: 14,
  project: "bryta",
  title: "Bryta routine quest blocked by provider error",
  goal: "Verify zero denominator and read-only provider block reporting",
  state: "working",
  round: 1,
  at: CUTOFF + 2 * H,
  why: "Provider configuration error on Bryta party route",
  events: [
    { at: CUTOFF + 2 * H + 5 * M, what: "planned" },
  ],
  tasks: [
    {
      id: "q-bryta-1-1",
      quest: "q-bryta-1",
      n: 1,
      title: "Waiting task",
      brief: "b",
      role: "builder",
      model: FLASH_ANGEL,
      modelWhy: "OpenCode provider is misconfigured for Bryta",
      after: [],
      state: "waiting",
      tries: 0,
    },
  ],
}

// Unrelated workspace quest — must never be counted in Ichor or Bryta.
const qOther: FlashUsageQuest = {
  id: "q-other-1",
  n: 1,
  project: "other",
  title: "Unrelated workspace quest",
  goal: "Must not appear in Ichor or Bryta",
  state: "delivered",
  round: 1,
  at: CUTOFF + 1 * H,
  events: [
    { at: CUTOFF + 1 * H + 1 * M, what: "begun", n: 1, server: "gamma", model: FLASH_ANGEL },
  ],
  tasks: [
    { id: "q-other-1-1", quest: "q-other-1", n: 1, title: "Other task", brief: "b", role: "builder", after: [], state: "done", tries: 1 },
  ],
}

const report = analyzeFlashUsage({
  source: "fixture",
  version: "abcdef123456",
  now: CUTOFF + 25 * H,
  cutoff: CUTOFF,
  windowMs: WINDOW,
  requestedProjects: ["Ichor", "Bryta", "MissingWorkspace"],
  projects: [ichorProject, brytaProject, otherProject],
  quests: [qIchorBeforeAndRetry, qIchorPostRelease, qBrytaBlocked, qOther],
})

equal(report.workspaces.length, 3)

// Verify Ichor counts
const ichor = report.workspaces[0]!
equal(ichor.projectId, "ichor")
equal(ichor.status, "partial") // due to 1 incomplete begun event inside window
ok(ichor.before && ichor.after)

// Before window in Ichor:
//   - Q101/T1 (builder, attempt 1, initial, Opus)
//   - Q101/T6 (builder, attempt 2, retry, OPEN_CODE_FLASH)
equal(ichor.before.totalStarts, 2)
equal(ichor.before.flashStarts, 1)
equal(ichor.before.flashShare, 0.5)
equal(ichor.before.initialStarts, 1)
equal(ichor.before.retryStarts, 1)
equal(ichor.before.flashInitialStarts, 0)
equal(ichor.before.flashRetryStarts, 1)
equal(ichor.before.queuedBeforeCutoffStarts, 0)

// After window in Ichor:
//   1. Q101/T1 (builder, attempt 2, retry, FLASH_ANGEL, gamma, queuedBeforeCutoff=true)
//   2. Q101/T2 (builder, attempt 1, initial, FLASH_ANGEL, gamma, queuedBeforeCutoff=true)
//   3. Q101/T7 (builder, attempt 1, initial, deepseek/deepseek-v4.1-flash [non-Flash], delta, queuedBeforeCutoff=true)
//   4. Q101/T5 (repair, attempt 1, initial, API_FLASH, gamma, queuedBeforeCutoff=false)
//   5. Q102/T1 gen 0 (unknown, attempt 1, initial, FLASH_ANGEL, gamma, queuedBeforeCutoff=false)
//   6. Q102/T1 gen 1 (scout, attempt 1, initial, FLASH_ANGEL, gamma, queuedBeforeCutoff=false)
//   7. Q102/T2 (tester, attempt 1, initial, OPEN_CODE_FLASH, delta, queuedBeforeCutoff=false)
equal(ichor.after.totalStarts, 7)
equal(ichor.after.flashStarts, 6)
equal(ichor.after.flashShare, 6 / 7)
equal(ichor.after.initialStarts, 6)
equal(ichor.after.retryStarts, 1)
equal(ichor.after.flashInitialStarts, 5)
equal(ichor.after.flashRetryStarts, 1)
equal(ichor.after.distinctTasks, 7)
equal(ichor.after.distinctQuests, 2)
equal(ichor.after.queuedBeforeCutoffStarts, 3)
equal(ichor.after.queuedBeforeCutoffFlashStarts, 2)

// No latest-per-server dedup: gamma alone has 5 starts (all 5 Flash) in after window!
const gammaAfter = ichor.after.byServer.find(s => s.server === "gamma")
deepStrictEqual(gammaAfter, { server: "gamma", totalStarts: 5, flashStarts: 5, flashShare: 1 })
const deltaAfter = ichor.after.byServer.find(s => s.server === "delta")
deepStrictEqual(deltaAfter, { server: "delta", totalStarts: 2, flashStarts: 1, flashShare: 0.5 })

// Account-qualified routes preserved separately
const routesAfter = Object.fromEntries(ichor.after.byRoute.map(r => [r.route, r]))
equal(routesAfter[FLASH_ANGEL]?.totalStarts, 4)
equal(routesAfter[FLASH_ANGEL]?.isFlash, true)
equal(routesAfter[FLASH_ANGEL]?.initialStarts, 3)
equal(routesAfter[FLASH_ANGEL]?.retryStarts, 1)
equal(routesAfter[API_FLASH]?.totalStarts, 1)
equal(routesAfter[API_FLASH]?.isFlash, true)
equal(routesAfter[OPEN_CODE_FLASH]?.totalStarts, 1)
equal(routesAfter[OPEN_CODE_FLASH]?.isFlash, true)
equal(routesAfter["deepseek/deepseek-v4.1-flash"]?.totalStarts, 1)
equal(routesAfter["deepseek/deepseek-v4.1-flash"]?.isFlash, false)

// Roles separated
const rolesAfter = Object.fromEntries(ichor.after.byRole.map(r => [r.role, r]))
equal(rolesAfter.builder?.totalStarts, 3)
equal(rolesAfter.builder?.flashStarts, 2)
equal(rolesAfter.builder?.retryStarts, 1)
equal(rolesAfter.repair?.totalStarts, 1)
equal(rolesAfter.repair?.flashStarts, 1)
equal(rolesAfter.scout?.totalStarts, 1)
equal(rolesAfter.scout?.flashStarts, 1)
equal(rolesAfter.tester?.totalStarts, 1)
equal(rolesAfter.tester?.flashStarts, 1)
equal(rolesAfter.unknown?.totalStarts, 1)
equal(rolesAfter.unknown?.flashStarts, 1)

// Exact exclusions verified
equal(ichor.excluded.nonPartyBegun, 1)
equal(ichor.excluded.merge, 1)
equal(ichor.excluded.incompleteBegun, 1)
equal(ichor.excluded.duplicateBegun, 1)
equal(ichor.excluded.proposedWithoutStart, 1) // Q101/T8
equal(ichor.excluded.outsideWindow, 2) // Q101/T6 at cutoff-30h and Q102/T2 at cutoff+24h

// Verify Bryta: zero denominators + provider block surfaced read-only
const bryta = report.workspaces[1]!
equal(bryta.projectId, "bryta")
equal(bryta.status, "ok")
equal(bryta.savedPartyModel, "antigravity/gemini-4-neon:high")
ok(bryta.before && bryta.after)
equal(bryta.before.totalStarts, 0)
equal(bryta.before.flashStarts, 0)
equal(bryta.before.flashShare, null)
equal(bryta.after.totalStarts, 0)
equal(bryta.after.flashStarts, 0)
equal(bryta.after.flashShare, null)
equal(bryta.excluded.proposedWithoutStart, 1)
equal(bryta.activeBlocks.length, 2)
match(bryta.activeBlocks[0]!.why, /Provider configuration error/)
match(bryta.activeBlocks[1]!.why, /OpenCode provider is misconfigured/)
ok(bryta.notes.some(n => /denominator is 0/i.test(n)))
ok(bryta.notes.some(n => /active open-quest\/task block/i.test(n)))

// Verify missing/inaccessible workspace does not invent zeroes
const missing = report.workspaces[2]!
equal(missing.requested, "MissingWorkspace")
equal(missing.status, "inaccessible")
equal(missing.before, null)
equal(missing.after, null)
ok(missing.notes.some(n => /No counts were invented/i.test(n)))

// 3. Truncated 400-event quest & in-progress after window notes
const paddedEvents: Happened[] = Array.from({ length: 400 }, (_, i) => ({
  at: CUTOFF - 5 * H + i * 1000,
  what: "step",
  step: "branch",
}))
const truncatedReport = analyzeFlashUsage({
  source: "fixture",
  now: CUTOFF + 2 * H, // afterEnd = CUTOFF + 24h > now
  cutoff: CUTOFF,
  windowMs: WINDOW,
  requestedProjects: ["Ichor"],
  projects: [ichorProject],
  quests: [{
    id: "q-trunc",
    n: 200,
    project: "ichor",
    title: "Truncated quest",
    goal: "Test 400-event cap note",
    state: "delivered",
    round: 1,
    at: CUTOFF - 6 * H,
    events: paddedEvents,
    tasks: [],
  }],
})
equal(truncatedReport.workspaces[0]?.status, "partial")
equal(truncatedReport.workspaces[0]?.truncatedEventsQuests.length, 1)
ok(truncatedReport.workspaces[0]?.notes.some(n => /400-event cap/i.test(n)))
ok(truncatedReport.workspaces[0]?.notes.some(n => /still in progress/i.test(n)))

// 4. Deterministic CLI --fixture run without credentials (JSON and formatted text)
const tmp = mkdtempSync("/tmp/ichor-flash-usage-test-")
try {
  const fixturePath = join(tmp, "fixture.json")
  const fixture: FlashUsageFixture = {
    now: CUTOFF + 25 * H,
    version: "1234567890abcdef",
    projects: [ichorProject, brytaProject],
    quests: [qIchorBeforeAndRetry, qIchorPostRelease, qBrytaBlocked],
  }
  writeFileSync(fixturePath, JSON.stringify(fixture))

  const jsonRun = await runCli(
    ["--cutoff", new Date(CUTOFF).toISOString(), "--window", "24h", "--fixture", fixturePath, "--json"],
    { HOME: tmp },
  )
  equal(jsonRun.code, 0, jsonRun.stderr)
  const parsed = JSON.parse(jsonRun.stdout) as FlashUsageReport
  equal(parsed.source, "fixture")
  equal(parsed.workspaces.length, 2)
  equal(parsed.workspaces[0]?.after?.flashStarts, 6)
  equal(parsed.workspaces[0]?.after?.totalStarts, 7)
  equal(parsed.workspaces[1]?.after?.flashShare, null)

  const textRun = await runCli(
    ["--cutoff", new Date(CUTOFF).toISOString(), "--window", "24h", "--fixture", fixturePath],
    { HOME: tmp },
  )
  equal(textRun.code, 0, textRun.stderr)
  match(textRun.stdout, /Flash Worker Usage Report \(fixture/)
  match(textRun.stdout, /Workspace: Ichor \(ichor\) \[partial\]/)
  match(textRun.stdout, /Flash starts: 6 \/ 7 \(85\.7%\)/)
  match(textRun.stdout, /Queued before cutoff, started after: 3 total \(2 Flash\)/)
  match(textRun.stdout, /Workspace: Bryta \(bryta\) \[ok\]/)
  match(textRun.stdout, /Flash starts: 0 \/ 0 \(n\/a \(0 worker starts\)\)/)
  match(textRun.stdout, /Active blocks:/)
  ok(formatFlashUsageReport(parsed).includes("opencode/cliproxy/opencode-go/deepseek-v4.1-flash [Flash]"))
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

// 5. Read-only API collection test with mock fetch (GET only, skips out-of-window delivered quests, handles 403 quest)
const calls: { method: string; url: string; auth: string | null }[] = []
const apiReport = await collectFromApi({
  url: "https://ichor.example.test",
  key: "test-bearer-key",
  cutoff: CUTOFF,
  windowMs: WINDOW,
  projects: ["Ichor", "Bryta"],
  sampleLimit: 10,
  now: CUTOFF + 25 * H,
  fetchFn: async (input, init) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const method = init?.method ?? "GET"
    equal(method, "GET", "flash-usage must be strictly read-only")
    const headers = new Headers(init?.headers)
    calls.push({ method, url: reqUrl, auth: headers.get("authorization") })

    if (reqUrl.endsWith("/api/state")) {
      return Response.json({
        version: "fedcba987654",
        projects: [ichorProject, brytaProject],
        servers: [],
        quests: [
          // Delivered quest with no begun in window -> must be skipped without fetching /api/quest/q-old
          { id: "q-old", n: 1, project: "ichor", title: "Old", goal: "g", state: "delivered", round: 1, at: CUTOFF - 72 * H, ended: CUTOFF - 48 * H, events: [{ at: CUTOFF - 60 * H, what: "begun", n: 1, server: "gamma", model: FLASH_ANGEL }] },
          // In-window quest -> fetched
          { ...qIchorPostRelease, tasks: undefined },
          // In-window quest whose detail fetch returns 403 -> recorded as inaccessibleQuests
          { id: "q-denied", n: 103, project: "ichor", title: "Denied", goal: "g", state: "working", round: 1, at: CUTOFF + 1 * H, events: [] },
          // Bryta blocked quest -> fetched because open
          { ...qBrytaBlocked, tasks: undefined },
        ],
      })
    }
    if (reqUrl.endsWith("/api/quest/q-ichor-2")) {
      return Response.json(qIchorPostRelease)
    }
    if (reqUrl.endsWith("/api/quest/q-denied")) {
      return new Response("Forbidden", { status: 403 })
    }
    if (reqUrl.endsWith("/api/quest/q-bryta-1")) {
      return Response.json(qBrytaBlocked)
    }
    return new Response("Not Found", { status: 404 })
  },
})

ok(calls.every(c => c.method === "GET" && c.auth === "Bearer test-bearer-key"))
ok(!calls.some(c => c.url.includes("q-old")), "out-of-window delivered quest should not be fetched")
equal(apiReport.source, "api")
equal(apiReport.workspaces[0]?.status, "partial")
equal(apiReport.workspaces[0]?.inaccessibleQuests.length, 1)
equal(apiReport.workspaces[0]?.inaccessibleQuests[0]?.questId, "q-denied")
equal(apiReport.workspaces[0]?.after?.flashStarts, 3)
equal(apiReport.workspaces[0]?.after?.totalStarts, 3)
equal(apiReport.workspaces[1]?.after?.totalStarts, 0)
equal(apiReport.workspaces[1]?.after?.flashShare, null)
equal(apiReport.workspaces[1]?.activeBlocks.length, 2)

console.log("Flash usage report tests passed: exact counts, routes, retries, roles, queued starts, exclusions, zero denominators, blocks, fixtures, and read-only API.")
