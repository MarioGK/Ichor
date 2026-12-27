/**
 * Isolated headless-Chromium browser fixture for quest decision attribution in Developer details:
 * - Active and completed (delivered) Details views with long names, global owner, project Owner,
 *   and Member decisions, including rejection vs stop and release approval vs automatic publication.
 * - Restricted (guest) view hides Developer details and decision attribution.
 * - Reconnect preserves the timeline history.
 * - Checks wrapping, horizontal overflow, visibility, and captures screenshots at 360, 390, and 1440 px
 *   for independent visual inspection by the Angel.
 */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import type { Happened } from "../../src/types.ts"
import { formatServerTime } from "../../src/quest-timeline.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.env.ICHOR_REQUIRE_CHROME === "1") {
    throw new Error("quest-decision-page.ts requires Chromium. Set ICHOR_CHROME to its executable path.")
  }
  console.log("Chromium not installed; skipping browser checks in quest-decision-page.ts.")
  process.exit(0)
}

const SHOTS_DIR = process.env.QUEST_DECISION_SHOTS_DIR || join(process.env.HOME || tmpdir(), "ichor", "shots", "quest-decision")
mkdirSync(SHOTS_DIR, { recursive: true })

const M = 60_000
const T0 = Date.UTC(2026, 5, 15, 14, 5, 0)
const min = (n: number) => T0 + n * M
const LONG_NAME = "Alexandrina Bartholomew-Kensington of Northbridge-Upon-Severn"

const VIEWPORTS = [
  { name: "360", width: 360, height: 800, mobile: true, touch: true },
  { name: "390", width: 390, height: 844, mobile: true, touch: true },
  { name: "1440", width: 1440, height: 900, mobile: false, touch: false },
] as const

const activeEvents: Happened[] = [
  { at: min(0), what: "posted" },
  { at: min(1), what: "planned" },
  {
    at: min(2),
    what: "go",
    decision: { actor: { id: "u-olive", name: "Olive", role: "global" }, action: "go" },
  },
  {
    at: min(3),
    what: "decision",
    why: "Adjust header padding before release.",
    decision: { actor: { id: "u-nora", name: "Nora", role: "project" }, action: "change" },
  },
  {
    at: min(4),
    what: "decision",
    why: "Approved recovery after confirming clean checks.",
    decision: { actor: { id: "u-member", name: LONG_NAME, role: "member" }, action: "approveMissingVerdict" },
  },
  {
    at: min(5),
    what: "decision",
    why: "Rejected duplicate branch attempt.",
    decision: { actor: { id: "u-olive", name: "Olive", role: "global" }, action: "reject" },
  },
  {
    at: min(6),
    what: "decision",
    why: "Stopped temporary run manually.",
    decision: { actor: { id: "u-nora", name: "Nora", role: "project" }, action: "stop" },
  },
]

const completedEvents: Happened[] = [
  { at: min(0), what: "posted" },
  { at: min(1), what: "planned" },
  {
    at: min(2),
    what: "go",
    decision: { actor: { id: "u-olive", name: "Olive", role: "global" }, action: "go" },
  },
  {
    at: min(3),
    what: "decision",
    decision: { actor: { id: "u-olive", name: "Olive", role: "global" }, action: "push" },
  },
  { at: min(4), what: "pushing" },
  { at: min(5), what: "delivered" },
]

const live = await fakeLive({
  user: [
    { id: "me", name: "Olive", email: "olive@example.invalid", role: "owner", at: T0, feast: 1 },
    { id: "u-nora", name: "Nora", email: "nora@example.invalid", role: "member", at: T0 },
    { id: "u-member", name: LONG_NAME, email: "alex@example.invalid", role: "member", at: T0 },
  ],
  project: [god("atlas", { name: "Atlas", owners: ["u-nora"], push: "ask", live: "https://atlas.example.invalid" })],
  leader: [leader("sable", "atlas", { name: "Sable" })],
  quest: [
    quest(97, "atlas", "working", {
      id: "q97",
      title: "Show quest decision history",
      goal: "Verify active decision attribution rows.",
      hero: "sable",
      at: min(0),
      events: activeEvents,
    }),
    quest(98, "atlas", "delivered", {
      id: "q98",
      title: "Release approval vs publication",
      goal: "Verify completed release attribution rows.",
      hero: "sable",
      at: min(0),
      ended: min(5),
      commit: "def5678",
      events: completedEvents,
    }),
  ],
  task: [
    part(97, 1, "running", { title: "Render decision rows" }),
    part(98, 1, "done", { title: "Ship release timeline" }),
  ],
})

async function inspectTimeline(page: Page, questId: string, label: string) {
  // The active page mounts both layouts. Measure the one displayed for this viewport.
  const visibleTimeline = `[...document.querySelectorAll('[data-quest="${questId}"] .gq-timeline')].find(el => el.getClientRects().length)`
  await page.waitFor(`!!${visibleTimeline}`, { label: `${label}: wait for visible timeline` })
  const info = await page.eval<{
    overflow: boolean
    scrollWidth: number
    innerWidth: number
    items: number
    text: string
    clippedActors: number
    badTouchTargets: number
  }>(`(() => {
    const tl = ${visibleTimeline};
    const items = tl ? tl.querySelectorAll(".gq-tl-item").length : 0;
    const actors = tl ? [...tl.querySelectorAll(".gq-tl-actor")] : [];
    const clippedActors = actors.filter(el => el.scrollWidth > el.clientWidth + 2).length;
    const summary = tl.closest(".gq-dev-details")?.querySelector(":scope > summary");
    const badTouchTargets = summary && summary.getBoundingClientRect().height >= 44 ? 0 : 1;
    return {
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      items,
      text: tl ? tl.textContent || "" : "",
      clippedActors,
      badTouchTargets,
    };
  })()`)
  assert.equal(info.overflow, false, `${label}: horizontal overflow (${info.scrollWidth} > ${info.innerWidth})`)
  assert.equal(info.clippedActors, 0, `${label}: actor name clipped instead of wrapping`)
  assert.equal(info.badTouchTargets, 0, `${label}: Developer details summary shorter than 44px touch target`)
  assert.ok(info.items > 0, `${label}: expected timeline items`)
  return info.text
}

