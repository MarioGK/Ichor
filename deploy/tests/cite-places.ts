/**
 * Browser & SSR tests for citing passages from Quest Pages, Angel Findings, Proofs, Tasks,
 * multi-page drafts, and Room Quest Pages (Quest 37 Task 3).
 *
 * Note: Quest 15 (`src/web/places.ts`, `agent.tsx`, `changes.tsx`, `diff.tsx`, `src/changes.ts`)
 * is not in this checkout, so agent pages, God turns, and changed lines are left out.
 *
 * Runs independent places side by side, each with its own browser page and throwaway Ichor server.
 * Pass `--shots DIR` to write desktop & phone (dark & light OS preference) screenshots of the bar,
 * composer chips, and lit target places.
 */
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { formatCites } from "../../src/cite.ts"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { Message, Quest, Room, Task } from "../../src/types.ts"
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
  selectSubstring,
} from "../cite-helpers.ts"
import { leaders, NOW, project as sampleProject } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage, type SeedDoc } from "../page.ts"

const REPO = resolve(import.meta.dir, "..", "..")
const shotsDir = parseShotsDir()

const q15Present =
  existsSync(join(REPO, "src/web/places.ts")) ||
  existsSync(join(REPO, "src/web/agent.tsx")) ||
  existsSync(join(REPO, "src/web/changes.tsx"))
need(!q15Present, "Quest 15 files appeared in this checkout; extend cite-places.ts for agent/turn/change sources.")

// ==========================================================================
// 1. PURE SSR & SOURCE-SCOPE CHECKS (always run, even without Chromium)
// ==========================================================================

