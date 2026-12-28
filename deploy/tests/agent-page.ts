/**
 * Verifies src/web/places.ts, src/web/markdown.tsx (place + lazy DiffBlock), src/web/agent.tsx, and src/web/agent.css:
 * 1. Pure tests for places.ts: building & parsing every quest/god address, resolving file:///...,
 *    worktrees paths with :12/#L12, T3 Code thread links (t3.codes, t3:, t3code:), and blocking unsafe schemes.
 * 2. Static SSR HTML checks (renderToStaticMarkup):
 *    - Markdown without place (never dead links, never raw brackets, >2000-line diff starts folded)
 *    - Every role (leader, builder, scout, tester, repair, check, judge, short, god)
 *    - Every state (running, waiting/question, done, failed, lost, stopped)
 *    - Readable results + odd/malformed result shapes + Show the raw data
 *    - Kept copy of a gone server, cut transcript, multi-part message, older messages, quiet commands line
 *    - Hostile text (<script>, <img onerror>, javascript:, data:, very long word, broken diff block)
 *    - AgentList with earlier tries nested under their task
 * 3. Real Chromium test (using findChromium from deploy/logo-shots.ts; skips cleanly when absent):
 *    bundles a small test page via src/bundle.ts with src/main.ts CSP and fake /agents/* responses;
 *    verifies live polling with mark, scroll position kept + "New messages" button, writing sends order,
 *    refusal keeps draft, polling stops when ended, older messages & long message parts load,
 *    ```diff block drawn by @pierre/diffs, hostile text inert, 390 px and 1280 px in dark and light,
 *    touch targets >= 44 px, textarea >= 16 px, empty console, zero external requests.
 *
 * Usage: bun deploy/tests/agent-page.ts [--shots [dir]]
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { bundleWeb } from "../../src/bundle.ts"
import type { AgentRun, Leader, Project, Task } from "../../src/types.ts"
import {
  AgentList,
  AgentView,
  groupQuestAgents,
  type AgentTranscriptPage,
} from "../../src/web/agent.tsx"
import { Markdown } from "../../src/web/markdown.tsx"
import {
  agentHref,
  agentsHref,
  changesHref,
  godTurnHref,
  makePlacer,
  parsePlace,
  resolvePlace,
  shortenLocalPath,
  type PlaceScope,
} from "../../src/web/places.ts"
import { findChromium } from "../logo-shots.ts"
import { threadFixture } from "../full-thread-browser.ts"
import { missionFixture } from "../mission-browser.ts"

const REPO = resolve(import.meta.dir, "../..")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

// --- 1. Pure places.ts checks ---

function checkPlaces() {
  const wScope: PlaceScope = { at: "w", id: "proj 1/a" }

  // Build & parse round-trips (workspace + god + encoded special chars)
  const hAgents = agentsHref(wScope, "q/15")
  need(hAgents === "#w/proj%201%2Fa/quest/q%2F15/agents", `Unexpected agentsHref: ${hAgents}`)
  need(JSON.stringify(parsePlace(hAgents)) === JSON.stringify({ kind: "agents", scope: wScope, questId: "q/15" }), "agents round-trip failed")

  const hAgent = agentHref(wScope, "q15", "th:abc/1")
  need(hAgent === "#w/proj%201%2Fa/quest/q15/agent/th%3Aabc%2F1", `Unexpected agentHref: ${hAgent}`)
  need(JSON.stringify(parsePlace(hAgent)) === JSON.stringify({ kind: "agent", scope: wScope, questId: "q15", thread: "th:abc/1" }), "agent round-trip failed")

  const hChg = changesHref(wScope, "q15", "task-2", "src/web/agent.tsx", 42)
  need(hChg === "#w/proj%201%2Fa/quest/q15/changes/task-2/src%2Fweb%2Fagent.tsx?line=42", `Unexpected changesHref: ${hChg}`)
  need(
    JSON.stringify(parsePlace(hChg)) === JSON.stringify({ kind: "changes", scope: wScope, questId: "q15", view: "task-2", path: "src/web/agent.tsx", line: 42 }),
    `changes round-trip failed: ${JSON.stringify(parsePlace(hChg))}`,
  )

  need(parsePlace("#r/room-42/quest/q15/agents") === undefined, "There are no rooms any more")
  // Also handles multi-segment unencoded paths in changes route
  const parsedMulti = parsePlace("#w/room-42/quest/q15/changes/quest/src/web/agent.tsx?line=9")
  need(
    JSON.stringify(parsedMulti) === JSON.stringify({ kind: "changes", scope: { at: "w", id: "room-42" }, questId: "q15", view: "quest", path: "src/web/agent.tsx", line: 9 }),
    `multi-segment changes parse failed: ${JSON.stringify(parsedMulti)}`,
  )

  const hGod = godTurnHref("proj 1", 1700000123456)
  need(hGod === "#w/proj%201/god/1700000123456", `Unexpected godTurnHref: ${hGod}`)
  need(JSON.stringify(parsePlace(hGod)) === JSON.stringify({ kind: "god", projectId: "proj 1", started: 1700000123456 }), "god round-trip failed")

  need(parsePlace("") === undefined, "Empty hash should be undefined")
  need(parsePlace("#w/p1/god/notanumber") === undefined, "Bad god timestamp should be undefined")
  need(parsePlace("#w/p1/quest/q1/unknown") === undefined, "Unknown quest subroute should be undefined")
  need(parsePlace("#w/%E0%A4%A/quest/q1/agents") === undefined, "Malformed percent encoding should be undefined")

  // Resolving addresses inside agent text
  const ctx = {
    scope: { at: "w" as const, id: "p1" },
    questId: "q15",
    view: "quest",
    files: ["src/web/agent.tsx", "src/web/places.ts", "README.md"],
    threads: new Map([["th-leader", "Leader Ada"], ["th-builder-2", "Builder of task 2"]]),
  }
  const place = makePlacer(ctx)

  // 1. file:///home/... with #L12 in known changed files -> Changes link
  const r1 = place("file:///home/mariogk/ichor/src/web/agent.tsx#L12-L40")
  need(r1?.href === "#w/p1/quest/q15/changes/quest/src%2Fweb%2Fagent.tsx?line=12", `file:// #L12 failed: ${JSON.stringify(r1)}`)
  need(r1?.text === "src/web/agent.tsx:12", `file:// #L12 label failed: ${JSON.stringify(r1)}`)

  // 2. /home/.../worktrees/<hash>/<folder>/<path>:42 in known changed files -> Changes link
  const r2 = place("/home/mariogk/.t3/worktrees/01a2aa13fb9b/ichor-q15-5/src/web/places.ts:42")
  need(r2?.href === "#w/p1/quest/q15/changes/quest/src%2Fweb%2Fplaces.ts?line=42", `worktree :42 failed: ${JSON.stringify(r2)}`)
  need(r2?.text === "src/web/places.ts:42", `worktree :42 label failed: ${JSON.stringify(r2)}`)

  // 3. Unknown local file -> plain text with short path only (no /home/ or file://, no href)
  const r3 = place("/home/mariogk/worktrees/wt-9/src/other/file.ts:19")
  need(!r3?.href && r3?.text === "src/other/file.ts:19", `unknown worktree path failed: ${JSON.stringify(r3)}`)

  const r4 = place("file:///home/mariogk/.t3/worktrees/01a2aa13/ichor-q15-5/deploy/check.ts#L8")
  need(!r4?.href && r4?.text === "deploy/check.ts:8", `unknown file:// path failed: ${JSON.stringify(r4)}`)
  need(!r4!.text.includes("/home/") && !r4!.text.includes("file://"), `Leaked full path: ${r4!.text}`)

  // 4. T3 Code links matching a quest thread -> Agent page link
  for (const url of [
    "https://t3.codes/t/th-builder-2",
    "https://app.t3.codes/threads/th-builder-2",
    "https://t3.codes/e/env1/thread/th-builder-2",
    "t3://thread/th-builder-2",
    "t3code://t/th-builder-2",
    "t3:th-builder-2",
    "t3code:th-builder-2",
  ]) {
    const r = place(url)
    need(r?.href === "#w/p1/quest/q15/agent/th-builder-2", `T3 link "${url}" did not map to agent page: ${JSON.stringify(r)}`)
    need(!/t3\.codes|t3code/i.test(r!.text), `T3 link label leaked T3 text: ${r!.text}`)
  }

  // 5. T3 Code links NOT in this quest -> plain text (no href, no t3.codes leak)
  for (const url of [
    "https://t3.codes/t/th-foreign",
    "t3://thread/th-foreign",
    "t3code://thread/th-foreign",
  ]) {
    const r = place(url)
    need(!r?.href, `Foreign T3 link "${url}" must not become a link: ${JSON.stringify(r)}`)
    need(!/t3\.codes/i.test(r?.text ?? ""), `Foreign T3 text leaked t3.codes: ${JSON.stringify(r)}`)
  }

  // 6. Unsafe schemes -> never a link
  need(!resolvePlace("javascript:alert(1)", ctx, "click")?.href, "javascript: became a link")
  need(!resolvePlace("data:text/html,<script>1</script>", ctx, "pic")?.href, "data: became a link")

  // 7. Normal external https link stays external
  const rExt = place("https://example.com/guide", "Guide")
  need(rExt?.href === "https://example.com/guide" && rExt?.text === "Guide", `External link broken: ${JSON.stringify(rExt)}`)

  // 8. shortenLocalPath edge cases
  need(shortenLocalPath("/home/alice/repo/src/a.ts") === "src/a.ts", "shortenLocalPath home failed")
  need(shortenLocalPath("/tmp/a/b/c.ts") === "b/c.ts", "shortenLocalPath tmp failed")
}

// --- 2. Static SSR HTML checks ---

const NOW = 1_750_000_120_000
const HERO: Leader = {
  id: "leader-ada",
  project: "proj-1",
  name: "Ada",
  field: "Agent UI",
  avatar: 4,
  xp: 220,
  level: 3,
  delivered: 5,
  memory: [],
  skills: [],
  at: NOW - 86_400_000,
}
const PROJECT: Pick<Project, "id" | "name" | "logo"> = { id: "proj-1", name: "Ichor" }
const TASKS: Task[] = [
  { id: "t1", quest: "q15", n: 1, title: "Keep agent transcripts", brief: "b", role: "scout", after: [], state: "done", tries: 1 },
  { id: "t2", quest: "q15", n: 2, title: "Build the page of an agent", brief: "b", role: "builder", after: [1], state: "running", tries: 2 },
  { id: "t3", quest: "q15", n: 3, title: "Check edge cases", brief: "b", role: "tester", after: [2], state: "waiting", tries: 0 },
  { id: "t4", quest: "q15", n: 4, title: "Repair link parser", brief: "b", role: "repair", after: [2], state: "done", tries: 1 },
]

function checkStaticSsr() {
  // A. Markdown without `place`: never dead links, never raw brackets, diff > 2000 lines starts folded
  const mdNoPlace = renderToStaticMarkup(createElement(Markdown, {
    text: [
      "See [agent.tsx](file:///home/me/worktrees/w1/src/web/agent.tsx#L12) and [other](https://t3.codes/t/999) and [app](t3://thread/1).",
      "Also [bad](javascript:alert(1)) and [ok](https://example.com/ok).",
      "```ts\nconst x = 1\n```",
      "```diff\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n```",
      "```patch\n-before\n+after\n```",
    ].join("\n\n"),
  }))
  need(mdNoPlace.includes("agent.tsx") && !mdNoPlace.includes("[agent.tsx]"), "Markdown without place left raw brackets for file://")
  need(!mdNoPlace.includes("file:///"), "Markdown without place leaked file:///")
  need(!mdNoPlace.includes("t3.codes") && !mdNoPlace.includes("t3://"), "Markdown without place leaked T3 Code URL")
  need(!mdNoPlace.includes("javascript:"), "Markdown without place leaked javascript:")
  need(mdNoPlace.includes('href="https://example.com/ok"'), "Markdown dropped valid https link")
  need(mdNoPlace.includes("const x = 1"), "Normal code block missing")
  need(mdNoPlace.includes("data-diff-block"), "diff/patch block wrapper missing")

  // > 2,000-line diff block starts folded
  const bigDiff = Array.from({ length: 2_050 }, (_, i) => `+line ${i + 1}`).join("\n")
  const foldedHtml = renderToStaticMarkup(createElement(Markdown, { text: `\`\`\`diff\n${bigDiff}\n\`\`\`` }))
  need(foldedHtml.includes("data-diff-folded") && foldedHtml.includes("2,050 lines"), `Huge diff block did not start folded: ${foldedHtml.slice(0, 300)}`)

  const place = makePlacer({
    scope: { at: "w", id: "proj-1" },
    questId: "q15",
    view: "quest",
    files: ["src/web/agent.tsx"],
    threads: new Map([["th-leader", "Leader Ada"]]),
  })

  // B. Leader (finished) with Plan result
  const leaderPage: AgentTranscriptPage = {
    agent: {
      thread: "th-leader",
      role: "leader",
      server: "alpha",
      model: "claudeAgent/claude-opus-5-6:high",
      started: NOW - 95_000,
      ended: NOW - 5_000,
      state: "done",
    },
    messages: [
      { i: 0, turn: 1, who: "told", text: "Plan quest 15 in detail.\nMake sure nothing mentions T3." },
      {
        i: 1,
        turn: 1,
        who: "agent",
        text: "Read [agent.tsx](file:///home/me/worktrees/w1/src/web/agent.tsx:10) and planned.",
        result: {
          summary: "Build the standalone agent page and address resolver.",
          field: "Agent UI",
          hard: 3,
          ask: true,
          tasks: [{ n: 1, title: "Build agent page", role: "builder", plain: "Shows agent turns", done_means: "Tests pass", files: ["src/web/agent.tsx"], after: [] }],
          tests: ["bun deploy/tests/agent-page.ts"],
          risks: ["Large transcripts on phone"],
          assumed: ["Task 1 routes are live"],
        },
      },
    ],
    first: 0,
    total: 2,
    live: false,
    mark: "m-leader",
  }
  const leaderHtml = renderToStaticMarkup(createElement(AgentView, {
    data: leaderPage,
    hero: HERO,
    project: PROJECT,
    questTitle: "Show everything inside Ichor",
    questUrl: "#w/proj-1/quest/q15",
    place,
    now: NOW,
  }))
  need(leaderHtml.includes("Leader Ada"), "Leader name missing")
  need(leaderHtml.includes("Finished"), "Finished state missing")
  need(leaderHtml.includes("claude-opus-5-6 (high)"), "Formatted model missing")
  need(leaderHtml.includes("alpha"), "Server missing")
  need(leaderHtml.includes("Single commands and edits are not shown here."), "Quiet commands line missing")
  need(leaderHtml.includes('class="ag-told"') && !leaderHtml.includes('class="ag-told" open'), "Prompt should be folded by default")
  need(leaderHtml.includes("Taken for granted") && leaderHtml.includes("Risks") && leaderHtml.includes("Show the raw data"), "Leader plan sections missing")
  need(leaderHtml.includes("#w/proj-1/quest/q15/changes/quest/src%2Fweb%2Fagent.tsx?line=10"), "File path did not link to Changes")
  need(leaderHtml.includes("Open the quest") && !leaderHtml.includes("Write to this agent"), "Ended agent should link to quest without write box")

  // C. Running Builder with question + choices, owner message, multi-part message, older messages, and hostile text
  const longWord = "x".repeat(180)
  const runningPage: AgentTranscriptPage = {
    agent: {
      thread: "th-builder-2",
      role: "builder",
      n: 2,
      server: "beta",
      model: "openai/gpt-5:medium",
      started: NOW - 45_000,
      state: "running",
    },
    messages: [
      { i: 5, turn: 1, who: "told", text: "Build task 2." },
      { i: 6, turn: 1, who: "owner", text: "Please keep the phone layout crisp." },
      {
        i: 7,
        turn: 2,
        who: "agent",
        text: [
          `Hostile: <script>window.__xss=1</script> <img src=x onerror=alert(1)> [trap](javascript:alert(1)) ${longWord}`,
          "See [Leader](https://t3.codes/t/th-leader) and [other](https://t3.codes/t/foreign-99).",
          "```diff\nnot a valid diff at all +++ ???\n```",
        ].join("\n\n"),
        parts: 3,
        cut: true,
        result: {
          done: true,
          result: "Agent page built.",
          summary: "Implemented AgentView, AgentPage and AgentList.",
          checks: [
            { what: "bunx tsc --noEmit", passed: true, saw: "0 errors" },
            { what: "old broken check", passed: false, saw: "failed once" },
          ],
        },
      },
    ],
    first: 5,
    total: 8,
    live: true,
    question: {
      text: "Should earlier tries stay visible by default?",
      count: 1,
      choices: ["Yes, show under the task", { label: "Fold them", note: "Keep list short" }],
    },
    mark: "m-run",
  }
  const runHtml = renderToStaticMarkup(createElement(AgentView, {
    data: runningPage,
    task: TASKS[1],
    project: PROJECT,
    place,
    onLoadOlder: () => {},
    onLoadPart: () => {},
    onSay: () => true,
    now: NOW,
  }))
  need(runHtml.includes("Builder of task 2") && runHtml.includes("Build the page of an agent"), "Builder title/task missing")
  need(runHtml.includes("Waits for an answer"), "Waiting state missing when question present")
  need(runHtml.includes("Should earlier tries stay visible by default?"), "Question text missing")
  need(runHtml.includes("Yes, show under the task") && runHtml.includes("Fold them"), "Question choices missing")
  need(runHtml.includes("Write to this agent"), "Write box missing while running")
  need(runHtml.includes("ag-owner") && runHtml.includes("Please keep the phone layout crisp."), "Owner bubble missing")
  need(runHtml.includes("Load older messages (5 earlier)"), "Older messages button missing")
  need(runHtml.includes("Load more of this message (1 of 3)"), "Load more part button missing")
  need(runHtml.includes('role="log"') && runHtml.includes('aria-live="polite"'), "role=log polite missing")
  need(!runHtml.includes("<script>") && !runHtml.includes("<img "), "Hostile HTML was not escaped!")
  need(!runHtml.includes("javascript:"), "Hostile javascript: link survived!")
  need(!runHtml.includes("t3.codes"), "Foreign t3.codes URL leaked!")
  need(runHtml.includes("#w/proj-1/quest/q15/agent/th-leader"), "Known quest thread link did not map to agent page")

  // D. Other party roles (scout, tester, repair) + Check + Judge (failed) + Short + Lost + Stopped + Kept copy + Cut transcript
  for (const [role, expected] of [
    ["scout", "Scout of task 1"],
    ["tester", "Tester of task 3"],
    ["repair", "Repair of task 4"],
    ["check", "Check of task 2"],
  ] as const) {
    const html = renderToStaticMarkup(createElement(AgentView, {
      data: {
        agent: { thread: `th-${role}`, role, n: role === "scout" ? 1 : role === "tester" ? 3 : role === "repair" ? 4 : 2, server: "s1", model: "m/x", started: NOW - 10_000, ended: NOW, state: "done" },
        messages: [],
        first: 0,
        total: 0,
        live: false,
        mark: "m",
      },
      now: NOW,
    }))
    need(html.includes(expected), `Role label "${expected}" missing`)
  }

  // Judge failed + findings + evidence + odd shapes
  const judgeHtml = renderToStaticMarkup(createElement(AgentView, {
    data: {
      agent: { thread: "th-judge", role: "judge", round: 2, server: "gamma", model: "claude/opus:high", started: NOW - 60_000, ended: NOW - 5_000, state: "failed", why: "One must finding remained." },
      messages: [{
        i: 0,
        turn: 1,
        who: "agent",
        text: "",
        result: {
          passed: false,
          built: "Agent page almost ready",
          look: "#w/proj-1/quest/q15/agents",
          evidence: ["Ran bun run check: passed"],
          findings: [{ text: "Keep draft on refusal", stops: "must", was: 0 }, { text: "Minor spacing", stops: "later", was: 0 }],
          asked: [{ of: 1, what: "No T3 links", there: true, saw: "Grep returned 0 hits" }],
          problems: ["Draft was cleared on error"],
        },
      }],
      first: 0,
      total: 1,
      live: false,
      mark: "m-j",
    },
    questUrl: "#w/proj-1/quest/q15",
    now: NOW,
  }))
  need(judgeHtml.includes("Angel in round 2") && judgeHtml.includes("Failed") && judgeHtml.includes("One must finding remained."), "Judge header/state/why missing")
  need(judgeHtml.includes("Sent back") && judgeHtml.includes("Keep draft on refusal") && judgeHtml.includes("Evidence") && judgeHtml.includes("Wishes checked"), "Judge verdict missing")

  // Lost + kept copy of gone server + cut transcript + short check
  const lostHtml = renderToStaticMarkup(createElement(AgentView, {
    data: {
      agent: { thread: "th-short", role: "short", round: 1, server: "old-box", model: "haiku", started: NOW - 120_000, ended: NOW - 60_000, state: "lost", why: "Server went offline." },
      messages: [{ i: 0, turn: 1, who: "agent", text: "Partial work before disconnect." }],
      first: 0,
      total: 1,
      live: false,
      gone: "The agent's server is gone; showing what Ichor saved.",
      cut: true,
      omitted: 12,
      cutWhy: "12 older messages left out to stay within the 2 MB limit.",
      mark: "m-lost",
    },
    now: NOW,
  }))
  need(lostHtml.includes("Short check in round 1") && lostHtml.includes("Lost") && lostHtml.includes("Server went offline."), "Lost short check missing")
  need(lostHtml.includes("showing what Ichor saved") && lostHtml.includes("12 older messages left out"), "Gone/cut notices missing")

  // Stopped state
  const stoppedHtml = renderToStaticMarkup(createElement(AgentView, {
    data: {
      agent: { thread: "th-stop", role: "builder", n: 2, server: "s1", model: "m", started: NOW - 30_000, ended: NOW - 10_000, state: "stopped", why: "Stopped by the owner." },
      messages: [],
      first: 0,
      total: 0,
      live: false,
      mark: "m-stop",
    },
    now: NOW,
  }))
  need(stoppedHtml.includes("Stopped") && stoppedHtml.includes("Stopped by the owner."), "Stopped state missing")

  // God turn: readable reply + what it did, conversation link instead of write box (even when running!)
  const godHtml = renderToStaticMarkup(createElement(AgentView, {
    data: {
      agent: { role: "god", thread: "th-god", server: "alpha", model: "claude/opus:medium", started: NOW - 20_000, state: "running" },
      messages: [{
        i: 0,
        turn: 1,
        who: "agent",
        text: "",
        result: {
          reply: "Started quest 15 for you.",
          asks: false,
          quests: [{ title: "Show everything inside Ichor", goal: "No external links" }],
          steer: [{ quest: 12, do: "pause", text: "Wait for q15" }],
          notes: [{ id: "n1", became: "quest", quest: 15 }],
          remember: ["Owner prefers concise replies"],
        },
      }],
      first: 0,
      total: 1,
      live: true,
      mark: "m-god",
    },
    project: PROJECT,
    chatUrl: "#w/proj-1",
    now: NOW,
  }))
  need(godHtml.includes("God of Ichor") && godHtml.includes("Started quest 15 for you.") && godHtml.includes("What it did"), "God result missing")
  need(godHtml.includes("Open the conversation") && !godHtml.includes("Write to this agent"), "God must show conversation link instead of write box")

  // Odd / malformed result shapes must NEVER throw
  const oddResults: Record<string, unknown>[] = [
    {},
    { tasks: 42, summary: 99, tests: "not-array", risks: null, assumed: [null, { deep: { a: [1, 2] } }] },
    { passed: "maybe", findings: ["plain", 123, { text: null, stops: 5 }], checks: "oops" },
    { customKey: "plain value", count: 7, active: true, nothing: null, nested: { inside: ["a", "b"] } },
  ]
  for (const odd of oddResults) {
    const html = renderToStaticMarkup(createElement(AgentView, {
      data: {
        agent: { thread: "th-odd", role: "leader", server: "s1", model: "m", started: NOW - 5_000, ended: NOW, state: "done" },
        messages: [{ i: 0, turn: 1, who: "agent", text: "", result: odd }],
        first: 0,
        total: 1,
        live: false,
        mark: "m-odd",
      },
      now: NOW,
    }))
    need(html.includes("Show the raw data"), "Odd result missing Show the raw data")
  }

  // E. AgentList grouping & ordering (earlier tries nested under their task)
  const allRuns: AgentRun[] = [
    { thread: "th-1-leader", role: "leader", server: "alpha", model: "m/opus", started: 1000, ended: 2000, state: "done" },
    { thread: "th-2-t2-try1", role: "builder", n: 2, server: "alpha", model: "m/sonnet", started: 2100, ended: 3000, state: "failed", why: "Test failed" },
    { thread: "th-3-t1", role: "scout", n: 1, server: "beta", model: "m/haiku", started: 2200, ended: 2600, state: "done" },
    { thread: "th-4-t2-try2", role: "builder", n: 2, server: "beta", model: "m/sonnet", started: 3100, state: "running" },
    { thread: "th-5-judge", role: "judge", round: 1, server: "alpha", model: "m/opus", started: 4000, ended: 4500, state: "done" },
  ]
  const grouped = groupQuestAgents(allRuns)
  need(grouped.length === 4, `Expected 4 grouped slots, got ${grouped.length}`)
  const t2Group = grouped.find(g => g.latest.thread === "th-4-t2-try2")
  need(t2Group && t2Group.earlier.length === 1 && t2Group.earlier[0]!.thread === "th-2-t2-try1", "Earlier try was not nested under task 2")

  const listHtml = renderToStaticMarkup(createElement(AgentList, {
    questId: "q15",
    agents: allRuns,
    tasks: TASKS,
    hero: HERO,
    scope: { at: "w", id: "proj-1" },
    now: NOW,
  }))
  need(listHtml.includes("Leader Ada") && listHtml.includes("Builder of task 2") && listHtml.includes("Try 1") && listHtml.includes("Test failed"), "AgentList missing rows or nested earlier try")
  need(listHtml.includes("#w/proj-1/quest/q15/agent/th-4-t2-try2") && listHtml.includes("#w/proj-1/quest/q15/agent/th-2-t2-try1"), "AgentList missing encoded agent hrefs")
  need(!/T3 Code|t3\.codes/i.test(listHtml), "AgentList mentioned T3 Code")
}

// --- 3. Real Chromium verification via src/bundle.ts ---

async function freePort(): Promise<number> {
  return await new Promise((ok, fail) => {
    const s = createServer()
    s.once("error", fail)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      const p = typeof addr === "object" && addr ? addr.port : 0
      s.close(() => ok(p))
    })
  })
}

function readMainCsp(): string {
  const src = readFileSync(join(REPO, "src/main.ts"), "utf8")
  const m = src.match(/"content-security-policy"\s*:\s*"([^"]+)"/)
  need(m?.[1], "Could not read content-security-policy from src/main.ts")
  return m[1]
}

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  private listeners = new Map<string, ((params: any) => void)[]>()
  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl)
    this.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params)
      }
    }
  }
  on(method: string, fn: (params: any) => void) {
    const list = this.listeners.get(method) ?? []
    list.push(fn)
    this.listeners.set(method, list)
  }
  async ready() {
    if (this.ws.readyState === 1) return
    await new Promise<void>((ok, fail) => {
      this.ws.onopen = () => ok()
      this.ws.onerror = () => fail(new Error("CDP WS error"))
    })
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ""}`)
    }
    return res.result?.value as T
  }
  async shot(file: string) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" })
    writeFileSync(file, Buffer.from(data, "base64"))
  }
  close() { this.ws.close() }
}

function writeTestHarness(dir: string): string {
  const stylePath = join(REPO, "src/web/style.css")
  const agentCssPath = join(REPO, "src/web/agent.css")
  const agentTsxPath = join(REPO, "src/web/agent.tsx")
  const htmlFile = join(dir, "index.html")
  const appFile = join(dir, "harness.tsx")
  symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"))

  writeFileSync(
    htmlFile,
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Ichor Agent Page Test</title>
<style>
  html, body, #root { height: 100%; overflow: hidden; }
  .shell { display: flex; flex-direction: column; height: 100dvh; background: var(--ground); color: var(--text); }
  .shell-tabs { flex: none; display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--seam); background: var(--plate); }
  .shell-tabs button { min-height: 32px; padding: 4px 10px; font-size: 13px; }
  .shell-main { flex: 1; min-height: 0; overflow: hidden; }
  .shell-list { height: 100%; overflow-y: auto; padding: 14px; max-width: 820px; margin: 0 auto; }
</style>
</head>
<body><div id="root"></div><script type="module" src="./harness.tsx"></script></body>
</html>`,
  )

  writeFileSync(
    appFile,
    `import ${JSON.stringify(stylePath)}
import ${JSON.stringify(join(REPO, "src/web/icons.css"))}
import ${JSON.stringify(join(REPO, "src/web/game/kit.css"))}
import ${JSON.stringify(agentCssPath)}
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { AgentList, AgentPage, type AgentPageTarget, type AgentSayResult } from ${JSON.stringify(agentTsxPath)}

const HERO = {
  id: "leader-ada",
  project: "proj-1",
  name: "Ada",
  field: "Agent UI",
  avatar: 4,
  xp: 220,
  level: 3,
  delivered: 5,
  memory: [],
  skills: [],
  at: Date.now() - 86_400_000,
}

const PROJECT = { id: "proj-1", name: "Ichor" }

const TASKS = [
  { id: "t1", quest: "q15", n: 1, title: "Keep agent transcripts", brief: "", role: "scout" as const, after: [], state: "done" as const, tries: 1 },
  { id: "t2", quest: "q15", n: 2, title: "Build the page of an agent", brief: "", role: "builder" as const, after: [1], state: "running" as const, tries: 2 },
]

const CHANGED_FILES = ["src/web/agent.tsx", "src/web/places.ts", "src/web/markdown.tsx"]
const QUEST_THREADS = new Map([
  ["th-leader", "Leader Ada"],
  ["th-running", "Builder of task 2"],
  ["th-waiting", "Builder of task 2"],
  ["th-failed", "Angel in round 2"],
  ["th-lost", "Check of task 2"],
])

declare global {
  interface Window {
    __agentTest: {
      setMode: (mode: string) => void
      setRefuse: (v: boolean) => void
      sent: { text: string; id: string }[]
    }
  }
}

function Harness() {
  const [mode, setMode] = useState("running")
  const [refuse, setRefuse] = useState(false)
  const [sent] = useState<{ text: string; id: string }[]>([])

  window.__agentTest = { setMode, setRefuse, sent }

  const onSay = async (text: string, id: string): Promise<AgentSayResult> => {
    const res = await fetch("/test-say", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, id, refuse }),
    })
    const body = await res.json() as { ok: boolean; wrong?: string }
    if (body.ok) sent.push({ text, id })
    return body
  }

  const target: AgentPageTarget =
    mode === "god"
      ? { kind: "god", projectId: "proj-1", started: 1750000000000 }
      : { kind: "quest", questId: "q15", thread: "th-" + mode }

  return (
    <div className="shell">
      <div className="shell-main">
        {mode === "list" ? (
          <div className="shell-list">
            <AgentList
              questId="q15"
              tasks={TASKS}
              hero={HERO}
              scope={{ at: "w", id: "proj-1" }}
              onOpen={a => setMode(a.thread.replace(/^th-/, ""))}
            />
          </div>
        ) : (
          <AgentPage
            key={mode}
            target={target}
            scope={{ at: "w", id: "proj-1" }}
            hero={HERO}
            tasks={TASKS}
            questTitle="Show everything inside Ichor"
            project={PROJECT}
            changedFiles={CHANGED_FILES}
            questThreads={QUEST_THREADS}
            pollMs={220}
            onSay={onSay}
          />
        )}
      </div>
    </div>
  )
}

createRoot(document.getElementById("root")!).render(<Harness />)
`,
  )

  return htmlFile
}

async function checkInBrowser(writeShots: boolean, shotsDir: string) {
  const chromeBin = findChromium()
  if (!chromeBin) {
    console.log("SKIP browser check: no Chromium found by findChromium().")
    return
  }

  const csp = readMainCsp()
  const tmp = mkdtempSync(join(tmpdir(), "ichor-agent-page-"))
  let server: ReturnType<typeof Bun.serve> | undefined
  let chromeProc: ReturnType<typeof Bun.spawn> | undefined

  try {
    if (writeShots) mkdirSync(shotsDir, { recursive: true })
    const htmlEntry = writeTestHarness(tmp)
    const files = await bundleWeb({ dev: false, entry: htmlEntry })

    // Mutable server state for the live running agent test
    const now = Date.now()
    const longWord = "SuperLongUnbreakableToken".repeat(8)
    const liveMessages = [
      { i: 0, turn: 1, who: "told" as const, text: "Older prompt message from turn 1." },
      { i: 1, turn: 1, who: "agent" as const, text: "Older initial scan of the repository." },
      {
        i: 2,
        turn: 2,
        who: "told" as const,
        text: "Build task 2 of quest 15: the standalone page of an agent with live updates, readable results, and diff blocks.\nVerify phone and desktop in light and dark.",
      },
      { i: 3, turn: 2, who: "owner" as const, text: "Keep the phone layout tight and never scroll sideways." },
      {
        i: 4,
        turn: 2,
        who: "agent" as const,
        text: [
          "Updated [agent.tsx:18](file:///home/mariogk/.t3/worktrees/01a2aa13/ichor-q15-5/src/web/agent.tsx#L18) and coordinated with [Leader Ada](https://t3.codes/t/th-leader).",
          "Also checked /home/mariogk/worktrees/wt-1/src/unlisted.ts:9 and [foreign](https://t3.codes/t/foreign-1) plus [trap](javascript:alert(1)).",
          `Hostile check: <script>window.__xss=1</script> <img src=x onerror="window.__xss=2"> ${longWord}`,
          "```diff\n--- a/src/web/places.ts\n+++ b/src/web/places.ts\n@@ -1,3 +1,4 @@\n export function agentHref(scope, questId, thread) {\n-  return \"#\" + thread\n+  const base = \"#\" + scope.at + \"/\" + encodeURIComponent(scope.id)\n+  return base + \"/quest/\" + encodeURIComponent(questId) + \"/agent/\" + encodeURIComponent(thread)\n }\n```",
          "```diff\nbroken diff content without headers ???\n```",
        ].join("\n\n"),
        parts: 2,
      },
    ]
    let liveOpen = true
    let liveMarkVer = 1
    let pollHitsAfterEnd = 0

    const agentList: AgentRun[] = [
      { thread: "th-leader", role: "leader", server: "alpha", model: "claudeAgent/claude-opus-5-6:high", started: now - 320_000, ended: now - 260_000, state: "done" },
      { thread: "th-lost", role: "builder", n: 2, server: "old-box", model: "openai/gpt-5:medium", started: now - 250_000, ended: now - 190_000, state: "lost", why: "The server stopped answering." },
      { thread: "th-running", role: "builder", n: 2, server: "beta", model: "claudeAgent/claude-opus-5-6:medium", started: now - 90_000, state: "running" },
      { thread: "th-failed", role: "judge", round: 2, server: "alpha", model: "claudeAgent/claude-opus-5-6:high", started: now - 40_000, ended: now - 10_000, state: "failed", why: "One must finding remained." },
    ]

    const fullThread = threadFixture()
    const mission = missionFixture()
    const port = await freePort()
    const baseUrl = `http://127.0.0.1:${port}`

    server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({
            hello: "test-v1",
            me: { id: "owner", name: "Owner", email: "owner@test.local", role: "owner", at: 1 },
            docs: {},
          }))
        },
        message() {},
      },
      async fetch(r, srv) {
        const url = new URL(r.url)
        if (url.pathname === "/live") {
          if (srv.upgrade(r, { data: undefined })) return undefined
          return new Response("Upgrade required", { status: 426 })
        }
        if (url.pathname === "/test-push" && r.method === "POST") {
          const body = await r.json() as { text?: string; end?: boolean }
          if (body.text) {
            liveMessages.push({ i: liveMessages.length, turn: 3, who: "agent", text: body.text })
          }
          if (body.end) liveOpen = false
          liveMarkVer++
          return Response.json({ ok: true })
        }
        if (url.pathname === "/test-say" && r.method === "POST") {
          const body = await r.json() as { text: string; id: string; refuse?: boolean }
          if (body.refuse) {
            return Response.json({ ok: false, wrong: "The server did not accept the message." })
          }
          liveMessages.push({ i: liveMessages.length, turn: 3, who: "owner", text: body.text })
          liveMarkVer++
          return Response.json({ ok: true })
        }
        const missionResponse = mission.fetch(url)
        if (missionResponse) return missionResponse
        if (url.pathname === "/agents/quest/q15") {
          return Response.json({ agents: agentList }, { headers: { "cache-control": "no-store" } })
        }
        if (url.pathname === "/agents/quest/q15/th-running") {
          if (!liveOpen && url.searchParams.has("have")) pollHitsAfterEnd++
          const msgParam = url.searchParams.get("message")
          if (msgParam !== null) {
            return Response.json({
              i: Number(msgParam),
              part: Number(url.searchParams.get("part") ?? 1),
              parts: 2,
              text: "\n\nLoaded second part of this long message.",
              more: false,
              mark: "part-1",
            })
          }
          const before = url.searchParams.get("before")
          if (before !== null) {
            const cut = Number(before)
            return Response.json({
              agent: agentList[2]!,
              messages: liveMessages.slice(0, cut),
              first: 0,
              total: liveMessages.length,
              live: liveOpen,
              mark: `live-${liveMarkVer}`,
            })
          }
          const mark = `live-${liveMarkVer}`
          if (url.searchParams.get("have") === mark) {
            return Response.json({ same: true })
          }
          const windowMsgs = liveMessages.slice(2)
          return Response.json({
            agent: liveOpen
              ? agentList[2]!
              : { ...agentList[2]!, state: "done", ended: Date.now() },
            messages: windowMsgs,
            first: 2,
            total: liveMessages.length,
            live: liveOpen,
            mark,
          })
        }
        if (url.pathname === "/agents/quest/q15/th-waiting") {
          const mark = "wait-1"
          if (url.searchParams.get("have") === mark) return Response.json({ same: true })
          return Response.json({
            agent: { ...agentList[2]!, thread: "th-waiting", state: "running" },
            messages: [
              { i: 0, turn: 1, who: "told", text: "Build task 2 and ask if anything is ambiguous." },
              {
                i: 1,
                turn: 1,
                who: "agent",
                text: "I checked the quest page layout and prepared a diff preview:\n\n```diff\n--- a/src/web/agent.tsx\n+++ b/src/web/agent.tsx\n@@ -1,3 +1,4 @@\n export function AgentView() {\n+  // Waiting for choice\n   return null\n }\n```",
              },
            ],
            first: 0,
            total: 2,
            live: true,
            question: {
              text: "Should earlier tries of a task appear directly under it?",
              count: 1,
              choices: [
                { label: "Show under the task", value: "Show earlier tries directly under the task." },
                { label: "Keep folded", value: "Fold earlier tries by default." },
              ],
            },
            mark,
          })
        }
        if (url.pathname === "/agents/quest/q15/th-leader") {
          if (url.searchParams.get("full") === "1") return fullThread.fetch(url)
          return Response.json({
            agent: agentList[0]!,
            messages: [
              { i: 0, turn: 1, who: "told", text: "Plan quest 15 cleanly across tasks." },
              {
                i: 1,
                turn: 1,
                who: "agent",
                text: "Reviewed the repository and split the work into independent tasks.",
                result: {
                  summary: "Show all agent work and repository changes inside Ichor with zero links to T3 Code.",
                  field: "Agent UI",
                  hard: 4,
                  tasks: [
                    { n: 1, title: "Remember agents and transcripts", role: "builder", plain: "Saves transcripts on the server", done_means: "Owner-only /agents/* passes", files: ["src/agents.ts"] },
                    { n: 2, title: "Build the page of an agent", role: "builder", plain: "Shows agent turns, results and write box", done_means: "Browser check passes", files: ["src/web/agent.tsx", "src/web/places.ts"], after: [1] },
                  ],
                  tests: ["bun deploy/tests/agent-page.ts", "bun run check"],
                  risks: ["Very long messages slowing phone scrolling"],
                  assumed: ["Tool details depend on what the server recorded"],
                },
              },
            ],
            first: 0,
            total: 2,
            live: false,
            mark: "leader-1",
          })
        }
        if (url.pathname === "/agents/quest/q15/th-failed") {
          return Response.json({
            agent: agentList[3]!,
            messages: [
              { i: 0, turn: 1, who: "told", text: "Judge quest 15 round 2." },
              {
                i: 1,
                turn: 1,
                who: "agent",
                text: "Checked every wish in a real browser.",
                result: {
                  passed: false,
                  evidence: ["390 px and 1280 px have zero horizontal overflow", "@pierre/diffs renders diff fences lazily"],
                  findings: [
                    { text: "Keep owner draft when agent.say is refused", stops: "must", was: 0 },
                    { text: "Tighten spacing above turn divider", stops: "later", was: 0 },
                  ],
                  asked: [
                    { of: 1, what: "No external links", there: true, saw: "0 external thread links in DOM" },
                    { of: 2, what: "Draft preserved on refusal", there: false, saw: "Draft cleared on error" },
                  ],
                },
              },
            ],
            first: 0,
            total: 2,
            live: false,
            mark: "judge-1",
          })
        }
        if (url.pathname === "/agents/quest/q15/th-lost") {
          return Response.json({
            agent: agentList[1]!,
            messages: [
              { i: 0, turn: 1, who: "told", text: "First try of task 2." },
              { i: 1, turn: 1, who: "agent", text: "Started editing places.ts before the machine dropped." },
            ],
            first: 0,
            total: 2,
            live: false,
            gone: "The agent's server is gone; showing what Ichor saved.",
            cut: true,
            cutWhy: "3 older messages left out to stay within the 2 MB limit.",
            mark: "lost-1",
          })
        }
        if (url.pathname === "/agents/god/proj-1/1750000000000") {
          return Response.json({
            agent: { role: "god", thread: "th-god", server: "alpha", model: "claudeAgent/claude-opus-5-6:medium", started: 1750000000000, ended: 1750000018000, state: "done" },
            messages: [
              { i: 0, turn: 1, who: "told", text: "Open note from owner: keep everything inside Ichor." },
              {
                i: 1,
                turn: 1,
                who: "agent",
                text: "",
                result: {
                  reply: "I started quest 15 so every agent run and diff lives inside Ichor.",
                  asks: false,
                  quests: [{ title: "Show everything inside Ichor", goal: "No links outside Ichor" }],
                  notes: [{ id: "n1", became: "quest", quest: 15 }],
                },
              },
            ],
            first: 0,
            total: 2,
            live: false,
            mark: "god-1",
          })
        }

        const file = files.get(url.pathname)
        if (!file) return new Response("Nothing here.", { status: 404, headers: { "content-security-policy": csp } })
        const buf = Buffer.from(await file.body.arrayBuffer())
        return new Response(buf, {
          headers: {
            "content-type": file.body.type,
            "cache-control": file.cache,
            "content-security-policy": csp,
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "referrer-policy": "same-origin",
          },
        })
      },
    })

    // Launch headless Chromium
    const cdpPort = await freePort()
    const isShell = chromeBin.includes("headless-shell") || chromeBin.endsWith("headless_shell")
    chromeProc = Bun.spawn([
      chromeBin,
      ...(isShell ? [] : ["--headless=new"]),
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-extensions",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${join(tmp, "chrome-profile")}`,
      "about:blank",
    ], { stdout: "ignore", stderr: "ignore" })

    let wsUrl = ""
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      try {
        const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as { type: string; webSocketDebuggerUrl?: string }[]
        const page = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
        if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(100)
    }
    need(wsUrl, "Chromium DevTools endpoint did not come up")

    const cdp = new CDP(wsUrl)
    await cdp.ready()

    const consoleErrors: string[] = []
    const externalRequests: string[] = []
    cdp.on("Runtime.consoleAPICalled", p => {
      if (p.type === "error" || p.type === "warning") {
        const text = (p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ")
        consoleErrors.push(`${p.type}: ${text}`)
      }
    })
    cdp.on("Runtime.exceptionThrown", p => {
      consoleErrors.push(`exception: ${p.exceptionDetails?.text ?? ""} ${p.exceptionDetails?.exception?.description ?? ""}`)
    })
    cdp.on("Network.requestWillBeSent", p => {
      const u = String(p.request?.url ?? "")
      if (u && !u.startsWith(baseUrl) && !u.startsWith("data:") && !u.startsWith("blob:") && !u.startsWith("file:") && u !== "about:blank") {
        externalRequests.push(u)
      }
    })

    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("Network.enable")

    const waitFor = async (expr: string, what: string, timeoutMs = 10_000) => {
      const end = Date.now() + timeoutMs
      while (Date.now() < end) {
        const v = await cdp.eval<boolean>(`Boolean(${expr})`)
        if (v) return
        await Bun.sleep(60)
      }
      throw new Error(`Timed out waiting for: ${what}`)
    }

    // 1. Desktop Dark (1280x860): running agent with @pierre/diffs block
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await cdp.send("Page.navigate", { url: baseUrl })

    await waitFor(`document.querySelector('[data-diff-block]')`, "AgentView and diff block mounted")
    // Scroll to the diff block so IntersectionObserver loads @pierre/diffs
    await cdp.eval(`document.querySelector('[data-diff-block]')?.scrollIntoView({ block: 'center' })`)
    await waitFor(
      `(document.querySelector('diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) >= 3`,
      "@pierre/diffs rendered diff block",
    )

    // Verify XSS stayed inert, file link -> Changes, thread link -> Agent, foreign/unsafe -> no link
    const safety = await cdp.eval<{
      xss: unknown
      hasChangesLink: boolean
      hasAgentLink: boolean
      badLinks: number
      overflowX: boolean
      diffTheme: string | null
    }>(`(() => {
      const links = [...document.querySelectorAll('.ag-stream a')];
      const hrefs = links.map(a => a.getAttribute('href') || '');
      const bad = hrefs.filter(h => /javascript:|file:|t3\.codes|t3code:|t3:/i.test(h));
      return {
        xss: window.__xss ?? null,
        hasChangesLink: hrefs.some(h => h.includes('/changes/task-2/src%2Fweb%2Fagent.tsx?line=18')),
        hasAgentLink: hrefs.some(h => h.includes('/agent/th-leader')),
        badLinks: bad.length,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        diffTheme: document.querySelector('.ichor-diff')?.getAttribute('data-theme') ?? null,
      };
    })()`)
    need(safety.xss === null, `Hostile HTML executed! window.__xss=${safety.xss}`)
    need(safety.hasChangesLink, "File link did not point to Changes view")
    need(safety.hasAgentLink, "Quest thread link did not point to Agent page")
    need(safety.badLinks === 0, `Found ${safety.badLinks} unsafe/dead links`)
    need(!safety.overflowX, "1280px dark overflowed horizontally")
    need(safety.diffTheme === "dark", `Expected dark diff theme, got ${safety.diffTheme}`)

    const desktopDarkPng = join(tmp, "desktop-dark.png")
    if (writeShots) {
      await cdp.eval(`document.querySelector('.ag-scroll').scrollTop = 0`)
      await Bun.sleep(150)
      await cdp.shot(desktopDarkPng)
    }

    // 2. Desktop with prefers-color-scheme: light (1280x860): Ichor stays dark
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await Bun.sleep(150)
    const staysDarkDesk = await cdp.eval<string | null>(`document.querySelector('.ichor-diff')?.getAttribute('data-theme')`)
    need(staysDarkDesk === "dark", `AgentPage switched away from dark on a light device: ${staysDarkDesk}`)
    const overflowLight = await cdp.eval<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)
    need(!overflowLight, "1280px light-device overflowed horizontally")
    const desktopLightPng = join(tmp, "desktop-light.png")
    if (writeShots) await cdp.shot(desktopLightPng)

    // Restore dark for interactive tests
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await Bun.sleep(80)

    // 3. Load part 2 of long message + load older messages
    await cdp.eval(`document.querySelector('.ag-more-part').click()`)
    await waitFor(`document.body.textContent.includes('Loaded second part of this long message.')`, "message part 2 loaded")

    await cdp.eval(`document.querySelector('.ag-older-btn').click()`)
    await waitFor(`document.body.textContent.includes('Older initial scan of the repository.')`, "older messages loaded")

    // 4. Scroll up away from bottom -> push a new message -> scroll place kept & "New messages" button appears!
    const topBefore = await cdp.eval<number>(`(() => {
      const sc = document.querySelector('.ag-scroll');
      sc.scrollTop = 10;
      sc.dispatchEvent(new Event('scroll'));
      return sc.scrollTop;
    })()`)
    await fetch(`${baseUrl}/test-push`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Live update arrived while reading above." }),
    })
    await waitFor(`document.body.textContent.includes('Live update arrived while reading above.')`, "live poll message appeared")
    await waitFor(`Boolean(document.querySelector('.ag-fresh'))`, "New messages button appeared")
    const topAfter = await cdp.eval<number>(`document.querySelector('.ag-scroll').scrollTop`)
    need(Math.abs(topAfter - topBefore) < 20, `Scroll position jumped while reading above: ${topBefore} -> ${topAfter}`)

    // Click "New messages" -> button disappears & scrolled near bottom
    await cdp.eval(`document.querySelector('.ag-fresh').click()`)
    await waitFor(`!document.querySelector('.ag-fresh')`, "New messages button dismissed after click")

    // 5. Refusal keeps the draft; acceptance sends the order and clears the draft
    await cdp.eval(`(() => {
      window.__agentTest.setRefuse(true);
      const ta = document.querySelector('.ag-say textarea');
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, 'Keep this draft when refused');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await Bun.sleep(40)
    await cdp.eval(`document.querySelector('.ag-send').click()`)
    await waitFor(`(document.querySelector('.ag-say-err')?.textContent || '').includes('did not accept')`, "refusal error displayed")
    const keptDraft = await cdp.eval<string>(`document.querySelector('.ag-say textarea').value`)
    need(keptDraft === "Keep this draft when refused", `Draft was lost on refusal: "${keptDraft}"`)

    await cdp.eval(`window.__agentTest.setRefuse(false)`)
    await Bun.sleep(40)
    await cdp.eval(`document.querySelector('.ag-send').click()`)
    await waitFor(`window.__agentTest.sent.length === 1 && document.querySelector('.ag-say textarea').value === ''`, "accepted message sent and cleared draft")
    await waitFor(`document.body.textContent.includes('Keep this draft when refused')`, "owner message appeared in stream")

    // 6. Agent ends -> stops polling!
    await fetch(`${baseUrl}/test-push`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ end: true }),
    })
    await waitFor(`(document.querySelector('.ag-state')?.textContent || '').includes('Finished') && !document.querySelector('.ag-say')`, "agent ended and hid write box")
    const hitsAtEnd = pollHitsAfterEnd
    await Bun.sleep(700)
    need(pollHitsAfterEnd === hitsAtEnd, `Polled ${pollHitsAfterEnd - hitsAtEnd} times after agent ended!`)

    // 7. Phone 390x844 dark & light: waiting agent with question + choices + diff block, touch targets >= 44px, textarea >= 16px
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await cdp.eval(`window.__agentTest.setMode('waiting')`)
    await waitFor(`Boolean(document.querySelector('.ag-question'))`, "waiting question rendered")
    await cdp.eval(`document.querySelector('[data-diff-block]')?.scrollIntoView({ block: 'center' })`)
    await waitFor(`(document.querySelector('diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) >= 2`, "phone diff block rendered")
    await Bun.sleep(150)

    const phoneMetrics = await cdp.eval<{ overflowX: boolean; textareaFontPx: number; minTouchPx: number }>(`(() => {
      const ta = document.querySelector('.ag-say textarea');
      const btns = [...document.querySelectorAll('.ag-choice, .ag-send, .ag-told > summary')];
      const heights = btns.map(b => b.getBoundingClientRect().height).filter(h => h > 0);
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        textareaFontPx: parseFloat(getComputedStyle(ta).fontSize),
        minTouchPx: Math.round(Math.min(...heights)),
      };
    })()`)
    need(!phoneMetrics.overflowX, "390px dark overflowed horizontally")
    need(phoneMetrics.textareaFontPx >= 16, `Phone textarea font-size too small: ${phoneMetrics.textareaFontPx}px`)
    need(phoneMetrics.minTouchPx >= 44, `Phone touch target too small: ${phoneMetrics.minTouchPx}px`)

    const phoneDarkPng = join(tmp, "phone-dark.png")
    if (writeShots) await cdp.shot(phoneDarkPng)

    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await Bun.sleep(150)
    const staysDarkPhone = await cdp.eval<string | null>(`document.querySelector('.ichor-diff')?.getAttribute('data-theme')`)
    need(staysDarkPhone === "dark", `Phone AgentPage switched away from dark on a light device: ${staysDarkPhone}`)
    const phoneLightOverflow = await cdp.eval<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)
    need(!phoneLightOverflow, "390px light-device overflowed horizontally")
    const phoneLightPng = join(tmp, "phone-light.png")
    if (writeShots) await cdp.shot(phoneLightPng)

    // Also verify 360px narrow phone width has zero sideways scroll
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 780, deviceScaleFactor: 2, mobile: true })
    await Bun.sleep(100)
    const phone360Overflow = await cdp.eval<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)
    need(!phone360Overflow, "360px phone layout overflowed horizontally")

    // Clicking a question choice sends its answer
    await cdp.eval(`document.querySelector('.ag-choice').click()`)
    await waitFor(`window.__agentTest.sent.some(s => s.text === 'Show earlier tries directly under the task.')`, "question choice sent")

    // 8. Additional roles/states on desktop (Leader plan, Judge failed, Lost kept copy, God turn, AgentList)
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })

    await cdp.eval(`window.__agentTest.setMode('leader')`)
    await waitFor(`document.body.textContent.includes('Leader Ada') && document.body.textContent.includes('Taken for granted')`, "Leader plan rendered")
    await fullThread.check(cdp, waitFor, writeShots ? shotsDir : undefined)
    const leaderPng = join(tmp, "leader-plan.png")
    if (writeShots) { await Bun.sleep(120); await cdp.shot(leaderPng) }

    await cdp.eval(`window.__agentTest.setMode('failed')`)
    await waitFor(`document.body.textContent.includes('Angel in round 2') && document.body.textContent.includes('Sent back')`, "Failed Judge rendered")
    const judgePng = join(tmp, "judge-failed.png")
    if (writeShots) { await Bun.sleep(120); await cdp.shot(judgePng) }

    await cdp.eval(`window.__agentTest.setMode('lost')`)
    await waitFor(`document.body.textContent.includes('showing what Ichor saved')`, "Lost kept copy rendered")

    await cdp.eval(`window.__agentTest.setMode('god')`)
    await waitFor(`document.body.textContent.includes('God of Ichor') && document.body.textContent.includes('Open the conversation')`, "God turn rendered")
    const godPng = join(tmp, "god-turn.png")
    if (writeShots) { await Bun.sleep(120); await cdp.shot(godPng) }

    await cdp.eval(`window.__agentTest.setMode('list')`)
    await waitFor(`document.querySelectorAll('.ag-row').length >= 3 && document.querySelectorAll('.ag-try').length === 1`, "AgentList rendered with nested earlier try")
    const listPng = join(tmp, "agent-list.png")
    if (writeShots) { await Bun.sleep(120); await cdp.shot(listPng) }

    await mission.check(cdp, waitFor, writeShots ? shotsDir : undefined)
    need(consoleErrors.length === 0, `Browser console was not empty:\n${consoleErrors.join("\n")}`)
    need(externalRequests.length === 0, `Unexpected external network requests:\n${externalRequests.join("\n")}`)

    // Compose clean proof screenshots when --shots is passed
    if (writeShots) {
      const compose = async (
        outFile: string,
        title: string,
        panels: { label: string; file: string; w: number; h: number }[],
        cols: number,
      ) => {
        const gap = 20, pad = 24, headH = 44, labelH = 26
        const rows = Math.ceil(panels.length / cols)
        const maxW = Math.max(...panels.map(p => p.w))
        const maxH = Math.max(...panels.map(p => p.h))
        const totalW = pad * 2 + cols * maxW + (cols - 1) * gap
        const totalH = pad * 2 + headH + rows * (maxH + labelH) + (rows - 1) * gap
        const html = `<!doctype html><meta charset="utf-8"><style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          html, body { background: #111318; color: #eceef3; font: 14px/1.3 system-ui, sans-serif; overflow: hidden; }
          body { width: ${totalW}px; height: ${totalH}px; padding: ${pad}px; display: grid; gap: 12px; align-content: start; }
          h1 { font-size: 16px; font-weight: 650; height: 32px; display: flex; align-items: center; }
          .grid { display: grid; grid-template-columns: repeat(${cols}, ${maxW}px); gap: ${gap}px; }
          figure { display: grid; gap: 6px; }
          figcaption { font-size: 12.5px; color: #969cab; font-weight: 600; height: 20px; }
          img { width: ${maxW}px; height: ${maxH}px; object-fit: cover; object-position: top; border-radius: 12px; border: 1px solid #2b2f3a; display: block; }
        </style><body><h1>${title}</h1><div class="grid">${panels.map(p =>
          `<figure><figcaption>${p.label}</figcaption><img src="${pathToFileURL(p.file).href}"></figure>`,
        ).join("")}</div></body>`
        const f = join(tmp, `sheet-${Math.random().toString(36).slice(2)}.html`)
        writeFileSync(f, html)
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: totalW, height: totalH, deviceScaleFactor: 1, mobile: false })
        await cdp.send("Page.navigate", { url: pathToFileURL(f).href })
        await Bun.sleep(250)
        await cdp.shot(outFile)
        console.log(`SHOT ${outFile}`)
      }

      await compose(
        join(shotsDir, "q15-5-agent-desktop.png"),
        "Ichor AgentPage — Desktop dark & light (1280 px, folded prompt, @pierre/diffs block, write box)",
        [
          { label: "Dark desktop (1280×860)", file: desktopDarkPng, w: 1024, h: 688 },
          { label: "Light desktop (1280×860)", file: desktopLightPng, w: 1024, h: 688 },
        ],
        1,
      )
      await compose(
        join(shotsDir, "q15-5-agent-phone.png"),
        "Ichor AgentPage — Phone dark & light (390 px, waiting question + choices + diff block)",
        [
          { label: "Dark phone (390×844)", file: phoneDarkPng, w: 390, h: 844 },
          { label: "Light phone (390×844)", file: phoneLightPng, w: 390, h: 844 },
        ],
        2,
      )
      await compose(
        join(shotsDir, "q15-5-agent-states.png"),
        "Ichor AgentPage & AgentList — Leader plan, Judge verdict, God turn & Quest agent list (1280 px)",
        [
          { label: "Leader Ada plan (1280×860)", file: leaderPng, w: 800, h: 538 },
          { label: "Judge round 2 verdict (1280×860)", file: judgePng, w: 800, h: 538 },
          { label: "God of Ichor turn (1280×860)", file: godPng, w: 800, h: 538 },
          { label: "Quest AgentList with earlier try (1280×860)", file: listPng, w: 800, h: 538 },
        ],
        2,
      )
    }

    cdp.close()
    console.log(
      `Browser check PASS: 1280+390 dark+light no-overflow, @pierre/diffs rendered, live poll + scroll preserved + New messages, refusal kept draft, send cleared draft, stopped polling on end, phone touch=${phoneMetrics.minTouchPx}px font=${phoneMetrics.textareaFontPx}px, XSS inert, console empty, 0 external requests`,
    )
  } finally {
    try { server?.stop(true) } catch {}
    try { chromeProc?.kill() } catch {}
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

const args = process.argv.slice(2)
const shotIdx = args.indexOf("--shots")
const writeShots = shotIdx >= 0
const shotsDir = writeShots && args[shotIdx + 1] && !args[shotIdx + 1]!.startsWith("-")
  ? resolve(args[shotIdx + 1]!)
  : join(process.env.HOME || homedir(), "ichor", "shots")

checkPlaces()
checkStaticSsr()
console.log("Static places.ts + AgentView + AgentList + Markdown SSR check PASS")
await checkInBrowser(writeShots, shotsDir)
