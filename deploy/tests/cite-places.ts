/**
 * Browser & SSR tests for citing passages from Quest Pages, Angel Findings, Proofs, Tasks,
 * Agent Pages, God's Turns, Changed Lines (shadow-rooted @pierre/diffs), multi-page drafts,
 * and Shared-God Quest Pages (Quest 37 Task 3).
 *
 * Runs independent places side by side, each with its own browser page and throwaway Ichor server.
 * Pass `--shots DIR` to write desktop & phone (dark & light OS preference) screenshots of the bar,
 * composer chips, and lit target places.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { StoredTranscript } from "../../src/agents.ts"
import { formatCites } from "../../src/cite.ts"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { Message, Quest, Task } from "../../src/types.ts"
import { AgentView } from "../../src/web/agent.tsx"
import { ChangesView, extractPatchLines } from "../../src/web/changes.tsx"
import { GONE_OR_CHANGED_LINE, questCiteAttr } from "../../src/web/cite.tsx"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { JudgeRounds } from "../../src/web/quest.tsx"
import { TaskList } from "../../src/web/tasks.tsx"
import {
  assertNoOverflow,
  assertNoPageErrors,
  contrastScript,
  deleteSeedDoc,
  eq,
  installErrorGuard,
  mouseDragSubstring,
  need,
  parseShotsDir,
  replaceSeedDoc,
  selectSubstring, still, seen } from "../cite-helpers.ts"
import { leaders, NOW, project as sampleProject } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage, type SeedDoc } from "../page.ts"

const shotsDir = parseShotsDir()

// ==========================================================================
// 1. PURE SSR & SOURCE-SCOPE CHECKS (always run, even without Chromium)
// ==========================================================================

{
  const ssrQuest: Quest = {
    id: "q-ssr-1",
    n: 42,
    project: sampleProject.id,
    title: "SSR Quest Title",
    goal: "SSR_GOAL_TEXT",
    words: ["SSR_OWNER_WORDS"],
    state: "working",
    round: 2,
    at: NOW - 40_000,
    why: "SSR_RAW_WHY",
    built: "Built the quest cleanly.",
    look: "SSR_LOOK_PATH",
    plan: {
      summary: "Public plan summary text.",
      assumed: ["SSR_ASSUMED_ITEM"],
      risks: ["SSR_RISK_ITEM"],
      tests: ["SSR_TEST_ITEM"],
    },
    findings: [
      { n: 1, text: "SSR_FINDING_ONE", weight: "must", rounds: [1], open: true },
      { n: 2, text: "SSR_LATER_ITEM", weight: "later", rounds: [1], open: true },
    ],
    evidence: ["SSR_EVIDENCE_ITEM"],
    learned: { memory: ["SSR_MEMORY"], skills: [{ name: "SkillA", text: "SSR_SKILL" }] },
    cleanup: { tries: 1, at: NOW - 1000, left: [{ kind: "server", server: "north", why: "SSR_LEFTOVER" }] },
    events: [
      { at: NOW - 40_000, what: "posted" },
      { at: NOW - 30_000, what: "judge", n: 1, server: "south" },
      { at: NOW - 25_000, what: "back", n: 1, server: "south", why: "SSR_ROUND_REASON" },
    ],
  }
  const ssrTasks: Task[] = [
    {
      id: "t-ssr-1",
      quest: ssrQuest.id,
      n: 1,
      title: "SSR_TASK_TITLE",
      brief: "SSR_TASK_BRIEF",
      done_means: "SSR_DONE_MEANS",
      result: "SSR_TASK_RESULT",
      summary: "SSR_TASK_SUMMARY",
      checked: "SSR_TASK_CHECKED",
      why: "SSR_TASK_WHY",
      after: [],
      state: "done",
      tries: 1,
      prove: [{ run: "bun test ssr", why: "SSR_PROVE_WHY" }],
    },
  ]

  // 1a. Workspace quest page SSR: goal/words, plan, why, leftover, learned, timeline, findings, proof, and task get data-cite!
  const wsHtml = renderToStaticMarkup(createElement(QuestPageView, {
    q: ssrQuest,
    questId: ssrQuest.id,
    tasks: ssrTasks,
    project: sampleProject,
    leaders,
    users: [],
    media: [],
    backTo: `w/${sampleProject.id}/chat`,
    backLabel: "Back to God",
    backShort: "God",
    target: "why",
    now: NOW,
    tell: () => true,
  }))
  const wsCites = [...wsHtml.matchAll(/data-cite="([^"]+)"/g)].map(m =>
    JSON.parse(m[1]!.replaceAll("&quot;", '"').replaceAll("&amp;", "&")) as Record<string, unknown>,
  )
  const wsParts = new Set(wsCites.map(c => c.part).filter((p): p is string => typeof p === "string"))
  for (const expected of ["asked", "plan", "why", "learned", "timeline", "finding-1", "later", "proof"]) {
    need(wsParts.has(expected), `Workspace quest page SSR missing data-cite part="${expected}"; got ${[...wsParts].join(", ")}`)
  }
  const leftoverHtml = renderToStaticMarkup(createElement(QuestPageView, {
    q: { ...ssrQuest, state: "stopped", cleaned: true },
    questId: ssrQuest.id,
    tasks: ssrTasks,
    project: sampleProject,
    leaders,
    users: [],
    media: [],
    backTo: `w/${sampleProject.id}/chat`,
    backLabel: "Back to God",
    backShort: "God",
    target: "leftover",
    now: NOW,
    tell: () => true,
  }))
  const leftoverParts = new Set(
    [...leftoverHtml.matchAll(/data-cite="([^"]+)"/g)]
      .map(m => JSON.parse(m[1]!.replaceAll("&quot;", '"').replaceAll("&amp;", "&")) as Record<string, unknown>)
      .map(c => c.part)
      .filter((p): p is string => typeof p === "string"),
  )
  need(leftoverParts.has("leftover"), `Stopped cleaned quest page SSR missing data-cite part="leftover"; got ${[...leftoverParts].join(", ")}`)

  // 1b. Legacy reusable TaskList and JudgeRounds also emit data-cite with task and round!
  const taskListHtml = renderToStaticMarkup(createElement(TaskList, { q: ssrQuest, tasks: ssrTasks, now: NOW }))
  need(taskListHtml.includes("data-cite=") && taskListHtml.includes("t-ssr-1"), "TaskList must emit data-cite with task id")
  const judgeRoundsHtml = renderToStaticMarkup(createElement(JudgeRounds, { q: ssrQuest, showReasons: true, showEvidence: true, now: NOW }))
  need(judgeRoundsHtml.includes("data-cite=") && judgeRoundsHtml.includes("round-1"), "JudgeRounds must emit data-cite with round")

  // 1c. Archived/disabled guard in questCiteAttr itself
  need(Boolean(questCiteAttr(ssrQuest, { part: "plan" })["data-cite"]), "questCiteAttr allows plan summary")
  eq(Object.keys(questCiteAttr(ssrQuest, { part: "asked", disabled: true })).length, 0, "questCiteAttr blocks disabled/archived quest")

  // 1d. AgentView (quest agent & God's turn) + ChangesView SSR data-cite / data-cite-diff + extractPatchLines
  const agHtml = renderToStaticMarkup(createElement(AgentView, {
    project: sampleProject,
    questId: ssrQuest.id,
    questN: ssrQuest.n,
    questTitle: ssrQuest.title,
    data: {
      agent: { thread: "thr-ssr-1", role: "builder", n: 1, server: "local", model: "claude/opus", started: NOW - 10_000, ended: NOW - 5_000, state: "done" },
      messages: [
        { i: 0, turn: 1, who: "told", text: "SSR agent prompt" },
        { i: 1, turn: 1, who: "owner", text: "SSR owner note" },
        { i: 2, turn: 1, who: "agent", text: "SSR agent answer", result: { done: true, result: "SSR result line" } },
      ],
      first: 0,
      total: 3,
      mark: "m1",
    },
    now: NOW,
  }))
  need(agHtml.includes("data-cite=") && agHtml.includes("thr-ssr-1"), "AgentView SSR must emit data-cite with agent thread")
  const agDisabledHtml = renderToStaticMarkup(createElement(AgentView, {
    project: sampleProject,
    questId: ssrQuest.id,
    citeDisabled: true,
    data: {
      agent: { thread: "thr-ssr-1", role: "builder", n: 1, server: "local", model: "claude/opus", started: NOW - 10_000, ended: NOW - 5_000, state: "done" },
      messages: [{ i: 0, turn: 1, who: "agent", text: "Archived agent answer" }],
      first: 0,
      total: 1,
      mark: "m1",
    },
    now: NOW,
  }))
  need(!agDisabledHtml.includes("data-cite="), "Archived AgentView must emit zero data-cite")

  const godHtml = renderToStaticMarkup(createElement(AgentView, {
    project: sampleProject,
    data: {
      agent: { role: "god", thread: "thr-god-ssr", server: "local", model: "claude/opus", started: NOW - 20_000, ended: NOW - 15_000, state: "done" },
      messages: [{ i: 0, turn: 1, who: "agent", text: "SSR God turn text", result: { reply: "SSR God reply" } }],
      first: 0,
      total: 1,
      mark: "m2",
    },
    now: NOW,
  }))
  need(godHtml.includes("data-cite=") && godHtml.includes(`&quot;turn&quot;:${NOW - 20_000}`), "God turn AgentView SSR must emit data-cite with turn")

  const samplePatch = [
    "--- a/src/demo.ts",
    "+++ b/src/demo.ts",
    "@@ -1,3 +1,3 @@",
    " export const a = 1",
    "-export const b = 2",
    "+export const b = 20",
    " export const c = 3",
  ].join("\n")
  eq(extractPatchLines(samplePatch, 2, 2, "additions").text, "export const b = 20", "extractPatchLines single addition line")
  eq(extractPatchLines(samplePatch, 2, 2, "deletions").text, "export const b = 2", "extractPatchLines single deletion line")
  eq(extractPatchLines(samplePatch, 1, 3, "additions").text, " export const a = 1\n+export const b = 20\n export const c = 3", "extractPatchLines multi-line with prefixes")

  const chgHtml = renderToStaticMarkup(createElement(ChangesView, {
    questId: ssrQuest.id,
    projectId: sampleProject.id,
    questN: ssrQuest.n,
    view: "quest",
    onPlace: () => {},
    initial: {
      summary: {
        view: "quest",
        title: "Whole quest",
        mark: "m-chg",
        files: [{ path: "src/demo.ts", state: "changed", added: 1, removed: 1, kind: "text" }],
        total: 1,
        added: 1,
        removed: 1,
      },
      patches: { "src/demo.ts": { path: "src/demo.ts", patch: samplePatch, whole: false } },
    },
  }))
  need(chgHtml.includes("data-cite-diff=") && chgHtml.includes("src/demo.ts"), "ChangesView SSR must emit data-cite-diff")
}

// ==========================================================================
// 2. HEADLESS CHROMIUM BROWSER SCENES (side by side, own page + own server)
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in cite-places.ts.")
  process.exit(0)
}

const now = Date.now()
const ago = (min: number) => now - min * 60_000
const LONG_GOAL_TAIL = "amber-lighthouse-9412 hidden behind Show all in the goal"
const LONG_GOAL = [
  "First paragraph describing why the quest page needs every section to be citable cleanly across desktop and phone viewports.",
  "Second paragraph adding enough prose so the initial fold threshold of three hundred and twenty characters is crossed cleanly in every viewport.",
  `Third paragraph containing ${LONG_GOAL_TAIL} and ending with ${Array.from({ length: 320 }, (_, i) => `tok${String(i).padStart(3, "0")}`).join(" ")}`,
].join("\n\n")

function baseDocs(): SeedDoc[] {
  return [
    { kind: "user", doc: { id: "owner", name: "Mario", email: "owner@example.com", role: "owner", at: ago(1000) } },
    { kind: "user", doc: { id: "guest-1", name: "Maya", email: "maya@example.com", role: "guest", at: ago(900) } },
    { kind: "project", doc: { ...sampleProject, id: "lantern", name: "Lantern", archived: undefined } },
    { kind: "server", doc: { id: "local", ssh: null, on: true, load: { at: ago(0), online: true, cores: 4, load1: 0.2, freeGb: 8, totalGb: 16, diskGb: 50 } } },
    { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
    { kind: "message", doc: { id: "m-lantern-start", project: "lantern", from: "god", text: "Lantern God is standing by.", at: ago(50) } },
  ]
}

async function clickVisible(page: BrowserPage, selector: string, label: string) {
  const ok = await page.eval<boolean>(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.getClientRects().length > 0);
    if (!el) return false;
    el.scrollIntoView({ block: "center" });
    // A real tap also puts the cursor into a field, el.click() alone does not.
    if (el.matches("input, textarea")) el.focus();
    el.click();
    return true;
  })()`)
  need(ok, `Could not click visible ${selector} (${label})`)
}

async function openOwner(page: BrowserPage, url: string, key: string, hash: string, waitSelector: string, label: string) {
  await installErrorGuard(page)
  await page.goto(`${url}/open/${encodeURIComponent(key)}`)
  await page.waitFor(`document.querySelector(".mn-scroll .mn-row")`, `${label}: owner signed in`, 25_000)
  await page.eval(`location.hash = ${JSON.stringify(hash)}`)
  await page.waitFor(waitSelector, `${label}: target view loaded`, 25_000)
}

/** Runs independent scene functions side by side with bounded concurrency so parallel server builds never starve page loads. */
async function runPool(tasks: readonly (() => Promise<void>)[], concurrency: number) {
  let next = 0
  const worker = async () => {
    while (next < tasks.length) {
      const fn = tasks[next++]!
      await fn()
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker))
}