{
  const roomObj: Room = {
    id: "room-ssr",
    name: "Design Hall",
    owner: "owner",
    members: ["owner", "guest-1"],
    gods: [sampleProject.id],
    at: NOW - 60_000,
  }
  const ssrQuest: Quest = {
    id: "q-ssr-1",
    n: 42,
    project: sampleProject.id,
    room: roomObj.id,
    title: "SSR Room Quest Title",
    goal: "SECRET_GOAL_TEXT",
    words: ["SECRET_OWNER_WORDS"],
    state: "working",
    round: 2,
    at: NOW - 40_000,
    why: "SECRET_RAW_WHY",
    built: "Built the room quest cleanly.",
    look: "SECRET_LOOK_PATH",
    plan: {
      summary: "Public room plan summary text.",
      assumed: ["SECRET_ASSUMED_ITEM"],
      risks: ["SECRET_RISK_ITEM"],
      tests: ["SECRET_TEST_ITEM"],
    },
    findings: [
      { n: 1, text: "SECRET_FINDING_ONE", weight: "must", rounds: [1], open: true },
      { n: 2, text: "SECRET_LATER_ITEM", weight: "later", rounds: [1], open: true },
    ],
    evidence: ["SECRET_EVIDENCE_ITEM"],
    learned: { memory: ["SECRET_MEMORY"], skills: [{ name: "SkillA", text: "SECRET_SKILL" }] },
    cleanup: { tries: 1, at: NOW - 1000, left: [{ kind: "server", server: "north", why: "SECRET_LEFTOVER" }] },
    events: [
      { at: NOW - 40_000, what: "posted" },
      { at: NOW - 30_000, what: "judge", n: 1, server: "south" },
      { at: NOW - 25_000, what: "back", n: 1, server: "south", why: "SECRET_ROUND_REASON" },
    ],
  }
  const ssrTasks: Task[] = [
    {
      id: "t-ssr-1",
      quest: ssrQuest.id,
      n: 1,
      title: "SECRET_TASK_TITLE",
      brief: "SECRET_TASK_BRIEF",
      done_means: "SECRET_DONE_MEANS",
      result: "SECRET_TASK_RESULT",
      summary: "SECRET_TASK_SUMMARY",
      checked: "SECRET_TASK_CHECKED",
      why: "SECRET_TASK_WHY",
      after: [],
      state: "done",
      tries: 1,
      prove: [{ run: "bun test ssr", why: "SECRET_PROVE_WHY" }],
    },
  ]

  // 1a. Room quest page SSR: ONLY title, plan summary, and built get data-cite!
  const roomHtml = renderToStaticMarkup(createElement(QuestPageView, {
    q: ssrQuest,
    questId: ssrQuest.id,
    tasks: ssrTasks,
    project: sampleProject,
    room: roomObj,
    leaders,
    users: [],
    media: [],
    backTo: `r/${roomObj.id}`,
    backLabel: "Back to room",
    backShort: "Room",
    target: "task/t-ssr-1",
    now: NOW,
    tell: () => true,
  }))
  const roomCites = [...roomHtml.matchAll(/data-cite="([^"]+)"/g)].map(m =>
    JSON.parse(m[1]!.replaceAll("&quot;", '"').replaceAll("&amp;", "&")) as Record<string, unknown>,
  )
  need(roomCites.length > 0, "Room quest page must expose title/plan/built data-cite sources")
  for (const c of roomCites) {
    eq(c.room, roomObj.id, "Room quest page cite must carry room id")
    need(!c.task, `Room quest page must never expose task cite: ${JSON.stringify(c)}`)
    need(c.part === undefined || c.part === "plan" || c.part === "built",
      `Room quest page exposed forbidden part ${JSON.stringify(c.part)}`)
  }

  // 1b. Workspace quest page SSR: goal/words, plan, why, leftover, learned, timeline, findings, proof, and task get data-cite!
  const wsHtml = renderToStaticMarkup(createElement(QuestPageView, {
    q: { ...ssrQuest, room: undefined },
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
  for (const expected of ["asked", "plan", "why", "leftover", "learned", "timeline", "finding-1", "later", "proof"]) {
    need(wsParts.has(expected), `Workspace quest page SSR missing data-cite part="${expected}"; got ${[...wsParts].join(", ")}`)
  }

  // 1c. Legacy reusable TaskList and JudgeRounds also emit data-cite with task and round!
  const taskListHtml = renderToStaticMarkup(createElement(TaskList, { q: { ...ssrQuest, room: undefined }, tasks: ssrTasks, now: NOW }))
  need(taskListHtml.includes("data-cite=") && taskListHtml.includes("t-ssr-1"), "TaskList must emit data-cite with task id")
  const judgeRoundsHtml = renderToStaticMarkup(createElement(JudgeRounds, { q: { ...ssrQuest, room: undefined }, showReasons: true, showEvidence: true, now: NOW }))
  need(judgeRoundsHtml.includes("data-cite=") && judgeRoundsHtml.includes("round-1"), "JudgeRounds must emit data-cite with round")

  // 1d. Room guard in questCiteAttr itself
  eq(Object.keys(questCiteAttr(ssrQuest, { room: roomObj, part: "asked" })).length, 0, "questCiteAttr blocks asked in room")
  need(Boolean(questCiteAttr(ssrQuest, { room: roomObj, part: "plan", roomAllowed: true })["data-cite"]), "questCiteAttr allows plan summary in room")
  eq(Object.keys(questCiteAttr(ssrQuest, { part: "asked", disabled: true })).length, 0, "questCiteAttr blocks disabled/archived quest")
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
    el.click();
    return true;
  })()`)
  need(ok, `Could not click visible ${selector} (${label})`)
}

async function openOwner(page: BrowserPage, url: string, key: string, hash: string, waitSelector: string, label: string) {
  await installErrorGuard(page)
  await page.goto(`${url}/open/${encodeURIComponent(key)}`)
  await page.waitFor(`document.querySelector(".mn-scroll .mn-row")`, `${label}: owner signed in`)
  await page.eval(`location.hash = ${JSON.stringify(hash)}`)
  await page.waitFor(waitSelector, `${label}: target view loaded`)
}

async function fetchStoredMessage(url: string, key: string, msgId: string): Promise<Message> {
  const res = await fetch(`${url}/api/message/${encodeURIComponent(msgId)}`, {
    headers: { authorization: `Bearer ${key}` },
  })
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
  await Promise.all([
    // =========================================================================
    // SCENE 1: QUEST PAGE (Plan risks, long Goal + Show all + cut, Proof output,
    //          Delivered built/look, Details timeline, Mouse + Keyboard + Touch,
    //          Back to place + highlight, Gone/changed words banner)
    // =========================================================================
    (async () => {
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
        proofs: [{
          id: "pf-1",
          what: { run: "bun deploy/tests/cite-places.ts" },
          state: "ok",
          now: { key: "k1", commit: "1234567890ab", tree: "t1", code: 0, ms: 1200, at: ago(4), server: "north", last: "ok", out: "proof-out-1" },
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
        ],
        media: [{ id: "proof-out-1", bytes: new TextEncoder().encode("PASS cite-places-proof-output-7741\nAll assertions ok.\n") }],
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
        await clickVisible(page, '[data-target="proof"] .proof-summary', "open proof row")
        await page.waitFor(`[...document.querySelectorAll('[data-target="proof"] pre.proof-out')].some(e => e.getClientRects().length > 0 && e.textContent.includes("cite-places-proof-output-7741"))`, "s1 proof output loaded")
        await selectSubstring(page, '[data-target="proof"] pre.proof-out', "cite-places-proof-output-7741")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s1 float on proof output")
        await page.key("q")
        await page.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "3"`, "s1 proof output cited with count 3")

        // 1d. Click Write to the God -> goes to chat with focus straight in .say textarea!
        await clickVisible(page, ".cite-away-go", "Write to the God")
        await page.waitFor(`location.hash === "#w/lantern/chat" && document.querySelectorAll(".cite-chip").length === 3 && document.activeElement === document.querySelector(".say textarea")`, "s1 navigated to chat with 3 chips and focus in textarea")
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
        await page.waitFor(`location.hash.startsWith("#w/lantern/quest/q-page-1") && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s1 plan risk jumped and lit up")
        const litPlan = await page.eval<string>(`[...CSS.highlights.get("ichor-cite")].map(r => r.toString()).join(" ")`)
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
        await page.waitFor(`location.hash === "#w/lantern/chat"`, "s1 Back returned to chat")

        // Way back to Proof output -> opens Proof row, loads /media/proof-out-1, lights up exact output!
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Fix these three quest page items."));
          msg.querySelectorAll(".cite-card-main")[2].click();
        })()`)
        await page.waitFor(`location.hash.startsWith("#w/lantern/quest/q-page-1") && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s1 proof output jumped and lit up")
        const litProof = await page.eval<string>(`[...CSS.highlights.get("ichor-cite")].map(r => r.toString()).join(" ")`)
        need(litProof.includes("cite-places-proof-output-7741"), `s1 lit proof mismatch: ${litProof}`)
        await page.eval(`history.back()`)
        await page.waitFor(`location.hash === "#w/lantern/chat"`, "s1 Back returned from proof")

        // Way back to Goal (long, cut, behind Show all) -> expands Show all and lights up!
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Fix these three quest page items."));
          msg.querySelectorAll(".cite-card-main")[1].click();
        })()`)
        await page.waitFor(`location.hash.startsWith("#w/lantern/quest/q-page-1") && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s1 long goal expanded Show all and lit up")
        await page.eval(`history.back()`)
        await page.waitFor(`location.hash === "#w/lantern/chat"`, "s1 Back returned from goal")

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
        await page.waitFor(`location.hash === "#w/lantern/chat" && document.querySelectorAll(".cite-chip").length === 1`, "s1 phone Write to the God reached chat")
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
        await page.waitFor(`location.hash.startsWith("#w/lantern/quest/q-page-done") && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s1 phone lit where to look")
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
    })(),

    // =========================================================================
    // SCENE 2: FINDINGS OF THE ANGEL & EVIDENCE (open round, wounds + healed fold,
    //          evidence fold, small things left; mouse, keyboard, touch 390px; gone)
    // =========================================================================
    (async () => {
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
        await page.waitFor(`location.hash === "#w/lantern/chat" && document.querySelectorAll(".cite-chip").length === 4`, "s2 4 chips in chat")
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
        await page.waitFor(`location.hash.startsWith("#w/lantern/quest/q-fight-1") && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s2 healed finding lit up")
        const litHealed = await page.eval<string>(`[...CSS.highlights.get("ichor-cite")].map(r => r.toString()).join(" ")`)
        need(litHealed.includes("obsidian-healed-101"), `s2 lit healed mismatch: ${litHealed}`)
        await page.eval(`history.back()`)
        await page.waitFor(`location.hash === "#w/lantern/chat"`, "s2 Back from healed finding")

        // Way back: Round 1 opens Round 1 face panel & lights up!
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Review all four Angel findings."));
          msg.querySelectorAll(".cite-card-main")[1].click();
        })()`)
        await page.waitFor(`Boolean(document.querySelector(".jf-round-detail")) && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s2 round 1 opened and lit up")
        await page.eval(`history.back()`)
        await page.waitFor(`location.hash === "#w/lantern/chat"`, "s2 Back from round 1")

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
    })(),

    // =========================================================================
    // SCENE 3: TASKS (PartsMap detail: title, brief, done means, result, summary,
    //          check, reasons; mouse, keyboard, touch 390px; way back; deleted task)
    // =========================================================================
    (async () => {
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
        await page.waitFor(`location.hash === "#w/lantern/chat" && document.querySelectorAll(".cite-chip").length === 3`, "s3 3 task chips in chat")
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
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Check task 3 details."));
          msg.querySelectorAll(".cite-card-main")[0].click();
        })()`)
        await page.waitFor(`Boolean(document.querySelector('[data-task-detail="q-task-3"]')) && Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "s3 task 3 opened and lit up")
        const litTask = await page.eval<string>(`[...CSS.highlights.get("ichor-cite")].map(r => r.toString()).join(" ")`)
        need(litTask.includes("copper-brief-701"), `s3 lit task mismatch: ${litTask}`)
        await page.eval(`history.back()`)
        await page.waitFor(`location.hash === "#w/lantern/chat"`, "s3 Back returned to chat")

        // 3d. Delete task 3 from server -> tapping task cite lands on quest page (nearest surviving place) & shows gone banner!
        await ichor.stop()
        deleteSeedDoc(ichor.homeDir, "task", "q-task-3")
        await ichor.restart()
        await page.reload()
        await page.waitFor(`[...document.querySelectorAll(".gchat-item-msg")].some(el => el.textContent.includes("Check task 3 details."))`, "s3 reloaded after deleting task 3", 20_000)
        await page.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Check task 3 details."));
          msg.querySelectorAll(".cite-card-main")[0].click();
        })()`)
        await page.waitFor(`location.hash.startsWith("#w/lantern/quest/q-tasks-1") && document.querySelector(".cite-gone-banner-line")?.textContent?.trim() === ${JSON.stringify(GONE_OR_CHANGED_LINE)}`, "s3 deleted task showed gone banner on quest page")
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
    })(),

    // =========================================================================
    // SCENE 4: TWO PAGES IN ONE MESSAGE + ROOM QUEST PAGE (#r/ROOM/quest/...)
    // =========================================================================
    (async () => {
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
      const qRoom: Quest = {
        id: "q-room-1",
        n: 25,
        project: "lantern",
        room: "room-hall",
        title: "Shared hall banner title",
        goal: "PRIVATE_ROOM_GOAL_MUST_NOT_CITE",
        words: ["PRIVATE_ROOM_WORDS_MUST_NOT_CITE"],
        state: "asking",
        round: 1,
        at: ago(20),
        why: "PRIVATE_ROOM_WHY_MUST_NOT_CITE",
        plan: {
          summary: "Public hall plan summary allowed in room.",
          assumed: ["PRIVATE_ROOM_ASSUMED_MUST_NOT_CITE"],
          risks: ["PRIVATE_ROOM_RISK_MUST_NOT_CITE"],
          tests: ["PRIVATE_ROOM_TEST_MUST_NOT_CITE"],
        },
        built: "Public hall built line allowed in room.",
        look: "PRIVATE_ROOM_LOOK_MUST_NOT_CITE",
      }
      const tRoom: Task = {
        id: "t-room-1",
        quest: qRoom.id,
        n: 1,
        title: "PRIVATE_ROOM_TASK",
        brief: "PRIVATE_ROOM_TASK_BRIEF",
        after: [],
        state: "waiting",
        tries: 0,
      }
      const ichor = await startIchor({
        docs: [
          ...baseDocs(),
          { kind: "room", doc: { id: "room-hall", name: "Design Hall", owner: "owner", members: ["owner", "guest-1"], gods: ["lantern"], at: ago(100) } },
          { kind: "quest", doc: qA },
          { kind: "quest", doc: qB },
          { kind: "quest", doc: qRoom },
          { kind: "task", doc: tRoom },
          { kind: "message", doc: { id: "m-room-1", project: "lantern", room: "room-hall", from: "god", text: "Hall God ready.", at: ago(15) } },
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
            await guestPage.goto(`${ichor.url}/#r/room-hall`)
            await guestPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-room-1"]')`, "s4 guest room ready")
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
        await ownerPage.waitFor(`location.hash === "#w/lantern/chat" && document.querySelectorAll(".cite-chip").length === 2`, "s4 both cross-page chips in chat")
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

        // 4b. Room quest page (#r/room-hall/quest/q-room-1): ONLY title, plan summary, and built offer Cite!
        await ownerPage.eval(`location.hash = "#r/room-hall/quest/q-room-1"`)
        await ownerPage.waitFor(`document.querySelector('[data-quest="q-room-1"]')`, "s4 room quest loaded")

        // Verify private parts (goal, risks, task) NEVER show .cite-float!
        await selectSubstring(ownerPage, '[data-target="asked"] .gq-goal', "PRIVATE_ROOM_GOAL_MUST_NOT_CITE")
        await Bun.sleep(60)
        eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".cite-float"))`), false, "s4 room quest goal must NOT show Cite")

        await selectSubstring(ownerPage, '[data-target="plan"] .gq-list', "PRIVATE_ROOM_RISK_MUST_NOT_CITE")
        await Bun.sleep(60)
        eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".cite-float"))`), false, "s4 room quest risk must NOT show Cite")

        await clickVisible(ownerPage, '.gq-node[data-task-id="t-room-1"]', "open room task detail")
        await ownerPage.waitFor(`Boolean(document.querySelector('[data-task-detail="t-room-1"]'))`, "s4 room task detail open")
        await selectSubstring(ownerPage, '[data-task-detail="t-room-1"]', "PRIVATE_ROOM_TASK_BRIEF")
        await Bun.sleep(60)
        eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".cite-float"))`), false, "s4 room quest task must NOT show Cite")

        // Allowed parts (title, plan summary, and built) DO show Cite and the bar says "Write to the room"!
        await selectSubstring(ownerPage, ".gq-title", "Shared hall banner title")
        await ownerPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s4 float on room quest title")
        await ownerPage.key("q")
        await ownerPage.waitFor(`document.querySelector(".cite-away-go")?.textContent?.includes("Write to the room") && document.querySelector(".cite-away-count")?.textContent?.trim() === "1"`, "s4 room away bar says Write to the room + 1")

        await selectSubstring(ownerPage, '[data-target="plan"] .gq-plan-summary', "Public hall plan summary allowed in room")
        await ownerPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s4 float on room plan summary")
        await ownerPage.key("q")
        await ownerPage.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "2"`, "s4 room away bar count 2")

        await selectSubstring(ownerPage, ".gq-gets", "Public hall built line allowed in room")
        await ownerPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s4 float on room built")
        await ownerPage.key("q")
        await ownerPage.waitFor(`document.querySelector(".cite-away-count")?.textContent?.trim() === "3"`, "s4 room away bar count 3")

        await clickVisible(ownerPage, ".cite-away-go", "s4 Write to the room")
        await ownerPage.waitFor(`location.hash === "#r/room-hall" && document.querySelectorAll(".cite-chip").length === 3 && document.activeElement === document.querySelector(".say textarea")`, "s4 Write to the room reached room chat with focus")
        await ownerPage.type("Sharing allowed room quest cites.")
        await ownerPage.key("Enter")
        await guestPage.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Sharing allowed room quest cites.") && m.querySelectorAll(".cite-card").length === 3)`, "s4 guest saw room quest cites live")

        await assertNoPageErrors(ownerPage, "scene 4 owner")
        await assertNoPageErrors(guestPage, "scene 4 guest")
        proofSummaryLines.push("scene 4 (two pages in one message + room quest page isolation): PASS")
      } finally {
        await Promise.all([ownerPage.close(), guestPage.close(), ichor.close()])
      }
    })(),
  ])

  const sec = ((Date.now() - started) / 1000).toFixed(1)
  console.log(`All cite-places checks passed in ${sec}s (Quest 15 absent: agent/turn/change left out).\n${proofSummaryLines.join("\n")}${shotsDir ? `\nShots written to ${shotsDir}.` : ""}`)
} finally {
  await browser.close()
}
