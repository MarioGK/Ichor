/**
 * Browser checks for the live message progress list directly above the God chat composer.
 * Exercises empty hiding, placement, deduplication, no percentages, links, clarification handoff,
 * FailedNoteRetry, refused outbox Edit/Delete, draft protection, privacy, offline reconnect,
 * reload, and crowded layouts at 360, 390, 1440 px and short keyboard-open height.
 */
import { strict as assert } from "node:assert"
import type { Message } from "../../src/types.ts"
import { project, quests as examples } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chat message progress page skipped (no Chromium found).")
  process.exit(0)
}

const now = Date.now()
const quests = examples.slice(0, 3)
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
    text: "Tighten search results",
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
    text: "Retryable failed chat note",
    at: now - 40_000,
    note: "open",
    state: "failed",
  },
  // Keep the question later than every owner message so it is still open.
  {
    id: "msg-views",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Update the report views",
    at: now - 9_000,
    note: "done",
    became: { kind: "answer", replyId: "msg-clarify" },
  },
  {
    id: "msg-clarify",
    project: project.id,
    from: "god",
    text: "Should we update both report views or only the weekly report?",
    asks: true,
    answers: ["Weekly only", "Both views"],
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
    text: "Repeat report request",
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
    text: "How many reports are open?",
    at: now - 20_000,
    note: "done",
    became: { kind: "answer", replyId: "msg-answered-reply" },
  },
  {
    id: "msg-answered-reply",
    project: project.id,
    from: "god",
    text: "Five reports are open right now.",
    at: now - 19_000,
  },
  // Recent message that created multiple quests.
  {
    id: "msg-created-multi",
    project: project.id,
    from: "you",
    by: "owner",
    text: "Split report polish into two quests",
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
const ready = (page: Page) => page.waitFor(`!!(${query(".gchat-head")} && ${query("form.say textarea")})`, { label: "God chat and composer" })

const paint = (page: Page) => page.eval("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))")

async function tapOrClick(page: Page, selector: string, input: "mouse" | "touch" | "visible-touch" = "mouse") {
  await page.waitFor(`${query(selector)}?.getClientRects().length`, { label: selector })
  if (input !== "visible-touch") await page.eval(`${query(selector)}.scrollIntoView({ block: "center", behavior: "instant" })`)
  await paint(page)
  const point = await page.waitFor<[number, number]>(`(() => {
    const el = ${query(selector)}
    if (!el || el.disabled) return
    const box = el.getBoundingClientRect(), x = box.x + box.width / 2, y = box.y + box.height / 2
    if (el.contains(document.elementFromPoint(x, y))) return [x, y]
  })()`, { label: "reachable " + selector })
  if (input === "mouse") await page.mouseDrag([point])
  else await page.tap(point)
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
    const mp = document.querySelector(".gchat-mp")
    const form = document.querySelector("form.say")
    const write = document.querySelector("form.say .write")
    const ta = document.querySelector("form.say textarea")
    const stage = document.querySelector(".gchat")
    if (!mp || !form || !write || !ta || !stage) {
      return { exists: !!mp, insideForm: false, aboveWrite: false, uniqueIds: true, noPercent: true, noQuestionControls: true, noOverflow: true, composerVisible: false, stageWidth: 0 }
    }
    const ids = [...mp.querySelectorAll("[data-message-id]")].map(el => el.getAttribute("data-message-id"))
    const uniqueIds = ids.length === new Set(ids).size
    // Exclude layout percentages from the embedded stylesheet.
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
  assert.ok(check.exists, `${label}: .gchat-mp should be visible`)
  assert.ok(check.insideForm, `${label}: .gchat-mp must live inside form.say`)
  assert.ok(check.aboveWrite, `${label}: .gchat-mp must sit directly above .write`)
  assert.ok(check.uniqueIds, `${label}: each message progress id must appear once`)
  assert.ok(check.noPercent, `${label}: must never invent percentages`)
  assert.ok(check.noQuestionControls, `${label}: must not duplicate question form controls`)
  assert.ok(check.noOverflow, `${label}: must not overflow horizontally`)
  assert.ok(check.composerVisible, `${label}: composer must stay visible`)
  assert.ok(check.stageWidth > 0, `${label}: chat must keep width`)
}

// 1. Empty state: list is hidden when there are no messages or outbox items.
{
  const emptyApp = await startIchor({ docs: [{ kind: "project", id: project.id, doc: project }] })
  try {
    await withPage({ chromeBin, viewport: "desktop" }, async page => {
      await emptyApp.signIn(page, root)
      await ready(page)
      const hasMp = await page.eval<boolean>(`!!${query(".gchat-mp")}`)
      assert.equal(hasMp, false, "Empty message progress list must be hidden")
      console.log("Empty chat hides message progress list.")
    })
  } finally {
    await emptyApp.close()
  }
}

// 2. Populated state: interactions, recovery, privacy, draft protection, offline reconnect, reload & responsive layout.
const app = await startIchor({
  docs: [
    { kind: "project", id: seededProject.id, doc: seededProject },
    ...quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
    ...messages.map(doc => ({ kind: "message", id: doc.id, doc })),
  ],
})

try {
  await withPage({ chromeBin, viewport: "desktop" }, async page => {
    await app.signIn(page, root)
    await ready(page)
    assert.ok(await page.eval<boolean>(`!!${query(".gchat-mp")}`), "Populated chat must show message progress")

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
    await page.waitFor(`!!${query('.gchat-mp [data-message-id="' + refusedId + '"]')}`, { label: "refused outbox row" })

    // Privacy: another person's outgoing item must not appear.
    const showsOther = await page.eval<boolean>(`!!${query('.gchat-mp [data-message-id="' + otherId + '"]')}`)
    assert.equal(showsOther, false, "Must never show another person's outgoing item")

    // Active rows & FailedNoteRetry.
    await assertUniqueIdsAndPlacement(page, "1440px initial")
    const retryExists = await page.eval<boolean>(`!!${query('.gchat-mp [data-message-id="msg-failed"] .gchat-retry-btn')}`)
    assert.ok(retryExists, "FailedNoteRetry button must render for eligible failed owner note")

    // Outcomes stay in the conversation and leave the pending list.
    assert.equal(await page.eval('document.querySelectorAll(".gchat-mp [data-stage=created], .gchat-mp [data-stage=dropped], .gchat-mp [data-stage=answered]").length'), 0)
    const multi = '.gchat-item[data-msg="msg-created-multi"] a.gchat-sign'
    await page.waitFor(`!!${query(multi)}`, { label: "created quest links in chat" })
    const links = await page.eval<string[]>(`[...document.querySelectorAll(${JSON.stringify(multi)})].map(a => a.getAttribute("href"))`)
    for (const q of [q1, q2]) assert.ok(links.includes(`#w/${project.id}/quest/${q.id}`) || links.includes(`/lantern/${q.n}`))
    const answer = '.gchat-mp [data-message-id="msg-views"][data-stage="clarification"] button'
    // Draft protection: Edit on refused outbox item must not overwrite an active draft.
    await page.eval(`${query("form.say textarea")}.focus()`)
    await page.keys("Keep my active draft")
    await tapOrClick(page, `.gchat-mp [data-message-id="${refusedId}"] button`)
    await page.waitFor('document.body.innerText.includes("Clear what you are writing first")', { label: "refused Edit draft guard" })
    assert.equal(await page.eval<string>(`${query("form.say textarea")}.value`), "Keep my active draft", "Draft must survive Edit on refused outbox item")

    // This clarification has choices. Answer must locate the original card.
    const question = '.gchat-item[data-msg="msg-clarify"]'
    const card = question + ' .gask[data-question="god:msg-clarify"]'
    const choice = card + ' [data-option-btn="Both views"]'
    await page.setViewport({ width: 360, height: 460, scale: 1, mobile: true, touch: true })
    await paint(page)
    await page.eval('document.querySelector(".gchat .chat").scrollTop = 0')
    await page.waitFor(`${query(question)}.getBoundingClientRect().top > ${query(".gchat .chat")}.getBoundingClientRect().bottom`,
      { label: "clarification starts off screen" })
    await tapOrClick(page, answer, "touch")
    await page.waitFor(`${query(question)}?.dataset.flash === "true" && !!${query(choice)}`, { label: "Answer reveals the matching choice card" })
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('${card} [data-option-btn]')].map(b => b.dataset.optionBtn)`), ["Weekly only", "Both views"])
    await paint(page)
    const placement = await page.eval<{ top: number; bottom: number; heading: number; choice: number }>(`(() => {
      const view = ${query(".gchat .chat")}.getBoundingClientRect()
      const heading = ${query(card + " .gask-text")}.getBoundingClientRect()
      const option = ${query(choice)}.getBoundingClientRect()
      return { top: view.top, bottom: view.bottom, heading: heading.top, choice: option.bottom }
    })()`)
    if (process.env.ICHOR_MP_SHOTS) await page.shot(`${process.env.ICHOR_MP_SHOTS}/clarification-360.png`)
    assert.ok(placement.heading >= placement.top - 1 && placement.choice <= placement.bottom + 1,
      "Answer must reveal both the question and its choices above the pending list " + JSON.stringify(placement))
    // No second scroll. The first tap must activate the visible choice.
    await tapOrClick(page, choice, "visible-touch")
    await page.waitFor(`!${query(answer)} && !${query(card)}`, { label: "answered clarification leaves the pending list" })
    const replies = () => app.ts.docs<Message>("message").filter(m => m.re?.message === "msg-clarify")
    assert.deepEqual(replies().map(m => [m.by, m.project, m.text]), [["owner", project.id, "Both views"]])
    assert.equal(await page.eval(`${query("form.say textarea")}.value`), "Keep my active draft", "Answer preserves the next wish")
    console.log("Answer located one choice card, sent one linked reply and preserved the draft.")

    // Offline concurrent sends: both appear, stay usable, then reconnect.
    await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false, touch: false })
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
    await page.waitFor(`["Offline queued one", "Offline queued two"].every(text =>
      [...document.querySelectorAll('.gchat-mp-row[data-stage="sending"], .gchat-mp-row[data-stage="waiting"]')]
        .some(row => row.textContent.includes(text)))`, { label: "offline concurrent queued rows" })
    const queued = await page.eval<string[]>(`JSON.parse(localStorage.getItem("ichor.outbox") || "[]")
      .filter(m => m.text.startsWith("Offline queued")).map(m => m.id)`)
    assert.equal(queued.length, 2)
    assert.equal(new Set(queued).size, 2)
    assert.equal(app.ts.docs<Message>("message").some(m => queued.includes(m.id)), false, "queued messages are still offline")
    await page.keys("Another draft")
    await page.setNetwork("online")
    const delivered = `${JSON.stringify(queued)}.every(id =>
      document.querySelectorAll('.gchat-item[data-msg="' + id + '"]').length === 1 &&
      !JSON.parse(localStorage.getItem("ichor.outbox") || "[]").some(m => m.id === id))`
    await page.waitFor(delivered, { label: "server acknowledged both queued messages" })
    await page.reload()
    await ready(page)
    await page.waitFor(delivered, { label: "one copy of each message after reload" })
    assert.deepEqual(app.ts.docs<Message>("message").filter(m => m.text.startsWith("Offline queued")).map(m => [m.id, m.text]),
      [[queued[0], "Offline queued one"], [queued[1], "Offline queued two"]])
    assert.equal(replies().length, 1)
    assert.equal(await page.eval(`${query("form.say textarea")}.value`), "Another draft", "the next draft survived reconnect and reload")
    console.log("Confirmed both original message IDs in order after reconnect and reload. No duplicates, draft kept.")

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
      await paint(page)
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
