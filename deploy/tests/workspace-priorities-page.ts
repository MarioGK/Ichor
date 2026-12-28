/** Both views follow the God’s list, including older items, without exposing manual changes. */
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
    ...["open", "done"].map(state => ({ kind: "todo" as const, id: "private-" + state, doc: {
      id: "private-" + state, project: project.id, text: state === "open" ? "Review the release" : "Previous request",
      by: "you", state, order: 1, at: Date.now(), changed: Date.now(),
    } })),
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
  await page.waitFor(`${query(".gb-priority-todos [data-todo]")}?.getClientRects().length`, { label: "private priorities expanded" })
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

async function checkPriorities(page: Page, width: number) {
  const board = ".gb-priority-todos"
  const list = ".todo-root"
  const touch = width < 1180
  const shot = async (name: string) => {
    if (process.env.ICHOR_PRIORITY_SHOTS) await page.shot(process.env.ICHOR_PRIORITY_SHOTS + "/" + name + "-" + width + ".png")
  }
  assert.equal(await page.eval(`document.querySelectorAll(".gb-priority-quests button[data-priority-id]").length`), 3)
  assert.equal(await page.eval(`!!${query(board + " :is(form,input,select,textarea,[data-todo] button)")}`), false)
  await shot("priorities")
  const all = board + " header button"
  await page.eval(`${query(all)}.scrollIntoView({block:"center",behavior:"instant"})`)
  await activate(page, all, touch)
  await page.waitFor(`${query(list)}?.innerText.includes("Review the release")`, { label: "private list" })
  await page.reload()
  await page.waitFor(`${query(list)}?.innerText.includes("Review the release")`, { label: "saved entry after reload" })
  await page.eval(`${query(".todo-done-sum")}.scrollIntoView({block:"center",behavior:"instant"})`)
  await activate(page, ".todo-done-sum", touch)
  await page.waitFor(`${query(list)}?.innerText.includes("Previous request")`, { label: "folded history" })
  assert.equal(await page.eval(`!!${query(list + " :is(form,input,button,select,textarea)")}`), false)
  assert.ok(await page.eval("document.documentElement.scrollWidth <= innerWidth"))
  await shot("todo")
  await page.eval("history.back()")
  await ready(page)
  console.log(width, "px: read-only Priorities, To-do, reload, history and back passed.")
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
      await checkPriorities(page, width)
      if (mobile) {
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
