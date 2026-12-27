/** The owner's priority sheet with a real Inbox and throwaway storage per viewport. */
import assert from "node:assert/strict"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Unproven: Inbox priority controls at 360, 390 and 1440px (Chromium unavailable).")
  process.exit(0)
}

const names = ["Atlas", "Bridge", "Cinder " + "LongWorkspaceName".repeat(6),
  ...Array.from({ length: 32 }, (_, i) => "Workspace " + (i + 1))]
const button = `document.querySelector('.ib-head [aria-haspopup="dialog"].ib-priority')`
const sheet = `document.querySelector('.gk-sheet[role="dialog"]')`
const select = (i: number) => `document.querySelector('select[data-priority-project="p${i}"]')`
const shots = process.env.ICHOR_PRIORITY_SHOTS

async function open(page: Page, touch: boolean) {
  await page.waitFor(`${button} && !document.querySelector('.app > main').getAnimations().length`)
  const point = await page.eval<[number, number]>(`(() => {
    const b = ${button}, r = b.getBoundingClientRect()
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    if (b.innerText.trim() !== 'Project priorities' || r.height < 44 || !b.contains(document.elementFromPoint(x,y))) throw Error("Unreachable trigger")
    return [x, y]
  })()`)
  if (touch) await page.tap(point)
  else {
    await page.eval(`${button}.focus()`)
    await page.press("Enter")
  }
  await page.waitFor(`${sheet}?.contains(document.activeElement) && !${sheet}.getAnimations().length`)
}

async function close(page: Page) {
  await page.press("Escape")
  await page.waitFor(`!${sheet} && document.activeElement === ${button}`, { label: "Escape restores trigger focus" })
}

async function choose(page: Page, i: number, value: number) {
  await page.waitFor(`${select(i)} && !${select(i)}.disabled`)
  await page.eval(`(() => {
    const s = ${select(i)}
    s.value = "${value}"
    s.dispatchEvent(new Event("change", { bubbles: true }))
  })()`)
}

for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
  const touch = width < 500
  const app = await startIchor()
  try {
    await withPage({ viewport: { width, height, touch, mobile: touch } }, async page => {
      await app.signIn(page, "inbox")
      await open(page, touch)
      await page.waitFor(`${sheet}.innerText.includes("No projects")`)
      await close(page)
      names.forEach((name, i) => app.ts.seed("project", { ...project, id: "p" + i, name }))
      app.ts.seed("quest", { id: "plan", n: 1, project: "p0", title: "Prepare the next release",
        goal: "Publish", state: "asking", at: Date.now(), round: 1 })
      await page.waitFor(`document.querySelector('.ib-item')?.getBoundingClientRect().top < innerHeight / 2`)
      if (shots) await page.shot(shots + "/" + width + "-closed.png")
      await open(page, touch)
      await page.waitFor(`document.querySelectorAll('select[data-priority-project]').length === ${names.length}`)
      await page.press("Tab")
      assert.ok(await page.eval(`document.activeElement.matches('select[data-priority-project]')`))
      assert.ok(await page.eval(`[...document.querySelectorAll('select[data-priority-project]')].every(s => {
        const r = s.getBoundingClientRect(), l = s.labels[0]
        const name = ${JSON.stringify(names)}[Number(s.dataset.priorityProject.slice(1))]
        return l.innerText === name && l.scrollWidth <= l.clientWidth && l.scrollHeight <= l.clientHeight
          && r.left >= 0 && r.right <= innerWidth && r.height >= 44 && parseFloat(getComputedStyle(s).fontSize) >= 16
          && [...s.options].map(o => o.value + o.text).join(",") === "0Normal,1High,2Highest" && s.value === "0"
      }) && document.documentElement.scrollWidth <= innerWidth`), "Labels, sizes, choices and page width")
      assert.ok(await page.eval(`(() => {
        const list = ${sheet}.querySelector('.gk-sheet-body')
        list.scrollTop = list.scrollHeight
        const fields = list.querySelectorAll('select')
        const bottom = fields[fields.length - 1].getBoundingClientRect().bottom
        const fits = list.scrollTop > 0 && bottom <= list.getBoundingClientRect().bottom && list.scrollWidth <= list.clientWidth
        list.scrollTop = 0
        return fits
      })()`), "Last project reachable without sideways scrolling")

      // Hold one request, then send it with a missing project so the real server refuses it.
      await page.eval(`(() => {
        const send = WebSocket.prototype.send
        WebSocket.prototype.send = function(data) {
          const order = JSON.parse(data)
          if (order.order !== "inbox.priority") return send.call(this, data)
          WebSocket.prototype.send = send
          window.refusePriority = () => send.call(this, JSON.stringify({ ...order, project: "missing" }))
        }
      })()`)
      await choose(page, 0, 2)
      await page.waitFor(`${select(0)}.disabled && !${select(1)}.disabled && ${sheet}.innerText.includes("Saving")`)
      await close(page)
      await open(page, touch)
      await page.waitFor(`${select(0)}.disabled`)
      await page.eval("window.refusePriority()")
      await page.waitFor(`${sheet}.querySelector('[role=alert]') && !${select(0)}.disabled && ${select(0)}.value === "0"`)
      await choose(page, 0, 2)
      await choose(page, 1, 1)
      await page.waitFor(`${select(0)}.value === "2" && ${select(1)}.value === "1" &&
        !${select(0)}.disabled && !${select(1)}.disabled && !${sheet}.querySelector('[role=alert]')`)
      if (shots) await page.shot(shots + "/" + width + "-open.png")
      await page.reload()
      await open(page, touch)
      await page.waitFor(`${select(0)}?.value === "2" && ${select(1)}?.value === "1"`)
      await choose(page, 0, 0)
      await page.waitFor(`${select(0)}.value === "0" && !${select(0)}.disabled`)
      await page.reload()
      await open(page, touch)
      await page.waitFor(`${select(0)}?.value === "0" && ${select(1)}?.value === "1"`)
      await close(page)
      console.log(width + "px priority sheet, labels, focus, scrolling, refused save, retry, reload and reset passed.")
    })
  } finally {
    await app.close()
  }
}