async function fetchStoredMessage(url: string, key: string, msgId: string): Promise<Message> {
  // The page shows a message at once, a moment before the server has it.
  const ask = () => fetch(`${url}/api/message/${encodeURIComponent(msgId)}`, {
    headers: { authorization: `Bearer ${key}` },
  })
  let res = await ask()
  for (let n = 0; res.status === 404 && n < 50; n++) { await Bun.sleep(100); res = await ask() }
  need(res.ok, `GET /api/message/${msgId} failed: ${res.status}`)
  return (await res.json()) as Message
}

async function checkAwayBarPhoneGeometry(page: BrowserPage, label: string) {
  for (const [w, h, theme] of [[390, 844, "dark"], [360, 800, "light"]] as const) {
    await page.setViewport({ width: w, height: h, mobile: true, theme })
    await Bun.sleep(40)
    await assertNoOverflow(page, `${label} ${w}px ${theme}`)
    const geo = await page.eval<{
      clearOfPhoneBar: boolean
      noteFont: number
      closeH: number
      goH: number
      inViewport: boolean
    }>(`(() => {
      const bar = document.querySelector(".cite-away-bar");
      const br = bar.getBoundingClientRect();
      const pb = document.querySelector(".mn-phonebar");
      const pbr = pb && pb.getClientRects().length > 0 ? pb.getBoundingClientRect() : null;
      const note = document.querySelector(".cite-away-note");
      const close = document.querySelector(".cite-away-close").getBoundingClientRect();
      const go = document.querySelector(".cite-away-go").getBoundingClientRect();
      return {
        clearOfPhoneBar: !pbr || br.bottom <= pbr.top + 1,
        noteFont: parseFloat(getComputedStyle(note).fontSize),
        closeH: Math.round(close.height),
        goH: Math.round(go.height),
        inViewport: br.left >= 0 && br.right <= window.innerWidth + 1 && br.top >= 0 && br.bottom <= window.innerHeight + 1,
      };
    })()`)
    need(geo.clearOfPhoneBar, `${label} ${w}px: away bar covered phone tab bar: ${JSON.stringify(geo)}`)
    need(geo.noteFont >= 16, `${label} ${w}px: away bar comment font-size < 16px: ${geo.noteFont}`)
    need(geo.closeH >= 44 && geo.goH >= 44, `${label} ${w}px: away bar tap targets < 44px: ${JSON.stringify(geo)}`)
    need(geo.inViewport, `${label} ${w}px: away bar outside viewport: ${JSON.stringify(geo)}`)

    const fails = await page.eval<{ text: string; ratio: number }[]>(contrastScript(".cite-away-bar"))
    need(fails.length === 0, `${label} ${w}px ${theme}: away bar contrast < 4.5: ${JSON.stringify(fails)}`)
  }
}

const browser = await startBrowser({ chromeBin })
const started = Date.now()
let proofSummaryLines: string[] = []

