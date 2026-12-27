/** Desktop priorities yield to an explicit selection. Phone keeps its full-width map. */
import { strict as assert } from "node:assert"
import { madeUpWorld } from "../made-up-worlds.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Atlas priorities page skipped (no Chromium found).")
  process.exit(0)
}

const { project, leaders, quests, tasks } = madeUpWorld({ cities: 7, quests: 42 })
const app = await startIchor({
  docs: [
    { kind: "project", id: project.id, doc: project },
    ...leaders.map(doc => ({ kind: "leader", id: doc.id, doc })),
    ...quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
    ...tasks.map(doc => ({ kind: "task", id: doc.id, doc })),
  ],
})

const root = `w/${project.id}`
const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const ready = (page: Page) => page.waitFor(`!!(${query(".atlas-progress")} && ${query(".atlas-realm")})`, { label: "Atlas level control and map" })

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
  const input = '.atlas-priority-todos input[aria-label="New to-do"]'
  const todo = '.atlas-priority-todos [data-todo] button[aria-label^="Complete "]'
  const row = ".atlas-priority-quests button[data-priority-id]"
  await page.waitFor(`${query(input)} && !!${query(row)}`, { label: "to-do field and a priority quest" })
  assert.equal(await page.eval(`document.querySelectorAll("${row}").length`), 3)
  assert.ok(await page.eval(`${query(".atlas-priority-todos")}.getBoundingClientRect().bottom <= ${query(".atlas-priority-quests")}.getBoundingClientRect().top`))
  await page.eval(`${query(input)}.focus()`)
  await page.keys("Review the release")
  await page.press("Enter")
  await page.waitFor(`${query(todo)} && ${query(input)}.value === ""`, { label: "to-do saved" })
  await page.reload()
  await ready(page)
  await page.waitFor(`${query(todo)} && !!${query(row)}`, { label: "to-do persisted" })
  if (process.env.ICHOR_PRIORITY_SHOTS) {
    await page.eval("document.fonts.ready.then(() => true)")
    await page.shot(process.env.ICHOR_PRIORITY_SHOTS + "/map-with-todo-1440.png")
  }
  await page.eval(`${query(input)}.focus()`)
  await page.keys("Keep this draft")
  const id = await page.eval<string>(`${query(row)}.dataset.priorityId`)
  await activate(page, row)
  const details = `.atlas-sheet[data-kind="quest"][data-place="${id}"]`
  await page.waitFor(`${query(details)} && ${query(".atlas-sheet-title")} === document.activeElement`, { label: "priority quest details focused" })
  assert.equal(await page.eval(`!!${query(".atlas-priorities")}`), false)
  await page.press("Escape")
  await page.waitFor(`document.activeElement.dataset.priorityId === "${id}"`, { label: "focus returned to priority row" })
  assert.equal(await page.eval(`${query(input)}.value`), "Keep this draft")
  await activate(page, todo)
  await page.waitFor(`!${query(todo)}`, { label: "to-do completed" })
  console.log("Desktop saved, reloaded and completed a to-do. Escape restored the priority row and preserved the draft.")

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
  await page.press("Escape")
  await page.waitFor(`!!${query(input)}`, { label: "to-do field restored" })
  await page.eval(`${query(input)}.select()`)
  await page.keys("Next draft")
  await page.eval("window.releaseTodo()")
  await page.waitFor(`!!${query(todo)}`, { label: "delayed to-do saved" })
  await activate(page, todo)
  await page.waitFor(`!${query(todo)}`, { label: "delayed to-do completed" })
  await page.reload()
  await page.waitFor(`!!${query(input)}`, { label: "to-do field after reload" })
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
      const collisions = await page.eval<string[]>(`(() => {
        const stage = document.querySelector(".atlas-stage")
        const controls = [...stage.querySelectorAll(".atlas-flow-note,.atlas-overflow-toggle,.atlas-ctrl,.atlas-size")]
        const cards = [...stage.querySelectorAll(".atlas-city,.atlas-citadel,.atlas-cathedral")]
        const flow = stage.querySelector(".atlas-flow-note")
        if (flow) {
          const labels = [...flow.children].map(el => el.textContent)
          for (const span of flow.children) span.textContent = span.textContent.replace(/^\\d+/, "150")
          const clipped = flow.scrollHeight > flow.clientHeight + 1
          labels.forEach((label, i) => flow.children[i].textContent = label)
          if (clipped) return ["crowded caption clipped"]
        }
        return controls.flatMap((el, i) => {
          const r = el.getBoundingClientRect()
          if (el.scrollHeight > el.clientHeight + 1) return [el.className + " clipped"]
          return [...cards, ...controls.slice(i + 1)].filter(other => {
            const b = other.getBoundingClientRect()
            return r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top
          }).map(other => el.className + " covers " + other.className)
        })
      })()`)
      assert.deepEqual(collisions, [], width + "px map controls")
      if (process.env.ICHOR_PRIORITY_SHOTS) await page.shot(process.env.ICHOR_PRIORITY_SHOTS + "/map-" + width + ".png")
      assert.equal(await page.eval(`!!${query(".atlas-sheet")}`), false, "A quest or Citadel detail must only open on request")
      assert.equal(await page.eval(`!!${query(".atlas-priorities")}`), !mobile, "Priorities appear on desktop only")
      assert.ok(await page.eval(`document.documentElement.scrollWidth <= innerWidth && ${query(".atlas-stage-col")}.clientWidth > 0 && ${query(".atlas textarea")}.getBoundingClientRect().bottom <= innerHeight`))
      if (!mobile) await checkPriorities(page)
      await activate(page, ".atlas-progress", mobile)
      await page.waitFor(`!!${query(".atlas-growth")}`, { label: "explicit Citadel upgrades" })
      await activate(page, ".atlas-sheet-close", mobile)
      await page.waitFor(`!${query(".atlas-sheet")}`, { label: "Citadel dismissed" })
      assert.equal(await page.eval(`!!${query(".atlas-priorities")}`), !mobile)
      console.log(`${width}px map and composer fit, Citadel opens and closes on request.`)
    }
  })
} finally { await app.close() }
