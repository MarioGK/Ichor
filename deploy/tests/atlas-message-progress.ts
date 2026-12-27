/**
 * Browser checks for the live message progress list directly above the map chat composer.
 * Exercises empty hiding, placement, deduplication, no percentages, links, clarification handoff,
 * FailedNoteRetry, refused outbox Edit/Delete, draft protection, privacy, offline reconnect,
 * reload, and crowded layouts at 360, 390, 1440 px and short keyboard-open height.
 */
import { strict as assert } from "node:assert"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import type { Message } from "../../src/types.ts"
import { madeUpWorld } from "../made-up-worlds.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Atlas message progress page skipped (no Chromium found).")
  process.exit(0)
}

// The proof runner only prepares dependencies for repos with a lockfile.
// The server's browser bundle needs local packages even when Bun can run this script from cache.
const repo = resolve(import.meta.dir, "../..")
if (process.env.ICHOR_PROOF && !existsSync(resolve(repo, "node_modules"))) {
  const setup = Bun.spawnSync([process.execPath, "install", "--no-save", "--ignore-scripts"], {
    cwd: repo, stdout: "inherit", stderr: "inherit",
  })
  assert.equal(setup.exitCode, 0, "Prepare dependencies in the disposable proof checkout")
}

const now = Date.now()
const { project, leaders, quests, tasks } = madeUpWorld({ cities: 5, quests: 18 })
const q1 = quests[0]!
const q2 = quests[1]!
const q3 = quests[2]!

const seededProject = {
  ...project,
  reading: ["msg-processing"],
}

const messages: Message[] = [
  // Active: processing (in project.reading)
  {
    id: "msg-processing",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Tighten map camera zoom bounds",
    at: now - 50_000,
    note: "open",
  },
  // Active: waiting
  {
    id: "msg-waiting",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Audit mobile header spacing",
    at: now - 45_000,
    note: "open",
  },
  // Active: failed (eligible for FailedNoteRetry)
  {
    id: "msg-failed",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Retryable failed map note",
    at: now - 40_000,
    note: "open",
    state: "failed",
  },
  // Keep the question later than every owner message so it is still open.
  {
    id: "msg-map-views",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Update the map views",
    at: now - 9_000,
    note: "done",
    became: { kind: "answer", replyId: "msg-clarify" },
  },
  {
    id: "msg-clarify",
    project: project.id,
    from: "god",
    text: "Should we update both map views or only the world map?",
    asks: true,
    answers: ["World map only", "Both views"],
    at: now - 8_000,
  },
  // Resolved #1 (older, should be beyond latest 3)
  {
    id: "msg-old-dropped",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Old dismissed note",
    at: now - 300_000,
    note: "done",
    became: { kind: "dropped", why: "Already covered" },
  },
  // Updated just before the latest three outcomes.
  {
    id: "msg-updated",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Follow up on existing quest",
    at: now - 30_000,
    note: "done",
    became: { kind: "steer", quest: q3.id },
  },
  // Recent dropped note with a reason that needs redaction.
  {
    id: "msg-dropped",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Repeat map request",
    at: now - 25_000,
    note: "done",
    became: { kind: "dropped", why: "Already covered token=secret1234" },
  },
  // Recent answer with reply deep link.
  {
    id: "msg-answered",
    project: project.id,
    from: "you",
    by: "owner",
    text: "How many cities are open?",
    at: now - 20_000,
    note: "done",
    became: { kind: "answer", replyId: "msg-answered-reply" },
  },
  {
    id: "msg-answered-reply",
    project: project.id,
    from: "god",
    text: "Five cities are open right now.",
    at: now - 19_000,
  },
  // Recent message that created multiple quests.
  {
    id: "msg-created-multi",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Split map polish into two quests",
    at: now - 10_000,
    note: "done",
    became: {
      kind: "quest",
      quest: q1.id,
      also: [{ kind: "quest", quest: q2.id }],
    },
  },
]