try {
  await withPage(async page => {
    // 1. Active Details across 360, 390, and 1440 px.
    for (const vp of VIEWPORTS) {
      await page.setViewport({ width: vp.width, height: vp.height, mobile: vp.mobile, touch: vp.touch })
      await page.goto(`${live.url}/#w/atlas/quest/q97/timeline`)
      const text = await inspectTimeline(page, "q97", `active-${vp.name}`)
      assert.ok(text.includes("Olive"), `active-${vp.name}: missing Olive`)
      assert.ok(text.includes("Global owner"), `active-${vp.name}: missing Global owner`)
      assert.ok(text.includes("Nora"), `active-${vp.name}: missing Nora`)
      assert.ok(text.includes("Project Owner"), `active-${vp.name}: missing Project Owner`)
      assert.ok(text.includes(LONG_NAME), `active-${vp.name}: missing long name`)
      assert.ok(text.includes("Member"), `active-${vp.name}: missing Member role`)
      assert.ok(text.includes("Rejected the quest"), `active-${vp.name}: missing Rejected the quest`)
      assert.ok(text.includes("Stopped the quest"), `active-${vp.name}: missing Stopped the quest`)
      assert.ok(text.includes(formatServerTime(min(2))), `active-${vp.name}: missing readable UTC server time`)
      assert.ok(!text.includes("You gave the Go"), `active-${vp.name}: unexpected second-person Go`)
      await page.shot(join(SHOTS_DIR, `active-${vp.name}.png`), { fullPage: true })
    }

    // 2. Completed (delivered) Details: release approval vs automatic publication vs delivery.
    for (const vp of VIEWPORTS) {
      await page.setViewport({ width: vp.width, height: vp.height, mobile: vp.mobile, touch: vp.touch })
      await page.goto(`${live.url}/#w/atlas/quest/q98/timeline`)
      const text = await inspectTimeline(page, "q98", `completed-${vp.name}`)
      assert.ok(text.includes("Approved release"), `completed-${vp.name}: missing Approved release`)
      assert.ok(text.includes("Publishing update"), `completed-${vp.name}: missing Publishing update`)
      assert.ok(text.includes("Delivered"), `completed-${vp.name}: missing Delivered`)
      await page.shot(join(SHOTS_DIR, `completed-${vp.name}.png`), { fullPage: true })
    }

    // 3. Reconnect preserves decision timeline history.
    await page.setViewport({ width: 390, height: 844, mobile: true, touch: true })
    await page.goto(`${live.url}/#w/atlas/quest/q97/timeline`)
    await inspectTimeline(page, "q97", "before-reconnect")
    live.quietly("quest", "q97", { title: "Reconnected quest history" })
    live.cut()
    await page.waitFor('document.querySelector(".gq-title")?.textContent === "Reconnected quest history"', { label: "after-reconnect: fresh snapshot" })
    const afterText = await inspectTimeline(page, "q97", "after-reconnect")
    assert.ok(afterText.includes(LONG_NAME), "after-reconnect: long name lost after reconnect")
    assert.ok(afterText.includes("Rejected the quest"), "after-reconnect: rejected decision lost after reconnect")
    assert.ok(afterText.includes("Stopped the quest"), "after-reconnect: stopped decision lost after reconnect")
  })

  // 4. Restricted guest view must not expose Developer details or decision history.
  const guestLive = await fakeLive({
    user: [{ id: "guest", name: "Visitor", email: "", role: "guest", at: T0 }],
    project: [god("atlas", { name: "Atlas", push: "ask" })],
    quest: [
      quest(97, "atlas", "working", {
        id: "q97",
        title: "Show quest decision history",
        goal: "Verify guest cannot see decision history.",
        at: min(0),
        events: activeEvents,
      }),
    ],
  })
  try {
    await withPage(async page => {
      await page.setViewport({ width: 390, height: 844, mobile: true, touch: true })
      await page.goto(`${guestLive.url}/#w/atlas/quest/q97/timeline`)
      await page.waitFor('document.querySelector(".gt-subtitle")?.textContent === "No God yet"', { label: "guest: workspace route denied" })
      const leaked = await page.eval<boolean>(`(() => {
        const text = document.body.textContent || "";
        return !!document.querySelector(".gq-page, .gq-dev-details, .gq-timeline") || text.includes(${JSON.stringify(LONG_NAME)});
      })()`)
      assert.equal(leaked, false, "guest view must not expose Developer details or decision actor names")
    })
  } finally {
    guestLive.close()
  }
} finally {
  live.close()
}

console.log(`OK: quest decision browser fixture passed (shots in ${SHOTS_DIR}).`)
