/** Save a private priority and return from a quest while the next save is pending. */
import { strict as assert } from "node:assert"
import { project, leaders, quests, tasks } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Workspace priorities page skipped (no Chromium found).")
  process.exit(0)
}

const app = await startIchor({
  docs: [
    { kind: "project", id: project.id, doc: project },
    ...leaders.map(doc => ({ kind: "leader", id: doc.id, doc })),
    ...quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
    ...tasks.map(doc => ({ kind: "task", id: doc.id, doc })),
  ],
})

const root = `w/${project.id}/board`
const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
async function ready(page: Page) {
  const disclosure = query(".gb-priority-disclosure")
  await page.waitFor(`!!${disclosure}`, { label: "Quests priorities" })
  await page.eval(`if (!${disclosure}.open) ${disclosure}.querySelector("summary").click()`)
  await page.waitFor(`${query(".gb-priority-todos input")}?.getClientRects().length`, { label: "private priorities expanded" })
}

async function activate(page: Page, selector: string, touch = false) {
  const element = query(selector)
  await page.waitFor(`${element}?.getClientRects().length`, { label: selector })
  if (touch) {
    const point = await page.eval<[number, number]>(`(() => {
      const box = ${element}.getBoundingClientRect()
      return [box.x + box.width / 2, box.y + box.height / 2]
    })()`)
    await page.tap(point)
  } else {
    await page.eval(`${element}.focus()`)
    await page.press("Enter")
  }
}

async function checkPriorities(page: Page) {
  const input = '.gb-priority-todos input[aria-label="New to-do"]'
  const todo = '.gb-priority-todos [data-todo] button[aria-label^="Complete "]'
  const row = ".gb-priority-quests button[data-priority-id]"
  await page.waitFor(`${query(input)} && !!${query(row)}`, { label: "to-do field and a priority quest" })
  assert.equal(await page.eval(`document.querySelectorAll("${row}").length`), 3)
  assert.ok(await page.eval(`${query(".gb-priority-todos")}.getBoundingClientRect().bottom <= ${query(".gb-priority-quests")}.getBoundingClientRect().top`))
  await page.eval(`${query(input)}.focus()`)
  await page.keys("Review the release")
  await page.press("Enter")
  await page.waitFor(`${query(todo)} && ${query(input)}.value === ""`, { label: "to-do saved" })
  await page.reload()
  await ready(page)
  await page.waitFor(`${query(todo)} && !!${query(row)}`, { label: "to-do persisted" })
  if (process.env.ICHOR_PRIORITY_SHOTS) {
    await page.eval("document.fonts.ready.then(() => true)")
    await page.shot(process.env.ICHOR_PRIORITY_SHOTS + "/board-with-todo-1440.png")
  }
  await page.eval(`${query(input)}.focus()`)
  await page.keys("Keep this draft")
  const id = await page.eval<string>(`${query(row)}.dataset.priorityId`)
  await activate(page, row)
  const details = `.gq-page[data-quest="${id}"]`
  await page.waitFor(`!!${query(details)}`, { label: "selected priority quest" })
  assert.equal(await page.eval(`!!${query(".gb-priorities")}`), false)
  const back = details + ' button[aria-label="Back to the quest board"]'
  await page.waitFor(`${query(back)}?.getClientRects().length`, { label: "quest remembers the board" })
  await page.eval(`${query(back)}.focus()`)
  await page.press("Escape")
  await ready(page)
  assert.equal(await page.eval(`${query(row)}.dataset.priorityId`), id)
  assert.equal(await page.eval(`${query(input)}.value`), "Keep this draft")
  await activate(page, todo)
  await page.waitFor(`!${query(todo)}`, { label: "to-do completed" })
  console.log("Desktop saved, reloaded and completed a to-do. Escape returned to Quests and preserved the draft.")

  // Delay one real save across a panel unmount. Completing it must only clear the submitted draft.
  await page.eval(`(() => {
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function(data) {
      if (typeof data !== "string" || !data.startsWith("{") || JSON.parse(data).order !== "todo") return send.call(this, data)
      WebSocket.prototype.send = send
      window.releaseTodo = () => send.call(this, data)
    }
    ${query(input)}.focus()
  })()`)
  await page.press("Enter")
  await page.waitFor("!!window.releaseTodo", { label: "to-do submitted" })
  await activate(page, row)
  await page.waitFor(`!!${query(details)}`, { label: "quest opened during save" })
  await activate(page, back)
  await ready(page)
  await page.eval(`${query(input)}.select()`)
  await page.keys("Next draft")
  await page.eval("window.releaseTodo()")
  await page.waitFor(`!!${query(todo)}`, { label: "delayed to-do saved" })
  await activate(page, todo)
  await page.waitFor(`!${query(todo)}`, { label: "delayed to-do completed" })
  await page.reload()
  await ready(page)
  assert.equal(await page.eval(`${query(input)}.value`), "Next draft")
  console.log("The next draft survived a late save and a reload.")
}

try {
  await withPage({ chromeBin, viewport: "desktop" }, async page => {
    await app.signIn(page, root)
    for (const width of [1440, 390, 360]) {
      const mobile = width < 1180
      await page.setViewport({ width, height: width === 360 ? 640 : 844, scale: 1, mobile, touch: mobile })
      await ready(page)
      await page.eval("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))")
      assert.ok(await page.eval(`document.documentElement.scrollWidth <= innerWidth && ${query(".gb-priorities")}.clientWidth > 0`))
      if (!mobile) await checkPriorities(page)
      else {
        const row = ".gb-priority-quest-row"
        await page.eval(`${query(row)}.scrollIntoView({block:"center",behavior:"instant"})`)
        const id = await page.eval<string>(`${query(row)}.dataset.priorityId`)
        await activate(page, row, true)
        await page.waitFor(`!!${query(`.gq-page[data-quest="${id}"]`)}`, { label: "priority opened by touch" })
        await page.eval("history.back()")
        await ready(page)
      }
    }
  })
} finally { await app.close() }