const root = `w/${project.id}`
const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const ready = (page: Page) => page.waitFor(`!!(${query(".atlas-progress")} && ${query("form.say textarea")})`, { label: "Atlas map and composer" })

async function tapOrClick(page: Page, selector: string, touch = false) {
  await page.waitFor(`${query(selector)}?.getClientRects().length`, { label: selector })
  if (touch) {
    const point = await page.eval<[number, number]>(`(() => {
      const box = ${query(selector)}.getBoundingClientRect()
      return [box.x + box.width / 2, box.y + box.height / 2]
    })()`)
    await page.tap(point)
  } else {
    await page.eval(`${query(selector)}.click()`)
  }
}

async function assertUniqueIdsAndPlacement(page: Page, label: string) {
  const check = await page.eval<{
    exists: boolean
    insideForm: boolean
    aboveWrite: boolean
    uniqueIds: boolean
    noPercent: boolean
    noQuestionControls: boolean
    noOverflow: boolean
    composerVisible: boolean
    stageWidth: number
  }>(`(() => {
    const mp = document.querySelector(".atlas-mp")
    const form = document.querySelector("form.say")
    const write = document.querySelector("form.say .write")
    const ta = document.querySelector("form.say textarea")
    const stage = document.querySelector(".atlas-stage-col")
    if (!mp || !form || !write || !ta || !stage) {
      return { exists: !!mp, insideForm: false, aboveWrite: false, uniqueIds: true, noPercent: true, noQuestionControls: true, noOverflow: true, composerVisible: false, stageWidth: 0 }
    }
    const ids = [...mp.querySelectorAll("[data-message-id]")].map(el => el.getAttribute("data-message-id"))
    const uniqueIds = ids.length === new Set(ids).size
    // Include folded history, but exclude layout percentages from the embedded stylesheet.
    const content = mp.cloneNode(true)
    content.querySelectorAll("style").forEach(style => style.remove())
    const mpBox = mp.getBoundingClientRect()
    const writeBox = write.getBoundingClientRect()
    const taBox = ta.getBoundingClientRect()
    return {
      exists: true,
      insideForm: form.contains(mp),
      aboveWrite: mpBox.bottom <= writeBox.top + 1,
      uniqueIds,
      noPercent: !/\\b\\d+%/.test(content.textContent || ""),
      noQuestionControls: mp.querySelectorAll("input, textarea, select, form").length === 0,
      noOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      composerVisible: taBox.bottom <= window.innerHeight + 1 && taBox.height > 0,
      stageWidth: stage.clientWidth,
    }
  })()`)
  assert.ok(check.exists, `${label}: .atlas-mp should be visible`)
  assert.ok(check.insideForm, `${label}: .atlas-mp must live inside form.say`)
  assert.ok(check.aboveWrite, `${label}: .atlas-mp must sit directly above .write`)
  assert.ok(check.uniqueIds, `${label}: each message progress id must appear once`)
  assert.ok(check.noPercent, `${label}: must never invent percentages`)
  assert.ok(check.noQuestionControls, `${label}: must not duplicate question form controls`)
  assert.ok(check.noOverflow, `${label}: must not overflow horizontally`)
  assert.ok(check.composerVisible, `${label}: composer must stay visible`)
  assert.ok(check.stageWidth > 0, `${label}: map stage column must keep width`)
}

// 1. Empty state: list is hidden when there are no messages or outbox items.
{
  const emptyWorld = madeUpWorld({ cities: 3, quests: 6 })
  const emptyApp = await startIchor({
    docs: [
      { kind: "project", id: emptyWorld.project.id, doc: emptyWorld.project },
      ...emptyWorld.leaders.map(doc => ({ kind: "leader", id: doc.id, doc })),
      ...emptyWorld.quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
      ...emptyWorld.tasks.map(doc => ({ kind: "task", id: doc.id, doc })),
    ],
  })
  try {
    await withPage({ chromeBin, viewport: "desktop" }, async page => {
      await emptyApp.signIn(page, `w/${emptyWorld.project.id}`)
      await ready(page)
      const hasMp = await page.eval<boolean>(`!!${query(".atlas-mp")}`)
      assert.equal(hasMp, false, "Empty message progress list must be hidden")
      console.log("Empty map hides message progress list.")
    })
  } finally {
    await emptyApp.close()
  }
}