try {
  await runPool([
    // =========================================================================
    // SCENE 1: QUEST PAGE (Plan risks, long Goal + Show all + cut, Proof output,
    //          Delivered built/look, Details timeline, Mouse + Keyboard + Touch,
    //          Back to place + highlight, Gone/changed words banner)
    // =========================================================================
    async () => {
      const qMain: Quest = {
        id: "q-page-1",
        n: 7,
        project: "lantern",
        title: "Refine quest layout and proof output",
        goal: LONG_GOAL,
        words: [
          "Keep every heading sharp on narrow phones.",
          "Second owner note about spacing.",
          "Third owner note crimson-lantern-5510 hidden behind Show all words.",
        ],
        state: "working",
        round: 1,
        at: ago(45),
        why: "RAW_QUEST_WHY_LINE_8821",
        plan: {
          summary: "Tighten quest layout margins and expose proof output.",
          assumed: ["Font tokens stay dark-only."],
          risks: ["Narrow 360px phones may wrap long command lines."],
          tests: ["Run bun run phone across 360px and 390px."],
        },
        learned: {
          memory: ["Always measure 360px phone layout before shipping."],
          skills: [{ name: "PhoneCheck", text: "Inspect horizontal scroll at 360px." }],
        },
        cleanup: {
          tries: 1,
          at: ago(5),
          left: [{ kind: "worktree", server: "north", path: "/tmp/wt", why: "stale lockfile kept" }],
        },
        // The page draws proof rows from the Angel's check of the wishes (or from tasks), never from proofs alone.
        asked: [{ of: 1, what: "The proof of the layout can be read.", there: true, saw: "It ran.", proofs: ["pf-1"] }],
        proofs: [{
          id: "pf-1",
          what: { run: "bun deploy/tests/cite-places.ts" },
          state: "ok",
          now: { key: "k1", commit: "1234567890ab", tree: "t1", code: 0, ms: 1200, at: ago(4), server: "north", last: "ok", out: "proofout1" },
        }],
        events: [
          { at: ago(45), what: "posted" },
          { at: ago(40), what: "planned" },
          { at: ago(35), what: "added", why: "timeline-event-note-3310 keep margins clean" },
        ],
      }
      const qDone: Quest = {
        id: "q-page-done",
        n: 8,
        project: "lantern",
        title: "Delivered dark steel rail",
        goal: "Polish steel rail",
        state: "delivered",
        round: 1,
        at: ago(30),
        ended: ago(10),
        built: "Delivered the dark steel navigation rail cleanly.",
        look: "Open the left rail on desktop or bottom bar on phone.",
      }
      const ichor = await startIchor({
        docs: [
          ...baseDocs(),
          { kind: "quest", doc: qMain },
          { kind: "quest", doc: qDone },
          { kind: "media", doc: { id: "proofout1", name: "proof.txt", type: "text/plain", size: 53, by: "ichor", at: Date.now() } },
        ],
        media: [{ id: "proofout1", bytes: new TextEncoder().encode("PASS cite-places-proof-output-7741\nAll assertions ok.\n") }],
      })
      const page = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })
      try {
        await openOwner(page, ichor.url, ichor.key, "#w/lantern/quest/q-page-1", `document.querySelector('[data-quest="q-page-1"]')`, "s1 quest")
        await assertNoOverflow(page, "s1 desktop initial")

        // 1a. Mouse drag on Plan risk (inside initially closed Plan fold)
        await clickVisible(page, '[data-target="plan"] > summary', "open Plan fold")
        await page.waitFor(`[...document.querySelectorAll('[data-target="plan"] .gq-list')].some(e => e.getClientRects().length > 0)`, "s1 plan opened")
        await mouseDragSubstring(page, '[data-target="plan"] .gq-list', "wrap long command lines.")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s1 float on plan risk")
        const fPos = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector(".cite-float").getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`)
        await page.mouseClick(fPos.x, fPos.y)
        await page.waitFor(`Boolean(document.querySelector(".cite-away-bar")) && document.activeElement?.classList?.contains("cite-away-note")`, "s1 away bar opened and comment focused on desktop")
        await page.type("Handle wrapping on 360px too.")
        await page.key("Enter")
        need(
          await page.eval<boolean>(`Boolean(document.querySelector(".cite-away-go")?.textContent?.includes("Write to the God")) && document.querySelector(".cite-away-count")?.textContent?.trim() === "1"`),
          "s1 away bar shows Write to the God + 1",
        )

        // Screenshots of the bar on desktop (dark & light OS preference)
        if (shotsDir) {
          await page.screenshot(join(shotsDir, "cite-places-bar-desktop-dark.png"))
          await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "light" })
          await Bun.sleep(40)
          await page.screenshot(join(shotsDir, "cite-places-bar-desktop-light.png"))
          await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
          await Bun.sleep(40)
        }

        // Cross button closes ONLY the bar, keeping the draft passage!
        await clickVisible(page, ".cite-away-close", "close away bar")
        await page.waitFor(`!document.querySelector(".cite-away-bar")`, "s1 away bar closed by cross")

        // 1b. Keyboard cite (Tab -> Enter) on LONG (>2,000 chars) Goal after clicking Show all -> says `cut` & count becomes 2!
        await clickVisible(page, '[data-target="asked"] .gq-goal button', "expand goal Show all")
        await page.waitFor(`[...document.querySelectorAll('[data-target="asked"] .gq-goal .gq-fold-content')].some(e => e.getClientRects().length > 0 && e.textContent.includes(${JSON.stringify(LONG_GOAL_TAIL)}))`, "s1 goal expanded")
        await page.eval(`(() => {
          const el = [...document.querySelectorAll('[data-target="asked"] .gq-goal .gq-fold-content')].find(e => e.getClientRects().length > 0);
          const r = document.createRange();
          r.selectNodeContents(el);
          const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
        })()`)
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s1 float on long goal")
        await page.key("Tab")
        await page.waitFor(`document.activeElement?.classList?.contains("cite-float")`, "s1 Tab focused Cite float")
        await page.key("Enter")
        await page.waitFor(`Boolean(document.querySelector(".cite-away-bar .cite-cut-tag")) && document.querySelector(".cite-away-count")?.textContent?.trim() === "2"`, "s1 long goal cited with cut tag and count 2")
        await page.key("Escape")

        // 1c. Keyboard Q on Proof output in src/web/proof.tsx -> count becomes 3!
        // A row can open by itself while the page settles, and a click would close it again. So it is only clicked while it is closed.
        await page.waitFor(`(() => {
          const row = [...document.querySelectorAll('[data-target="proof"] .proof-summary')].find(e => e.getClientRects().length > 0)?.closest("details");
          if (!row) return false;
          if (!row.open) { row.scrollIntoView({ block: "center" }); row.querySelector(".proof-summary").click(); return false; }
          return true;
        })()`, "s1 proof row open")
        await page.waitFor(`[...document.querySelectorAll('[data-target="proof"] pre.proof-out')].some(e => e.getClientRects().length > 0 && e.textContent.includes("cite-places-proof-output-7741"))`, "s1 proof output loaded")
        await selectSubstring(page, '[data-target="proof"] pre.proof-out', "cite-places-proof-output-7741")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s1 float on proof output")
        await page.key("q")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "3"`, "s1 proof output cited with count 3")

        // 1d. Click Write to the God -> goes to chat with focus straight in .say textarea!
        await clickVisible(page, ".cite-away-go", "Write to the God")
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".cite-chip").length === 3 && document.activeElement === document.querySelector(".say textarea")`, "s1 navigated to chat with 3 chips and focus in textarea")
        need(await page.eval<boolean>(`Boolean(document.querySelector(".cite-chip .cite-cut-tag"))`), "s1 long goal chip shows cut tag in composer")
        if (shotsDir) {
          await page.screenshot(join(shotsDir, "cite-places-chips-desktop-dark.png"))
        }

        // Send and verify stored cites via /api/message/:id
        await page.type("Fix these three quest page items.")
        await page.key("Enter")
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 0 && [...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Fix these three quest page items."))`, "s1 sent message")
        const msgId = await page.eval<string>(`(() => {
          const item = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Fix these three quest page items."));
          return item?.getAttribute("data-msg") || "";
        })()`)
        const stored = await fetchStoredMessage(ichor.url, ichor.key, msgId)
        eq(stored.cites?.length, 3, "s1 server stored 3 cites")
        eq(stored.cites![0]!.part, "plan", "s1 cite 1 part=plan")
        need(stored.cites![0]!.text.includes("wrap long command lines"), `s1 cite 1 text: ${stored.cites![0]!.text}`)
        eq(stored.cites![0]!.note, "Handle wrapping on 360px too.", "s1 cite 1 comment")
        eq(stored.cites![1]!.part, "asked", "s1 cite 2 part=asked")
        need((stored.cites![1]!.of ?? 0) > 2000 && stored.cites![1]!.text.includes("[...]"), `s1 cite 2 cut metadata: ${JSON.stringify(stored.cites![1])}`)
        eq(stored.cites![2]!.part, "proof", "s1 cite 3 part=proof")
        eq(stored.cites![2]!.text, "cite-places-proof-output-7741", "s1 cite 3 proof text")

        // 1e. Way back: tap Plan risk cite -> opens QuestPage, unfolds Plan, lights up exact words; Back returns to chat!
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Fix these three quest page items."));
          msg.querySelectorAll(".cite-card-main")[0].click();
        })()`)
        await page.waitFor(`location.pathname.startsWith("/lantern/7-") && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s1 plan risk jumped and lit up")
        const litPlan = await seen(page, `[...(CSS.highlights?.get("ichor-cite") ?? [])].map(r => r.toString()).join(" ")`, "the lit words")
        need(litPlan.includes("wrap long command lines"), `s1 lit plan text mismatch: ${litPlan}`)

        if (shotsDir) {
          await page.screenshot(join(shotsDir, "cite-places-lit-desktop-dark.png"))
          await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "light" })
          await Bun.sleep(40)
          await page.screenshot(join(shotsDir, "cite-places-lit-desktop-light.png"))
          await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
          await Bun.sleep(40)
        }

        await page.eval(`history.back()`)
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".gchat-item-msg .cite-card-main").length > 0`, "s1 Back returned to chat")

        // Way back to Proof output -> opens Proof row, loads /media/proofout1, lights up exact output!
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Fix these three quest page items."));
          msg.querySelectorAll(".cite-card-main")[2].click();
        })()`)
        await page.waitFor(`location.pathname.startsWith("/lantern/7-") && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s1 proof output jumped and lit up")
        const litProof = await seen(page, `[...(CSS.highlights?.get("ichor-cite") ?? [])].map(r => r.toString()).join(" ")`, "the lit words")
        need(litProof.includes("cite-places-proof-output-7741"), `s1 lit proof mismatch: ${litProof}`)
        await page.eval(`history.back()`)
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".gchat-item-msg .cite-card-main").length > 0`, "s1 Back returned from proof")

        // Way back to Goal (long, cut, behind Show all) -> expands Show all and lights up!
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Fix these three quest page items."));
          msg.querySelectorAll(".cite-card-main")[1].click();
        })()`)
        await page.waitFor(`location.pathname.startsWith("/lantern/7-") && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s1 long goal expanded Show all and lit up")
        await page.eval(`history.back()`)
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".gchat-item-msg .cite-card-main").length > 0`, "s1 Back returned from goal")

        // 1f. Place changed/taken away: overwrite qMain.goal on server, restart, tap goal cite -> goes to quest page & shows gone/changed banner!
        await ichor.stop()
        replaceSeedDoc(ichor.homeDir, "quest", { ...qMain, goal: "Completely rewritten goal with none of the earlier words." })
        await ichor.restart()
        await page.reload()
        await page.waitFor(`[...document.querySelectorAll(".gchat-item-msg")].some(el => el.textContent.includes("Fix these three quest page items."))`, "s1 chat reloaded after goal rewrite", 20_000)
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Fix these three quest page items."));
          msg.querySelectorAll(".cite-card-main")[1].click();
        })()`)
        await page.waitFor(`document.querySelector(".cite-gone-banner-line")?.textContent?.trim() === ${JSON.stringify(GONE_OR_CHANGED_LINE)}`, "s1 gone/changed banner appeared on quest page")
        const goneBannerText = await page.eval<string>(`document.querySelector(".cite-gone-banner-text")?.textContent || ""`)
        need(goneBannerText.includes("First paragraph describing why"), `s1 gone banner missing kept passage: ${goneBannerText}`)
        const goneContrast = await page.eval<{ text: string; ratio: number }[]>(contrastScript(".cite-gone-banner"))
        need(goneContrast.length === 0, `s1 gone banner contrast < 4.5: ${JSON.stringify(goneContrast)}`)

        // 1g. Phone 390px touch on delivered quest's `where to look` + 360px geometry + contrast!
        await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        await page.eval(`location.hash = "#w/lantern/quest/q-page-done"`)
        await page.waitFor(`Boolean(document.querySelector(".jf-v-look"))`, "s1 delivered quest loaded on phone")
        const lookPt = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector(".jf-v-look").getBoundingClientRect();
          return { x: Math.round(r.left + 12), y: Math.round(r.top + 8) };
        })()`)
        await page.touchStart(lookPt.x, lookPt.y)
        await selectSubstring(page, ".jf-v-look", "bottom bar on phone.")
        await page.touchEnd()
        await page.waitFor(`Boolean(document.querySelector(".cite-touch-bar .cite-touch-btn"))`, "s1 touch bar appeared on quest page")
        eq(await page.eval<number>(`document.querySelectorAll(".cite-float").length`), 0, "s1 touch must not show mouse float")
        await clickVisible(page, ".cite-touch-bar .cite-touch-btn", "tap touch Cite")
        await page.waitFor(`Boolean(document.querySelector(".cite-away-bar"))`, "s1 away bar appeared after touch Cite")
        eq(await page.eval<boolean>(`document.activeElement?.classList?.contains("cite-away-note")`), false, "s1 touch must NOT auto-focus away bar comment input")

        if (shotsDir) {
          await page.screenshot(join(shotsDir, "cite-places-bar-phone-dark.png"))
          await page.setViewport({ width: 390, height: 844, mobile: true, theme: "light" })
          await Bun.sleep(40)
          await page.screenshot(join(shotsDir, "cite-places-bar-phone-light.png"))
          await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
          await Bun.sleep(40)
        }
        await checkAwayBarPhoneGeometry(page, "s1 phone away bar")
        await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        await clickVisible(page, ".cite-away-note", "tap comment input on phone")
        await page.type("Check iPhone safe area.")
        await clickVisible(page, ".cite-away-go", "tap Write to the God on phone")
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".cite-chip").length === 1`, "s1 phone Write to the God reached chat")
        if (shotsDir) {
          await page.screenshot(join(shotsDir, "cite-places-chips-phone-dark.png"))
        }
        await page.eval(`document.querySelector(".say .send").click()`)
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 0 && [...document.querySelectorAll(".cite-card-note")].some(e => e.textContent.includes("Check iPhone safe area."))`, "s1 phone touch cite sent")

        // Tap the phone cite card -> jumps to delivered quest page & lights up `where to look` at 390px!
        await page.eval(`(() => {
          const cards = [...document.querySelectorAll(".cite-card")];
          const c = cards.find(el => el.textContent.includes("bottom bar on phone."));
          c.querySelector(".cite-card-main").click();
        })()`)
        await page.waitFor(`location.pathname.startsWith("/lantern/8-") && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s1 phone lit where to look")
        if (shotsDir) {
          await page.screenshot(join(shotsDir, "cite-places-lit-phone-dark.png"))
          await page.setViewport({ width: 390, height: 844, mobile: true, theme: "light" })
          await Bun.sleep(40)
          await page.screenshot(join(shotsDir, "cite-places-lit-phone-light.png"))
          await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        }

        await assertNoPageErrors(page, "scene 1 quest page")
        proofSummaryLines.push("scene 1 (quest page + proof + Show all + long cut + gone): PASS")
      } finally {
        await Promise.all([page.close(), ichor.close()])
      }
    },

    // =========================================================================
    // SCENE 2: FINDINGS OF THE ANGEL & EVIDENCE (open round, wounds + healed fold,
    //          evidence fold, small things left; mouse, keyboard, touch 390px; gone)
    // =========================================================================
    async () => {
      const qFight: Quest = {
        id: "q-fight-1",
        n: 12,
        project: "lantern",
        title: "Harden Angel trial findings",
        goal: "Fix every finding cleanly.",
        state: "working",
        round: 3,
        at: ago(60),
        findings: [
          { n: 1, text: "Healed wound obsidian-healed-101 from round one.", weight: "must", rounds: [1], open: false },
          { n: 2, text: "Healed wound silver-healed-202 from round two.", weight: "must", rounds: [2], open: false },
          { n: 3, text: "Open wound crimson-open-303 breaks 360px header alignment.", weight: "must", rounds: [2, 3], open: true },
          { n: 4, text: "Later polish note bronze-later-404 for icon padding.", weight: "later", rounds: [3], open: true },
        ],
        evidence: ["Angel verified zero overflow across 360px and 390px snapshots."],
        events: [
          { at: ago(60), what: "posted" },
          { at: ago(50), what: "judge", n: 1, server: "south" },
          { at: ago(45), what: "back", n: 1, server: "south", why: "Round one reason sapphire-r1-505 failed mobile check." },
          { at: ago(35), what: "judge", n: 2, server: "south" },
          { at: ago(30), what: "back", n: 2, server: "south", why: "Round two reason emerald-r2-606 clipped header." },
        ],
      }
      const ichor = await startIchor({ docs: [...baseDocs(), { kind: "quest", doc: qFight }] })
      const page = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })
      try {
        await openOwner(page, ichor.url, ichor.key, "#w/lantern/quest/q-fight-1", `document.querySelector('[data-target="rounds"]')`, "s2 fight")

        // 2a. Mouse drag on open finding #3
        await mouseDragSubstring(page, '[data-finding="3"] .jf-wound-text', "breaks 360px header alignment.")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s2 float on finding 3")
        const fPos = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector(".cite-float").getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`)
        await page.mouseClick(fPos.x, fPos.y)
        await page.waitFor(`Boolean(document.querySelector(".cite-away-bar"))`, "s2 away bar on finding 3")
        await page.type("Fix header alignment first.")
        await page.key("Enter")

        // 2b. Keyboard cite on open Round 1 face reason (JudgeRoundFaces)
        await clickVisible(page, '.jf-round-face[aria-label*="Round 1"]', "open Round 1 face")
        await page.waitFor(`Boolean(document.querySelector(".jf-round-detail .jf-round-why"))`, "s2 round 1 detail open")
        await selectSubstring(page, ".jf-round-detail .jf-round-why", "sapphire-r1-505 failed mobile check.")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s2 float on round 1")
        await page.key("q")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "2"`, "s2 round 1 cited")

        // 2c. Keyboard Tab+Enter on healed finding #1 (behind "Healed wounds" fold) + evidence fold
        await clickVisible(page, ".jf-wounds-section .gk-done-toggle", "expand Healed wounds")
        await page.waitFor(`Boolean(document.querySelector('[data-finding="1"] .jf-wound-text'))`, "s2 healed finding 1 visible")
        await selectSubstring(page, '[data-finding="1"] .jf-wound-text', "obsidian-healed-101")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s2 float on healed finding 1")
        await page.key("Tab")
        await page.key("Enter")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "3"`, "s2 healed finding 1 cited")

        await clickVisible(page, '[data-target="evidence"] .gk-done-toggle', "open What the Angel tried")
        await page.waitFor(`Boolean(document.querySelector('[data-target="evidence"] .jf-proof-list'))`, "s2 evidence opened")
        await selectSubstring(page, '[data-target="evidence"] .jf-proof-list', "zero overflow across 360px")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s2 float on evidence")
        await page.key("q")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "4"`, "s2 evidence cited")

        // Send all 4 and verify server stored exact parts & round labels
        await clickVisible(page, ".cite-away-go", "s2 Write to the God")
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".cite-chip").length === 4`, "s2 4 chips in chat")
        await page.type("Review all four Angel findings.")
        await page.key("Enter")
        await page.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Review all four Angel findings."))`, "s2 sent")
        const msgId = await page.eval<string>(`(() => {
          const item = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Review all four Angel findings."));
          return item?.getAttribute("data-msg") || "";
        })()`)
        const stored = await fetchStoredMessage(ichor.url, ichor.key, msgId)
        eq(stored.cites?.length, 4, "s2 stored 4 cites")
        eq(stored.cites![0]!.part, "finding-3", "s2 cite 1 finding-3")
        need(stored.cites![0]!.where.includes("round 3"), `s2 cite 1 where missing round 3: ${stored.cites![0]!.where}`)
        eq(stored.cites![0]!.note, "Fix header alignment first.", "s2 cite 1 comment")
        eq(stored.cites![1]!.part, "round-1", "s2 cite 2 round-1")
        need(stored.cites![1]!.where.includes("round 1"), `s2 cite 2 where missing round 1: ${stored.cites![1]!.where}`)
        eq(stored.cites![2]!.part, "finding-1", "s2 cite 3 finding-1")
        eq(stored.cites![3]!.part, "evidence", "s2 cite 4 evidence")

        // 2d. Way back: healed finding #1 auto-expands "Healed wounds" & lights up!
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Review all four Angel findings."));
          msg.querySelectorAll(".cite-card-main")[2].click();
        })()`)
        await page.waitFor(`location.pathname.startsWith("/lantern/12-") && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s2 healed finding lit up")
        const litHealed = await seen(page, `[...(CSS.highlights?.get("ichor-cite") ?? [])].map(r => r.toString()).join(" ")`, "the lit words")
        need(litHealed.includes("obsidian-healed-101"), `s2 lit healed mismatch: ${litHealed}`)
        await page.eval(`history.back()`)
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".gchat-item-msg .cite-card-main").length > 0`, "s2 Back from healed finding")

        // Way back: Round 1 opens Round 1 face panel & lights up!
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Review all four Angel findings."));
          msg.querySelectorAll(".cite-card-main")[1].click();
        })()`)
        await page.waitFor(`Boolean(document.querySelector(".jf-round-detail")) && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s2 round 1 opened and lit up")
        await page.eval(`history.back()`)
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".gchat-item-msg .cite-card-main").length > 0`, "s2 Back from round 1")

        // 2e. Finding removed -> goes to quest page & shows gone/changed banner with kept passage!
        await ichor.stop()
        replaceSeedDoc(ichor.homeDir, "quest", { ...qFight, findings: [] })
        await ichor.restart()
        await page.reload()
        await page.waitFor(`[...document.querySelectorAll(".gchat-item-msg")].some(el => el.textContent.includes("Review all four Angel findings."))`, "s2 reloaded after findings removed", 20_000)
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Review all four Angel findings."));
          msg.querySelectorAll(".cite-card-main")[0].click();
        })()`)
        await page.waitFor(`document.querySelector(".cite-gone-banner-line")?.textContent?.trim() === ${JSON.stringify(GONE_OR_CHANGED_LINE)}`, "s2 gone banner shown for removed finding")
        need((await page.eval<string>(`document.querySelector(".cite-gone-banner-text")?.textContent || ""`)).includes("breaks 360px header alignment"), "s2 gone banner kept finding passage")

        // 2f. Phone 390px touch on small things left (`later`)
        await ichor.stop()
        replaceSeedDoc(ichor.homeDir, "quest", qFight)
        await ichor.restart()
        await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        await page.goto(`${ichor.url}/#w/lantern/quest/q-fight-1`)
        await page.waitFor(`Boolean(document.querySelector('[data-target="later"] .jf-later-list'))`, "s2 later list on phone")
        const lp = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector('[data-target="later"] .jf-later-list').getBoundingClientRect();
          return { x: Math.round(r.left + 14), y: Math.round(r.top + 8) };
        })()`)
        await page.touchStart(lp.x, lp.y)
        await selectSubstring(page, '[data-target="later"] .jf-later-list', "bronze-later-404")
        await page.touchEnd()
        await page.waitFor(`Boolean(document.querySelector(".cite-touch-bar .cite-touch-btn"))`, "s2 phone touch bar on later")
        await clickVisible(page, ".cite-touch-bar .cite-touch-btn", "s2 tap touch Cite")
        await page.waitFor(`Boolean(document.querySelector(".cite-away-bar"))`, "s2 phone away bar on later")
        eq(await page.eval<boolean>(`document.activeElement?.classList?.contains("cite-away-note")`), false, "s2 phone touch did not auto-focus comment")
        await checkAwayBarPhoneGeometry(page, "s2 phone away bar")
        await assertNoPageErrors(page, "scene 2 findings")
        proofSummaryLines.push("scene 2 (Angel findings + rounds + healed + evidence + later + gone): PASS")
      } finally {
        await Promise.all([page.close(), ichor.close()])
      }
    },

    // =========================================================================
    // SCENE 3: TASKS (PartsMap detail: title, brief, done means, result, summary,
    //          check, reasons; mouse, keyboard, touch 390px; way back; deleted task)
    // =========================================================================
    async () => {
      const qTasks: Quest = {
        id: "q-tasks-1",
        n: 19,
        project: "lantern",
        title: "Build citation task coverage",
        goal: "Verify task citations.",
        state: "working",
        round: 1,
        at: ago(50),
      }
      const t1: Task = { id: "q-task-1", quest: qTasks.id, n: 1, title: "First setup part", brief: "Setup.", after: [], state: "done", tries: 1 }
      const t2: Task = { id: "q-task-2", quest: qTasks.id, n: 2, title: "Second setup part", brief: "Setup 2.", after: [1], state: "done", tries: 1 }
      const t3: Task = {
        id: "q-task-3",
        quest: qTasks.id,
        n: 3,
        title: "Wire forged task citation panel",
        brief: "Ensure task brief copper-brief-701 is selectable cleanly.",
        done_means: "Done means jade-done-702 verified with tests.",
        result: "Shipped forged citation panel without extra taps.",
        summary: "Summary quartz-summary-703 for the next worker.",
        checked: "bun test task3.ts\n14 passed cobalt-check-704",
        why: "Raw failure ruby-why-705 on initial pass.",
        tried: ["Earlier try onyx-tried-706 timed out."],
        after: [2],
        state: "done",
        tries: 2,
      }
      const t4: Task = { id: "q-task-4", quest: qTasks.id, n: 4, title: "Active running part", brief: "Still running.", after: [3], state: "running", tries: 1 }

      const ichor = await startIchor({
        docs: [
          ...baseDocs(),
          { kind: "quest", doc: qTasks },
          { kind: "task", doc: t1 },
          { kind: "task", doc: t2 },
          { kind: "task", doc: t3 },
          { kind: "task", doc: t4 },
        ],
      })
      const page = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })
      try {
        await openOwner(page, ichor.url, ichor.key, "#w/lantern/quest/q-tasks-1", `document.querySelector('[data-target="way"]')`, "s3 tasks")

        // Expand folded done stages and open task #3 details
        await clickVisible(page, ".gq-folded-strip", "expand folded done stages")
        await page.waitFor(`Boolean(document.querySelector('.gq-node[data-task-id="q-task-3"]'))`, "s3 task 3 visible")
        await clickVisible(page, '.gq-node[data-task-id="q-task-3"]', "open task 3 details")
        await page.waitFor(`Boolean(document.querySelector('[data-task-detail="q-task-3"]'))`, "s3 task 3 details opened")

        // 3a. Mouse drag on task brief -> Cite -> comment in bar
        await mouseDragSubstring(page, '[data-task-detail="q-task-3"]', "copper-brief-701")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s3 float on task brief")
        const fPos = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector(".cite-float").getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`)
        await page.mouseClick(fPos.x, fPos.y)
        await page.waitFor(`Boolean(document.querySelector(".cite-away-bar"))`, "s3 away bar on task brief")
        await page.type("Double-check brief wording.")
        await page.key("Enter")

        // 3b. Keyboard Tab+Enter on done_means + Q on Helper's note (`checked`)
        await selectSubstring(page, '[data-task-detail="q-task-3"]', "jade-done-702")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s3 float on done_means")
        await page.key("Tab")
        await page.key("Enter")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "2"`, "s3 done_means cited")

        await selectSubstring(page, '[data-task-detail="q-task-3"]', "cobalt-check-704")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s3 float on checked")
        await page.key("q")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "3"`, "s3 checked cited")

        // Send and verify stored cites have exact task id & passages
        await clickVisible(page, ".cite-away-go", "s3 Write to the God")
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".cite-chip").length === 3`, "s3 3 task chips in chat")
        await page.type("Check task 3 details.")
        await page.key("Enter")
        await page.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Check task 3 details."))`, "s3 sent")
        const msgId = await page.eval<string>(`(() => {
          const item = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Check task 3 details."));
          return item?.getAttribute("data-msg") || "";
        })()`)
        const stored = await fetchStoredMessage(ichor.url, ichor.key, msgId)
        eq(stored.cites?.length, 3, "s3 stored 3 task cites")
        for (const c of stored.cites!) eq(c.task, "q-task-3", "s3 cite task pointer")
        eq(stored.cites![0]!.note, "Double-check brief wording.", "s3 task comment")
        need(stored.cites![0]!.where.includes("task 3"), `s3 task where: ${stored.cites![0]!.where}`)

        // 3c. Way back: tapping task cite opens quest page, unfolds done stages, selects task 3, lights up exact words!
        const taskCard = `.gchat-item-msg[data-msg=${JSON.stringify(msgId)}] .cite-card-main`
        await page.waitFor(`document.querySelector(${JSON.stringify(taskCard)})`, "s3 task cite ready")
        await clickVisible(page, taskCard, "s3 open task brief")
        await page.waitFor(`Boolean(document.querySelector('[data-task-detail="q-task-3"]')) && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s3 task 3 opened and lit up")
        const litTask = await seen(page, `[...(CSS.highlights?.get("ichor-cite") ?? [])].map(r => r.toString()).join(" ")`, "the lit words")
        need(litTask.includes("copper-brief-701"), `s3 lit task mismatch: ${litTask}`)
        await page.eval(`history.back()`)
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".gchat-item-msg .cite-card-main").length > 0`, "s3 Back returned to chat")

        // 3d. Delete task 3 from server -> tapping task cite lands on quest page (nearest surviving place) & shows gone banner!
        await ichor.stop()
        deleteSeedDoc(ichor.homeDir, "task", "q-task-3")
        await ichor.restart()
        await page.reload()
        await page.waitFor(`document.querySelector(${JSON.stringify(taskCard)})`, "s3 reloaded after deleting task 3", 20_000)
        await clickVisible(page, taskCard, "s3 open deleted task brief")
        await page.waitFor(`location.pathname.startsWith("/lantern/19-") && document.querySelector(".cite-gone-banner-line")?.textContent?.trim() === ${JSON.stringify(GONE_OR_CHANGED_LINE)}`, "s3 deleted task showed gone banner on quest page")
        need((await page.eval<string>(`document.querySelector(".cite-gone-banner-text")?.textContent || ""`)).includes("copper-brief-701"), "s3 gone banner kept task passage")

        // 3e. Phone 390px touch on task summary/reasons (re-seed task 3 first)
        await ichor.stop()
        replaceSeedDoc(ichor.homeDir, "task", t3)
        await ichor.restart()
        await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        await page.goto(`${ichor.url}/#w/lantern/quest/q-tasks-1/task/q-task-3`)
        await page.waitFor(`Boolean(document.querySelector('[data-task-detail="q-task-3"]'))`, "s3 phone task 3 open")
        const tp = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector('[data-task-detail="q-task-3"]').getBoundingClientRect();
          return { x: Math.round(r.left + 20), y: Math.round(r.top + 40) };
        })()`)
        await page.touchStart(tp.x, tp.y)
        await selectSubstring(page, '[data-task-detail="q-task-3"]', "quartz-summary-703")
        await page.touchEnd()
        await page.waitFor(`Boolean(document.querySelector(".cite-touch-bar .cite-touch-btn"))`, "s3 phone touch bar on task summary")
        await clickVisible(page, ".cite-touch-bar .cite-touch-btn", "s3 phone tap Cite")
        await page.waitFor(`Boolean(document.querySelector(".cite-away-bar"))`, "s3 phone away bar on task summary")
        await checkAwayBarPhoneGeometry(page, "s3 phone task bar")
        await assertNoPageErrors(page, "scene 3 tasks")
        proofSummaryLines.push("scene 3 (tasks brief/done_means/check/summary + touch + deleted task gone): PASS")
      } finally {
        await Promise.all([page.close(), ichor.close()])
      }
    },

    // =========================================================================
    // SCENE 4: TWO PAGES IN ONE MESSAGE + SHARED-GOD QUEST PAGE (#w/hall/quest/...)
    // =========================================================================
    async () => {
      const GUEST_TOKEN = "guest-session-token-cite-places-scene-4-123456"
      const qA: Quest = {
        id: "q-two-a",
        n: 21,
        project: "lantern",
        title: "First cross-page quest",
        goal: "Cross-page goal alpha-page-801 from quest A.",
        state: "working",
        round: 1,
        at: ago(40),
      }
      const qB: Quest = {
        id: "q-two-b",
        n: 22,
        project: "lantern",
        title: "Second cross-page quest",
        goal: "Second goal.",
        state: "asking",
        round: 1,
        at: ago(30),
        plan: { summary: "Cross-page plan beta-page-802 from quest B.", assumed: [], risks: [], tests: [] },
      }
      const qHall: Quest = {
        id: "q-hall-1",
        n: 25,
        project: "hall",
        title: "Shared hall banner title",
        goal: "Shared hall quest goal.",
        words: ["Shared hall words."],
        state: "asking",
        round: 1,
        at: ago(20),
        plan: {
          summary: "Public hall plan summary allowed in shared God.",
          assumed: [],
          risks: ["Shared hall narrow-screen risk."],
          tests: [],
        },
        built: "Public hall built line allowed in shared God.",
      }
      const tHall: Task = {
        id: "t-hall-1",
        quest: qHall.id,
        n: 1,
        title: "Hall header task",
        brief: "Wire the shared hall banner cleanly.",
        after: [],
        state: "waiting",
        tries: 0,
      }
      const ichor = await startIchor({
        docs: [
          ...baseDocs(),
          { kind: "project", doc: { ...sampleProject, id: "hall", name: "Design Hall", url: "https://example.invalid/hall.git", archived: undefined, members: ["guest-1"] } },
          { kind: "quest", doc: qA },
          { kind: "quest", doc: qB },
          { kind: "quest", doc: qHall },
          { kind: "task", doc: tHall },
          { kind: "message", doc: { id: "m-hall-1", project: "hall", from: "god", text: "Hall God ready.", at: ago(15) } },
        ],
        sessions: [{ token: GUEST_TOKEN, user: "guest-1", email: "maya@example.com" }],
      })
      const [ownerPage, guestPage] = await Promise.all([
        browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true }),
        browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true }),
      ])
      try {
        await Promise.all([
          openOwner(ownerPage, ichor.url, ichor.key, "#w/lantern/quest/q-two-a", `document.querySelector('[data-quest="q-two-a"]')`, "s4 qA"),
          (async () => {
            await installErrorGuard(guestPage)
            await guestPage.setCookie({ name: "ichor", value: GUEST_TOKEN, url: ichor.url })
            await guestPage.goto(`${ichor.url}/#w/hall/quest/q-hall-1`)
            await guestPage.waitFor(`document.querySelector('[data-quest="q-hall-1"]')`, "s4 member hall quest ready", 25_000)
          })(),
        ])

        // 4a. Cite from Quest A, navigate to Quest B, cite from Quest B -> ONE message with both!
        await selectSubstring(ownerPage, '[data-target="asked"] .gq-goal', "alpha-page-801")
        await ownerPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s4 float on qA")
        await ownerPage.key("q")
        await ownerPage.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "1"`, "s4 count 1 on qA")
        await ownerPage.type("From page A.")
        await ownerPage.key("Enter")

        await ownerPage.eval(`location.hash = "#w/lantern/quest/q-two-b"`)
        await ownerPage.waitFor(`document.querySelector('[data-quest="q-two-b"]')`, "s4 navigated to qB")
        await selectSubstring(ownerPage, '.gq-gets, [data-target="plan"]', "beta-page-802")
        await ownerPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s4 float on qB")
        await ownerPage.key("q")
        await ownerPage.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "2"`, "s4 count 2 across two pages")
        await ownerPage.type("From page B.")
        await ownerPage.key("Enter")

        await clickVisible(ownerPage, ".cite-away-go", "s4 Write to the God")
        await ownerPage.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".cite-chip").length === 2`, "s4 both cross-page chips in chat")
        await ownerPage.type("Combine both quest pages.")
        await ownerPage.key("Enter")
        await ownerPage.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Combine both quest pages."))`, "s4 cross-page message sent")
        const crossId = await ownerPage.eval<string>(`(() => {
          const item = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Combine both quest pages."));
          return item?.getAttribute("data-msg") || "";
        })()`)
        const crossMsg = await fetchStoredMessage(ichor.url, ichor.key, crossId)
        eq(crossMsg.cites?.length, 2, "s4 stored 2 cross-page cites")
        eq(crossMsg.cites![0]!.quest, "q-two-a", "s4 cite 1 quest A")
        eq(crossMsg.cites![0]!.note, "From page A.", "s4 cite 1 comment")
        eq(crossMsg.cites![1]!.quest, "q-two-b", "s4 cite 2 quest B")
        eq(crossMsg.cites![1]!.note, "From page B.", "s4 cite 2 comment")

        const godBlock = formatCites(crossMsg.cites!)
        need(godBlock.includes("alpha-page-801") && godBlock.includes("beta-page-802") && godBlock.includes("From page A.") && godBlock.includes("From page B."),
          `God block missing cross-page details:\n${godBlock}`)

        // 4b. Member cites from shared-God quest page (#w/hall/quest/q-hall-1) -> lands in #w/hall/chat and Owner sees it live!
        await ownerPage.eval(`location.hash = "#w/hall/chat"`)
        await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-hall-1"]')`, "s4 owner opened hall chat")

        eq(await guestPage.eval<boolean>(`document.body.innerText.includes("alpha-page-801")`), false, "s4 member must never see Lantern quest text")

        await selectSubstring(guestPage, ".gq-title", "Shared hall banner title")
        await guestPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s4 float on hall quest title")
        await guestPage.key("q")
        await guestPage.waitFor(`document.querySelector(".cite-away-go")?.textContent?.includes("Write to the God") && document.querySelector(".cite-away-count")?.textContent?.trim() === "1"`, "s4 hall away bar says Write to the God + 1")

        await selectSubstring(guestPage, '[data-target="plan"] .gq-plan-summary', "Public hall plan summary allowed in shared God.")
        await guestPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s4 float on hall plan summary")
        await guestPage.key("q")
        await guestPage.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "2"`, "s4 hall away bar count 2")

        await clickVisible(guestPage, '.gq-node[data-task-id="t-hall-1"]', "open hall task detail")
        await guestPage.waitFor(`Boolean(document.querySelector('[data-task-detail="t-hall-1"]'))`, "s4 hall task detail open")
        await selectSubstring(guestPage, '[data-task-detail="t-hall-1"]', "Wire the shared hall banner cleanly.")
        await guestPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s4 float on hall task brief")
        await guestPage.key("q")
        await guestPage.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "3"`, "s4 hall away bar count 3")

        await clickVisible(guestPage, ".cite-away-go", "s4 Write to the God")
        await guestPage.waitFor(`location.pathname === "/design-hall/chat" && document.querySelectorAll(".cite-chip").length === 3 && document.activeElement === document.querySelector(".say textarea")`, "s4 Write to the God reached hall chat with focus")
        await guestPage.type("Sharing hall quest cites.")
        await guestPage.key("Enter")
        await ownerPage.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Sharing hall quest cites.") && m.querySelectorAll(".cite-card").length === 3)`, "s4 owner saw member hall quest cites live")

        await assertNoPageErrors(ownerPage, "scene 4 owner")
        await assertNoPageErrors(guestPage, "scene 4 guest")
        proofSummaryLines.push("scene 4 (two pages in one message + shared-God quest page cites): PASS")
      } finally {
        await Promise.all([ownerPage.close(), guestPage.close(), ichor.close()])
      }
    },

    // =========================================================================
    // SCENE 5: AGENT'S WORK (incl. long multi-part jump-back) & GOD'S TURN
    // =========================================================================
    async () => {
      const godTurnAt = ago(25)
      const qAg: Quest = {
        id: "q-ag-1",
        n: 31,
        project: "lantern",
        title: "Metrics badge builder",
        goal: "Render live metrics badge.",
        state: "working",
        round: 1,
        at: ago(30),
        agents: [
          {
            thread: "thr-ag-1",
            role: "builder",
            n: 1,
            server: "local",
            model: "claude/opus",
            started: ago(28),
            ended: ago(26),
            state: "done",
            transcript: "tr-ag-1",
            size: 20_000,
          },
        ],
      }
      const tAg: Task = {
        id: "t-ag-1",
        quest: qAg.id,
        n: 1,
        title: "Build metrics badge",
        brief: "Add the metrics badge component.",
        after: [],
        state: "done",
        tries: 1,
      }
      const docs = baseDocs().map(d =>
        d.kind === "project" && d.doc.id === "lantern"
          ? {
              kind: "project",
              doc: {
                ...d.doc,
                godTurns: [
                  {
                    started: godTurnAt,
                    ended: godTurnAt + 8_000,
                    thread: "thr-god-turn-1",
                    server: "local",
                    model: "claude/opus",
                    state: "done",
                    transcript: "tr-god-1",
                    size: 400,
                  },
                ],
              },
            }
          : d,
      )
      const ichor = await startIchor({
        docs: [
          ...docs,
          { kind: "quest", doc: qAg },
          { kind: "task", doc: tAg },
        ],
      })
      mkdirSync(join(ichor.homeDir, "transcripts"), { recursive: true })
      const longPartBody = `${"Checking narrow layout line.\n".repeat(720)}\nTAIL_PART_MARKER_912_IN_PART_TWO verified cleanly.\n`
      const agTranscript: StoredTranscript = {
        v: 1,
        messages: [
          { turn: 1, who: "told", text: "Implement the metrics badge cleanly." },
          { turn: 1, who: "agent", text: longPartBody },
          {
            turn: 2,
            who: "agent",
            text: "Verified badge alignment AGENT_SAID_901 across viewports.",
            result: { done: true, result: "AGENT_RESULT_902 ready for check." },
          },
        ],
        size: longPartBody.length + 300,
      }
      const godTranscript: StoredTranscript = {
        v: 1,
        messages: [
          { turn: 1, who: "told", text: "Owner asked for a metrics badge." },
          {
            turn: 1,
            who: "agent",
            text: "Reviewed workspace notes GOD_TURN_903 before posting.",
            result: { reply: "GOD_REPLY_904 posted quest 31." },
          },
        ],
        size: 320,
      }
      writeFileSync(join(ichor.homeDir, "transcripts", "tr-ag-1"), Bun.gzipSync(Buffer.from(JSON.stringify(agTranscript), "utf8")))
      writeFileSync(join(ichor.homeDir, "transcripts", "tr-god-1"), Bun.gzipSync(Buffer.from(JSON.stringify(godTranscript), "utf8")))

      const page = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })
      try {
        // 5a. Agent page: mouse drag on message + keyboard Q on AgentResult + load part 2 & cite long tail
        await openOwner(page, ichor.url, ichor.key, "#w/lantern/quest/q-ag-1/agent/thr-ag-1", `document.querySelector(".ag-said")`, "s5 agent page")
        await assertNoOverflow(page, "s5 agent desktop 1440px")

        await mouseDragSubstring(page, ".ag-said", "AGENT_SAID_901")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s5 mouse float on agent message")
        const draggedAgent = await page.eval<string>(`window.getSelection().toString().trim()`)
        need(draggedAgent.includes("SAID_901"), `s5 dragged agent text unexpected: ${JSON.stringify(draggedAgent)}`)
        await clickVisible(page, ".cite-float", "s5 click Cite on agent message")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "1"`, "s5 away bar count 1")
        await page.type("Double check mobile alignment.")
        await page.key("Enter")

        await selectSubstring(page, ".ag-result", "AGENT_RESULT_902")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s5 keyboard float on agent result")
        await page.key("q")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "2"`, "s5 away bar count 2")
        await page.type("Good summary.")
        await page.key("Enter")

        // Load part 2 of message 1 and cite TAIL_PART_MARKER_912_IN_PART_TWO
        await clickVisible(page, ".ag-more-part", "s5 load part 2")
        await page.waitFor(`document.body.innerText.includes("TAIL_PART_MARKER_912_IN_PART_TWO")`, "s5 part 2 loaded")
        await selectSubstring(page, '[data-msg="1"] .ag-said', "TAIL_PART_MARKER_912_IN_PART_TWO")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s5 float on part 2 text")
        await page.key("q")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "3"`, "s5 away bar count 3")

        // 5b. God's turn page: mouse + keyboard
        await page.eval(`location.hash = ${JSON.stringify(`#w/lantern/god/${godTurnAt}`)}`)
        await page.waitFor(`document.body.innerText.includes("GOD_TURN_903")`, "s5 god turn loaded")
        await assertNoOverflow(page, "s5 god turn desktop 1440px")
        await mouseDragSubstring(page, ".ag-said", "GOD_TURN_903")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s5 mouse float on god turn")
        const draggedGod = await page.eval<string>(`window.getSelection().toString().trim()`)
        need(draggedGod.includes("TURN_903"), `s5 dragged god turn text unexpected: ${JSON.stringify(draggedGod)}`)
        await clickVisible(page, ".cite-float", "s5 click Cite on god turn")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "4"`, "s5 away bar count 4")
        await page.type("Why did you pick quest 31?")
        await page.key("Enter")

        // Send all 4 cites to the God
        await clickVisible(page, ".cite-away-go", "s5 Write to the God")
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".cite-chip").length === 4`, "s5 4 chips in chat")
        await page.type("Review these agent and God turn passages.")
        await page.key("Enter")
        await page.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Review these agent and God turn passages."))`, "s5 sent message")

        const msgId = await page.eval<string>(`(() => {
          const item = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Review these agent and God turn passages."));
          return item?.getAttribute("data-msg") || "";
        })()`)
        const stored = await fetchStoredMessage(ichor.url, ichor.key, msgId)
        eq(stored.cites?.length, 4, "s5 stored 4 cites")
        eq(stored.cites![0]!.agent, "thr-ag-1", "s5 cite 0 agent thread")
        eq(stored.cites![0]!.text, draggedAgent, "s5 cite 0 exact dragged text")
        eq(stored.cites![0]!.note, "Double check mobile alignment.", "s5 cite 0 note")
        eq(stored.cites![1]!.agent, "thr-ag-1", "s5 cite 1 agent result thread")
        eq(stored.cites![1]!.text, "AGENT_RESULT_902", "s5 cite 1 text")
        eq(stored.cites![2]!.text, "TAIL_PART_MARKER_912_IN_PART_TWO", "s5 cite 2 part 2 marker")
        eq(stored.cites![3]!.turn, godTurnAt, "s5 cite 3 god turn timestamp")
        eq(stored.cites![3]!.text, draggedGod, "s5 cite 3 exact dragged text")
        eq(stored.cites![3]!.note, "Why did you pick quest 31?", "s5 cite 3 note")

        // 5c. Way back to long multi-part agent message: auto-loads part 2 and lights it up!
        await page.eval(`(() => {
          const item = document.querySelector('.gchat-item-msg[data-msg=${JSON.stringify(msgId)}]');
          item.querySelectorAll(".cite-card-main")[2].click();
        })()`)
        await page.waitFor(`location.pathname.startsWith("/lantern/31-") && location.pathname.endsWith("/agent/thr-ag-1")`, "s5 jumped to agent page")
        await page.waitFor(`document.body.innerText.includes("TAIL_PART_MARKER_912_IN_PART_TWO") && (Boolean(document.querySelector('[data-cite-lit], [data-flash]')) || Boolean(window.CSS?.highlights?.get("ichor-cite")?.size))`, "s5 auto-loaded part 2 and lit passage", 10_000)

        // 5d. Way back to God's turn: lights up passage
        await page.eval(`location.hash = "#w/lantern/chat"`)
        await page.waitFor(`document.querySelector('.gchat-item-msg[data-msg=${JSON.stringify(msgId)}]')`, "s5 back in chat")
        await page.eval(`(() => {
          const item = document.querySelector('.gchat-item-msg[data-msg=${JSON.stringify(msgId)}]');
          item.querySelectorAll(".cite-card-main")[3].click();
        })()`)
        await page.waitFor(`location.pathname === ${JSON.stringify(`/lantern/god/${godTurnAt}`)}`, "s5 jumped to god turn")
        await page.waitFor(`Boolean(document.querySelector('[data-cite-lit], [data-flash]')) || Boolean(window.CSS?.highlights?.get("ichor-cite")?.size)`, "s5 god turn passage lit")

        // 5e. Phone (390px touch) on agent page & God's turn
        await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        await page.eval(`location.hash = "#w/lantern/quest/q-ag-1/agent/thr-ag-1"`)
        await page.waitFor(`document.querySelector('[data-msg="2"] .ag-said')`, "s5 phone agent loaded")
        const tp = await page.eval<{ x: number; y: number }>(`(() => {
          const el = document.querySelector('[data-msg="2"] .ag-said');
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left + 20), y: Math.round(r.top + 12) };
        })()`)
        await page.touchStart(tp.x, tp.y)
        await selectSubstring(page, '[data-msg="2"] .ag-said', "AGENT_SAID_901")
        await page.touchEnd()
        await page.waitFor(`Boolean(document.querySelector(".cite-touch-bar .cite-touch-btn"))`, "s5 phone touch bar on agent")
        await clickVisible(page, ".cite-touch-bar .cite-touch-btn", "s5 phone tap Cite on agent")
        await page.waitFor(`Boolean(document.querySelector(".cite-away-bar"))`, "s5 phone away bar on agent")
        await checkAwayBarPhoneGeometry(page, "s5 phone agent bar")

        // 5f. Gone agent (no kept transcript / deleted quest) still shows kept passage with gone line
        await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
        rmSync(join(ichor.homeDir, "transcripts", "tr-ag-1"), { force: true })
        rmSync(join(ichor.homeDir, "transcripts", "tr-god-1"), { force: true })
        deleteSeedDoc(ichor.homeDir, "quest", qAg.id)
        await ichor.restart()
        await openOwner(page, ichor.url, ichor.key, "#w/lantern/chat", `document.querySelector('.gchat-item-msg[data-msg=${JSON.stringify(msgId)}]')`, "s5 chat after delete")
        await page.eval(`(() => {
          const item = document.querySelector('.gchat-item-msg[data-msg=${JSON.stringify(msgId)}]');
          item.querySelectorAll(".cite-card-main")[0].click();
        })()`)
        await page.waitFor(`Boolean(document.querySelector(".cite-gone-banner"))`, "s5 gone agent banner")
        const agGoneText = await page.eval<string>(`document.querySelector(".cite-gone-banner")?.textContent || ""`)
        need(agGoneText.includes(GONE_OR_CHANGED_LINE) && agGoneText.includes(draggedAgent), `s5 gone agent banner missing passage: ${agGoneText}`)

        await assertNoPageErrors(page, "scene 5 agent & god turn")
        proofSummaryLines.push("scene 5 (agent page + long part auto-load + God's turn + mouse/keyboard/touch + gone): PASS")
      } finally {
        await Promise.all([page.close(), ichor.close()])
      }
    },

    // =========================================================================
    // SCENE 6: LINES OF A CHANGE (local bare Git repo, shadow-root selection,
    //          single/multi-line, split starting side, line-number mouse/kbd/touch,
    //          way back lit lines, changed/gone line banner, shots)
    // =========================================================================
    async () => {
      const tmpGit = mkdtempSync(join(tmpdir(), "ichor-cite-changes-"))
      const gitSh = (cwd: string, args: string[]) => {
        const r = Bun.spawnSync(["git", ...args], {
          cwd,
          env: {
            PATH: process.env.PATH!,
            HOME: tmpGit,
            GIT_AUTHOR_NAME: "Builder",
            GIT_AUTHOR_EMAIL: "builder@example.test",
            GIT_COMMITTER_NAME: "Builder",
            GIT_COMMITTER_EMAIL: "builder@example.test",
          },
          stdout: "pipe",
          stderr: "pipe",
        })
        if (r.exitCode !== 0) {
          throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString() || r.stdout.toString()}`)
        }
        return r.stdout.toString().trim()
      }

      const bare = join(tmpGit, "bare.git")
      const work = join(tmpGit, "work")
      mkdirSync(bare, { recursive: true })
      mkdirSync(join(work, "src"), { recursive: true })
      gitSh(bare, ["init", "--bare", "-b", "main"])
      gitSh(work, ["init", "-b", "main"])
      gitSh(work, ["remote", "add", "origin", bare])

      const baseCalc = [
        "export const header = 'calc'",
        "export const version = 1",
        "export const enabled = true",
        "export const rate = 10 // ALPHA_OLD_4",
        "export const unit = 'ms' // ALPHA_OLD_5",
        "export const cap = 50 // ALPHA_OLD_6",
        "export const footer = 'end'",
      ].join("\n") + "\n"
      writeFileSync(join(work, "src/calc.ts"), baseCalc)
      gitSh(work, ["add", "."])
      gitSh(work, ["commit", "-m", "Base main commit"])
      const M0 = gitSh(work, ["rev-parse", "HEAD"])
      gitSh(work, ["push", "-u", "origin", "main"])

      gitSh(work, ["checkout", "-b", "ichor/q15"])
      const nextCalc = [
        "export const header = 'calc'",
        "export const version = 1",
        "export const enabled = true",
        "export const rate = 24 // BETA_NEW_4",
        "export const unit = 'px' // GAMMA_NEW_5",
        "export const cap = 96 // DELTA_NEW_6",
        "export const footer = 'end'",
      ].join("\n") + "\n"
      writeFileSync(join(work, "src/calc.ts"), nextCalc)
      writeFileSync(join(work, ".env"), "SECRET_KEY=never_show_123456\n")
      gitSh(work, ["add", "."])
      gitSh(work, ["commit", "-m", "Update calc constants"])
      const Q1 = gitSh(work, ["rev-parse", "HEAD"])
      gitSh(work, ["push", "-u", "origin", "ichor/q15"])

      const qChg: Quest = {
        id: "q-chg-1",
        n: 37,
        project: "lantern",
        title: "Adjust calc constants",
        goal: "Update rate, unit, and cap in src/calc.ts.",
        state: "working",
        round: 1,
        at: ago(20),
        base: M0,
        tip: Q1,
        commit: Q1,
      }
      const docs = baseDocs().map(d =>
        d.kind === "project" && d.doc.id === "lantern"
          ? { kind: "project", doc: { ...d.doc, url: bare } }
          : d,
      )
      const ichor = await startIchor({
        docs: [...docs, { kind: "quest", doc: qChg }],
      })
      const page = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })

      const waitShadowLines = () => page.waitFor(`(() => {
        const part = document.querySelector('[data-file-card="src/calc.ts"] .chg-part[data-cite-diff]');
        const sr = part?.querySelector("diffs-container")?.shadowRoot;
        return Boolean(sr && sr.querySelectorAll("[data-line]").length >= 4);
      })()`, "s6 diff shadow lines rendered", 25_000)

      const dragInShadow = async (startSub: string, endSub: string, startCol?: string, endCol?: string) => {
        const measure = () => page.eval<{ sx: number; sy: number; ex: number; ey: number } | null>(`(() => {
          const part = document.querySelector('[data-file-card="src/calc.ts"] .chg-part[data-cite-diff]');
          const sr = part?.querySelector("diffs-container")?.shadowRoot;
          if (!sr) return null;
          const findBox = (sub, colSel, doScroll) => {
            const root = colSel ? sr.querySelector(colSel) : sr;
            if (!root) return null;
            const rows = [...root.querySelectorAll("[data-line]")];
            for (const row of rows) {
              const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
              let text = "";
              const nodes = [];
              let n;
              while ((n = walker.nextNode())) {
                nodes.push([n, text.length, text.length + n.data.length]);
                text += n.data;
              }
              const idx = text.indexOf(sub);
              if (idx < 0) continue;
              const end = idx + sub.length;
              const a = nodes.find(([, s, e]) => idx >= s && idx < e);
              const b = nodes.find(([, s, e]) => end > s && end <= e);
              if (!a || !b) continue;
              if (doScroll) row.scrollIntoView({ block: "center" });
              const r = document.createRange();
              r.setStart(a[0], idx - a[1]);
              r.setEnd(b[0], end - b[1]);
              const rect = r.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) return rect;
            }
            return null;
          };
          const a = findBox(${JSON.stringify(startSub)}, ${JSON.stringify(startCol ?? null)}, true);
          const b = findBox(${JSON.stringify(endSub)}, ${JSON.stringify(endCol ?? null)}, false);
          if (!a || !b) return null;
          return {
            sx: Math.round(a.left + 2),
            sy: Math.round(a.top + a.height / 2),
            ex: Math.round(b.right - 1),
            ey: Math.round(b.top + b.height / 2),
          };
        })()`)
        const pts = await still(measure)
        need(pts, `Could not locate shadow text "${startSub}".."${endSub}"`)
        await Bun.sleep(40)
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pts.sx, y: pts.sy })
        await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: pts.sx, y: pts.sy, button: "left", buttons: 1, clickCount: 1 })
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round((pts.sx + pts.ex) / 2), y: Math.round((pts.sy + pts.ey) / 2), button: "left", buttons: 1 })
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pts.ex, y: pts.ey, button: "left", buttons: 1 })
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: pts.ex, y: pts.ey, button: "left", buttons: 0, clickCount: 1 })
      }

      try {
        await openOwner(page, ichor.url, ichor.key, "#w/lantern/quest/q-chg-1/changes/quest", `document.querySelector('[data-file-card="src/calc.ts"]')`, "s6 changes view")
        await waitShadowLines()
        await assertNoOverflow(page, "s6 changes desktop 1440px")

        // 6a. Single-line mouse selection inside shadow root (split mode additions column)
        await dragInShadow("BETA_NEW_4", "BETA_NEW_4", "[data-additions]", "[data-additions]")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s6 float on single shadow line")
        const draggedShadow0 = await seen(page, `(() => {
          const part = document.querySelector('[data-file-card="src/calc.ts"] .chg-part[data-cite-diff]');
          const sr = part?.querySelector("diffs-container")?.shadowRoot;
          if (!sr) return "";
          const sel = window.getSelection();
          if (sel && typeof sel.getComposedRanges === "function") {
            const r = sel.getComposedRanges({ shadowRoots: [sr] })[0];
            if (r && !r.collapsed) {
              const live = document.createRange();
              live.setStart(r.startContainer, r.startOffset);
              live.setEnd(r.endContainer, r.endOffset);
              return live.toString().trim();
            }
          }
          return sr.getSelection?.()?.toString().trim() || "";
        })()`, "s6 words of the drag")
        need(draggedShadow0.includes("NEW_4") && !draggedShadow0.includes("\n"), `s6 dragged shadow single-line text unexpected: ${JSON.stringify(draggedShadow0)}`)
        await clickVisible(page, ".cite-float", "s6 cite single shadow line")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "1"`, "s6 away bar count 1")
        await page.type("Check rate value.")
        await page.key("Enter")

        // 6b. Split view starting-side rule: start in [data-deletions] (ALPHA_OLD_4), drag across into [data-additions] -> ONLY old side counts!
        await dragInShadow("ALPHA_OLD_4", "BETA_NEW_4", "[data-deletions]", "[data-additions]")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s6 float on split deletions drag")
        await page.key("q")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "2"`, "s6 away bar count 2")

        // 6c. Switch to Unified and select multiple lines (lines 4..6) -> gives whole patch lines with + and without line numbers!
        await page.eval(`(() => {
          const btn = [...document.querySelectorAll('.chg-seg button')].find(b => b.textContent.trim() === "Unified");
          btn?.click();
        })()`)
        await waitShadowLines()
        await dragInShadow("BETA_NEW_4", "DELTA_NEW_6")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s6 float on multi-line shadow selection")
        await page.key("q")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "3"`, "s6 away bar count 3")
        await page.type("Keep all three constants grouped.")
        await page.key("Enter")

        // 6d. Keyboard line-number selection: wait for roving tabindex, focus line number 4, Enter -> ArrowDown -> Enter -> Q
        await page.waitFor(`(() => {
          const sr = document.querySelector('[data-file-card="src/calc.ts"] .chg-part diffs-container')?.shadowRoot;
          return Boolean(sr?.querySelector('[data-column-number="4"][tabindex]'));
        })()`, "s6 kbd line numbers focusable")
        await page.eval(`(() => {
          const sr = document.querySelector('[data-file-card="src/calc.ts"] .chg-part diffs-container').shadowRoot;
          const num = sr.querySelector('[data-column-number="4"][data-line-type="change-addition"]') || sr.querySelector('[data-column-number="4"]');
          num.focus();
        })()`)
        await page.key("Enter")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s6 kbd line 4 float")
        await page.key("ArrowDown")
        await page.key("Enter")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s6 kbd line 4..5 range float")
        await page.key("q")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "4"`, "s6 away bar count 4 from kbd line range")

        // 6e. Phone (390px touch): tap line number 5, tap line number 6 -> range in touch bar -> Cite -> away bar!
        await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        await waitShadowLines()
        const tapLineNumber = async (n: number) => {
          const pt = await page.eval<{ x: number; y: number } | null>(`(() => {
            const sr = document.querySelector('[data-file-card="src/calc.ts"] .chg-part diffs-container').shadowRoot;
            const el = sr.querySelector('[data-column-number="${n}"][data-line-type="change-addition"]') || sr.querySelector('[data-column-number="${n}"]');
            if (!el) return null;
            el.scrollIntoView({ block: "center" });
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`)
          need(pt, `Could not find line number ${n} on phone`)
          await page.touchTap(pt.x, pt.y)
        }
        await tapLineNumber(5)
        await page.waitFor(`Boolean(document.querySelector(".cite-touch-bar .cite-touch-btn"))`, "s6 phone touch bar on line 5")
        await tapLineNumber(6)
        await page.waitFor(`document.querySelector(".cite-touch-head")?.textContent?.includes("lines 5 to 6")`, "s6 phone touch bar extended to lines 5 to 6")
        await clickVisible(page, ".cite-touch-bar .cite-touch-btn", "s6 phone tap Cite on lines 5 to 6")
        await page.waitFor(`Boolean(document.querySelector(".cite-away-bar")) && document.querySelector(".cite-away-count")?.textContent?.trim() === "5"`, "s6 phone away bar after line range count 5")
        await checkAwayBarPhoneGeometry(page, "s6 phone diff away bar")
        if (shotsDir) {
          await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
          await page.screenshot(join(shotsDir, "cite-places-diff-bar-phone-dark.png"))
          await page.setViewport({ width: 390, height: 844, mobile: true, theme: "light" })
          await page.screenshot(join(shotsDir, "cite-places-diff-bar-phone-light.png"))
        }

        // Go to chat and send all cited diff passages
        await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
        await clickVisible(page, ".cite-away-go", "s6 Write to the God")
        await page.waitFor(`location.pathname === "/lantern/chat" && document.querySelectorAll(".cite-chip").length === 5`, "s6 5 diff chips in chat")
        await page.type("Review these changed lines.")
        await page.key("Enter")
        await page.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Review these changed lines."))`, "s6 diff message sent")

        const diffMsgId = await page.eval<string>(`(() => {
          const item = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Review these changed lines."));
          return item?.getAttribute("data-msg") || "";
        })()`)
        const diffStored = await fetchStoredMessage(ichor.url, ichor.key, diffMsgId)
        eq(diffStored.cites?.length, 5, "s6 stored 5 diff cites")

        // Verify single-line cite
        eq(diffStored.cites![0]!.text, draggedShadow0, "s6 cite 0 exact dragged single-line words")
        eq(diffStored.cites![0]!.change?.path, "src/calc.ts", "s6 cite 0 path")
        eq(diffStored.cites![0]!.change?.view, "quest", "s6 cite 0 view")
        eq(diffStored.cites![0]!.change?.line, 4, "s6 cite 0 line")
        eq(diffStored.cites![0]!.change?.side, "new", "s6 cite 0 side")
        eq(diffStored.cites![0]!.change?.commit, Q1, "s6 cite 0 server commit")
        eq(diffStored.cites![0]!.note, "Check rate value.", "s6 cite 0 comment")

        // Verify split starting-side cite (only old side!)
        eq(diffStored.cites![1]!.change?.side, "old", "s6 cite 1 split old side")
        need(diffStored.cites![1]!.text.includes("OLD_4") && !diffStored.cites![1]!.text.includes("NEW_4"),
          `s6 split cite leaked other side: ${diffStored.cites![1]!.text}`)

        // Verify multi-line cite has + prefixes and no line numbers
        eq(diffStored.cites![2]!.change?.line, 4, "s6 cite 2 multi-line start")
        eq(diffStored.cites![2]!.change?.to, 6, "s6 cite 2 multi-line end")
        need(diffStored.cites![2]!.text.includes("+export const rate = 24 // BETA_NEW_4") && diffStored.cites![2]!.text.includes("+export const cap = 96 // DELTA_NEW_6"),
          `s6 multi-line patch text wrong:\n${diffStored.cites![2]!.text}`)
        need(!/^\d+\s/m.test(diffStored.cites![2]!.text), `s6 multi-line text included line numbers:\n${diffStored.cites![2]!.text}`)

        // Verify keyboard line-number range (lines 4..5) and phone touch line-number range (lines 5..6)
        eq(diffStored.cites![3]!.change?.line, 4, "s6 cite 3 kbd line start")
        eq(diffStored.cites![3]!.change?.to, 5, "s6 cite 3 kbd line end")
        eq(diffStored.cites![4]!.change?.line, 5, "s6 cite 4 touch line start")
        eq(diffStored.cites![4]!.change?.to, 6, "s6 cite 4 touch line end")
        eq(diffStored.cites![4]!.change?.commit, Q1, "s6 cite 4 touch commit")

        // Verify what the God really gets for file + line + commit
        const diffGodText = formatCites(diffStored.cites!)
        need(diffGodText.includes(`src/calc.ts, lines 4 to 6, changes of quest 37 (commit ${Q1}):`) && diffGodText.includes("Person's comment: Keep all three constants grouped."),
          `s6 God formatted text missing file/line/commit:\n${diffGodText}`)

        // 6f. Way back lights up the marked lines in the diff!
        await page.eval(`(() => {
          const item = document.querySelector('.gchat-item-msg[data-msg=${JSON.stringify(diffMsgId)}]');
          item.querySelectorAll(".cite-card-main")[2].click();
        })()`)
        await page.waitFor(`location.pathname.startsWith("/lantern/37-") && location.pathname.includes("/changes/quest/src/calc.ts")`, "s6 jumped to changes file")
        await page.waitFor(`(() => {
          const litPart = document.querySelector('[data-file-card="src/calc.ts"] .chg-part[data-cite-lit="true"]');
          const sr = litPart?.querySelector("diffs-container")?.shadowRoot;
          return Boolean(litPart && sr && sr.querySelectorAll("[data-selected-line]").length > 0);
        })()`, "s6 diff lines marked and lit", 12_000)
        if (shotsDir) {
          await page.screenshot(join(shotsDir, "cite-places-diff-lit-desktop-dark.png"))
        }

        // 6g. Changed line -> jump back shows kept passage with plain gone/changed line!
        const rewrittenCalc = nextCalc.replace("export const rate = 24 // BETA_NEW_4", "export const rate = 999 // COMPLETELY_REWRITTEN_4")
        writeFileSync(join(work, "src/calc.ts"), rewrittenCalc)
        gitSh(work, ["add", "src/calc.ts"])
        gitSh(work, ["commit", "-m", "Rewrite rate line"])
        const Q2 = gitSh(work, ["rev-parse", "HEAD"])
        gitSh(work, ["push", "-u", "origin", "ichor/q15"])
        replaceSeedDoc(ichor.homeDir, "quest", { ...qChg, tip: Q2, commit: Q2 })
        await ichor.restart()

        await openOwner(page, ichor.url, ichor.key, "#w/lantern/chat", `document.querySelector('.gchat-item-msg[data-msg=${JSON.stringify(diffMsgId)}]')`, "s6 chat after line rewrite")
        await page.eval(`(() => {
          const item = document.querySelector('.gchat-item-msg[data-msg=${JSON.stringify(diffMsgId)}]');
          item.querySelectorAll(".cite-card-main")[0].click();
        })()`)
        await page.waitFor(`Boolean(document.querySelector(".cite-gone-banner"))`, "s6 changed line gone banner", 12_000)
        const chgGoneText = await page.eval<string>(`document.querySelector(".cite-gone-banner")?.textContent || ""`)
        need(chgGoneText.includes(GONE_OR_CHANGED_LINE) && chgGoneText.includes(draggedShadow0), `s6 changed line banner missing passage: ${chgGoneText}`)

        await assertNoPageErrors(page, "scene 6 changed lines")
        proofSummaryLines.push(`scene 6 (changed lines shadow root + split side + kbd/touch line range + lit back + gone):\n${diffGodText}`)
      } finally {
        await Promise.all([page.close(), ichor.close()])
        rmSync(tmpGit, { recursive: true, force: true })
      }
    },
  ], 3)

  const sec = ((Date.now() - started) / 1000).toFixed(1)
  console.log(`All cite-places checks passed in ${sec}s.\n${proofSummaryLines.join("\n")}${shotsDir ? `\nShots written to ${shotsDir}.` : ""}`)
} finally {
  await browser.close()
}