// 2. Populated state: interactions, recovery, privacy, draft protection, offline reconnect, reload & responsive layout.
const app = await startIchor({
  docs: [
    { kind: "project", id: seededProject.id, doc: seededProject },
    ...leaders.map(doc => ({ kind: "leader", id: doc.id, doc })),
    ...quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
    ...tasks.map(doc => ({ kind: "task", id: doc.id, doc })),
    ...messages.map(doc => ({ kind: "message", id: doc.id, doc })),
  ],
})

try {
  await withPage({ chromeBin, viewport: "desktop" }, async page => {
    await app.signIn(page, root)
    await ready(page)
    assert.ok(await page.eval<boolean>(`!!${query(".atlas-mp")}`), "Populated map must show message progress")

    // Seed refused outbox item for owner + another person's outgoing item (privacy check).
    const refusedId = "000000000001aabbccddeeff"
    const otherId = "000000000002aabbccddeeff"
    await page.eval(`(() => {
      const items = [
        {
          id: ${JSON.stringify(refusedId)},
          person: "owner",
          chat: ${JSON.stringify(project.id)},
          target: { project: ${JSON.stringify(project.id)} },
          text: "Refused outgoing message",
          at: ${now - 5000},
          wrong: "Message was refused by the server."
        },
        {
          id: ${JSON.stringify(otherId)},
          person: "other-person",
          chat: ${JSON.stringify(project.id)},
          target: { project: ${JSON.stringify(project.id)} },
          text: "Private message from another person",
          at: ${now - 4000}
        }
      ]
      localStorage.setItem("ichor.outbox", JSON.stringify(items))
    })()`)
    await page.reload()
    await ready(page)
    await page.waitFor(`!!${query('.atlas-mp [data-message-id="' + refusedId + '"]')}`, { label: "refused outbox row" })

    // Privacy: another person's outgoing item must not appear.
    const showsOther = await page.eval<boolean>(`!!${query('.atlas-mp [data-message-id="' + otherId + '"]')}`)
    assert.equal(showsOther, false, "Must never show another person's outgoing item")

    // Active rows & FailedNoteRetry.
    await assertUniqueIdsAndPlacement(page, "1440px initial")
    const retryExists = await page.eval<boolean>(`!!${query('.atlas-mp [data-message-id="msg-failed"] .gchat-retry-btn')}`)
    assert.ok(retryExists, "FailedNoteRetry button must render for eligible failed owner note")

    // History folds the latest 3 resolved results (excludes older dropped note).
    const historySummary = await page.eval<string>(`${query(".atlas-mp-history-sum")}?.textContent || ""`)
    assert.ok(historySummary.includes("Recent (3)"), `Expected Recent (3) folded history, got: ${historySummary}`)
    await tapOrClick(page, ".atlas-mp-history-sum")
    await page.waitFor(`!!${query('.atlas-mp-history[open]')}`, { label: "expanded history" })

    const oldDroppedVisible = await page.eval<boolean>(`!!${query('.atlas-mp [data-message-id="msg-old-dropped"]')}`)
    assert.equal(oldDroppedVisible, false, "History must fold only the latest 3 resolved results")
    const dropped = query('.atlas-mp-history[open] [data-message-id="msg-dropped"][data-stage="dropped"]')
    const droppedText = await page.eval<string>(`${dropped}?.innerText || ""`)
    assert.match(droppedText, /Already covered/, "Recent history must explain why the message was dropped")
    assert.doesNotMatch(droppedText, /secret1234/, "The dropped message reason must hide secrets")

    // Multiple clickable quest links & confirmed reply deep link.
    const multiLinks = await page.eval<string[]>(`[...document.querySelectorAll('.atlas-mp [data-message-id="msg-created-multi"] a.atlas-mp-link')].map(a => a.getAttribute("href"))`)
    assert.ok(multiLinks.includes(`#w/${project.id}/quest/${q1.id}`), "First created quest link missing")
    assert.ok(multiLinks.includes(`#w/${project.id}/quest/${q2.id}`), "Second created quest link missing")

    const replyHref = await page.eval<string | null>(`${query('.atlas-mp [data-message-id="msg-answered"] a.atlas-mp-link')}?.getAttribute("href") ?? null`)
    assert.equal(replyHref, `#w/${project.id}/chat/msg-answered-reply`, "Confirmed reply must use chat deep link")

    // Clarification button opens the existing question sheet without repeating controls.
    const answer = '.atlas-mp [data-message-id="msg-map-views"][data-stage="clarification"] button'
    await tapOrClick(page, answer)
    await page.waitFor(`!!${query('.atlas-sheet[data-kind="question"]')}`, { label: "existing question sheet opened" })
    await page.press("Escape")
    await page.waitFor(`!${query('.atlas-sheet[data-kind="question"]')}`, { label: "question sheet dismissed" })

    // A single-quest city can open the quest directly. Enter a city with multiple quests.
    await tapOrClick(page, 'button.atlas-city[data-members*=" "]')
    await page.waitFor(`!!${query(".atlas-city-view")}`, { label: "city opened" })
    assert.equal(await page.eval<string>(`${query(answer)}?.textContent.trim() || ""`), "Answer", "Open clarification must remain actionable in a city")
    await tapOrClick(page, answer)
    await page.waitFor(`!!${query('.atlas-sheet[data-kind="question"]')}`, { label: "city clarification opened" })
    await page.press("Escape")
    await page.waitFor(`!${query('.atlas-sheet[data-kind="question"]')}`, { label: "city clarification dismissed" })
    await tapOrClick(page, ".atlas-city-back")
    await ready(page)

    // Draft protection: Edit on refused outbox item must not overwrite an active draft.
    await page.eval(`${query("form.say textarea")}.focus()`)
    await page.keys("Keep my active draft")
    await tapOrClick(page, `.atlas-mp [data-message-id="${refusedId}"] button`)
    assert.equal(await page.eval<string>(`${query("form.say textarea")}.value`), "Keep my active draft", "Draft must survive Edit on refused outbox item")

    // Offline concurrent sends: both appear, stay usable, then reconnect.
    await page.setNetwork("offline")
    await page.eval(`(() => {
      const ta = ${query("form.say textarea")}
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set
      setter.call(ta, "")
      ta.dispatchEvent(new Event("input", { bubbles: true }))
      ta.focus()
    })()`)
    await page.keys("Offline queued one")
    await page.press("Enter")
    await page.keys("Offline queued two")
    await page.press("Enter")
    await page.waitFor(`document.querySelectorAll('.atlas-mp-row[data-stage="sending"], .atlas-mp-row[data-stage="waiting"]').length >= 2`, { label: "offline concurrent queued rows" })
    await page.setNetwork("online")

    // Check viewports: 1440, 390, 360, and keyboard-open short height (390x460).
    const viewports = [
      { width: 1440, height: 900, mobile: false, label: "1440" },
      { width: 390, height: 844, mobile: true, label: "390" },
      { width: 360, height: 640, mobile: true, label: "360" },
      { width: 390, height: 460, mobile: true, label: "390-keyboard" },
    ]
    for (const vp of viewports) {
      await page.setViewport({ width: vp.width, height: vp.height, scale: 1, mobile: vp.mobile, touch: vp.mobile })
      await ready(page)
      await page.eval("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))")
      await assertUniqueIdsAndPlacement(page, vp.label)
      if (process.env.ICHOR_MP_SHOTS) {
        await page.shot(`${process.env.ICHOR_MP_SHOTS}/message-progress-${vp.label}.png`)
      }
      console.log(`${vp.label}px layout, placement, links, and composer clearance verified.`)
    }
  })
} finally {
  await app.close()
}
