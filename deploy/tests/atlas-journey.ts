/** Move a party by sending the same task and quest documents as live Ichor. */
import assert from "node:assert/strict"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Atlas journey skipped (Chromium unavailable).")
  process.exit(0)
}
const project = "Lantern"
const run = (thread: string) => ({ started: Date.now() - 2000, server: "north", thread, model: "a/b", link: "" })
const live = await fakeLive({
  project: [god(project)],
  leader: [leader("Mara", project, { quest: "q1" })],
  quest: [quest(1, project, "working", { hero: "Mara", title: "Make search faster" })],
  task: [part(1, 1, "running", { run: run("build") }), part(1, 2, "waiting")],
})
try {
  await withPage({ chromeBin, viewport: "phone" }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
      localStorage.setItem("effects", JSON.stringify({ strength:"strong", offered:true }))` })
    await page.goto(live.url + "/#w/" + project)
    const party = "document.querySelector('.atlas-journey')"
    const distance = `parseFloat(getComputedStyle(${party}).offsetDistance)`
    const position = () => page.eval<number>(distance)
    await page.waitFor("!!document.querySelector('.atlas-focus')")
    assert.equal(await page.eval(`!!${party}`), true, "a working party must travel on the map")
    const count = `${party}.querySelectorAll('.atlas-traveler').length`
    assert.equal(await page.eval(count), 1, "one active builder draws one traveler")
    const label = "document.querySelector('.atlas-party-name')?.textContent"
    assert.equal(await page.eval(label), "Mara · #1")
    live.change("leader", "Mara", { name: "Vale" })
    await page.waitFor(`${label} === "Vale · #1"`, { label: "updated party label", timeout: 2200 })
    const tip = "document.querySelector('.atlas-party-detail')"
    const point = () => page.eval<{ x: number; y: number }>(`(() => {
      const r = ${party}.getBoundingClientRect()
      return {x: r.left + r.width / 2, y: r.top + r.height / 2}
    })()`)
    for (const width of [390, 360, 1440]) {
      await page.setViewport({ width, height: 844, mobile: width < 600 })
      await page.waitFor(`innerWidth === ${width}`)
      await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
      const center = await point()
      if (width < 600) await page.tap(center)
      else await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...center })
      await page.waitFor(`${tip}?.textContent.includes("Make search faster")`, { label: "quest details at " + width })
      assert.match(await page.eval<string>(`${tip}.textContent`), /Vale.*1 worker/)
      live.change("task", "t1-2", { state: "running", check: run("checking") })
      await page.waitFor(`${count} === 2 && ${tip}?.textContent.includes("2 workers")`, { label: "live worker count" })
      assert.ok(await page.eval(`${tip}.textContent.includes("Checker")`))
      assert.ok(await page.eval(`(() => {
        const { left, right, top, bottom } = ${tip}.getBoundingClientRect()
        const stage = document.querySelector(".atlas-stage").getBoundingClientRect()
        return left >= stage.left && right <= stage.right && top >= stage.top && bottom <= stage.bottom
      })()`))
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/party-" + width + ".png")
      if (width < 600) await page.tap(center)
      else {
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 })
        await page.waitFor(`!${tip}`)
        await page.press("Tab")
        await page.eval(`${party}.focus()`)
        await page.waitFor(`!!${tip}`, { label: "keyboard focus" })
        await page.press("Escape")
      }
      await page.waitFor(`!${tip}`, { label: "dismiss party details" })
      live.change("task", "t1-2", { state: "waiting" })
      await page.waitFor(`${count} === 1`)
    }
    await page.setViewport("phone")
    // Reload after the simulated check. Retries retain their furthest checkpoint until a fresh visit.
    await page.reload()
    await page.waitFor(`${party} && ${count} === 1`)
    console.log("Party details update on touch at 390 and 360, hover and keyboard at 1440")
    const start = await position()
    const x = `${party}.getBoundingClientRect().x`
    const startX = await page.eval<number>(x)
    await Bun.sleep(500)
    assert.equal(await position(), start, "work without new progress held its checkpoint")
    if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/journey.png")

    live.change("task", "t1-1", { state: "done" })
    await page.waitFor(`${party}.hasAttribute('data-walking') && ${distance} > ${start}`, { interval: 20, label: "walk on part completion" })
    await page.waitFor(`!${party}.hasAttribute('data-walking')`, { label: "stop at checkpoint" })
    const built = await position()
    assert.ok(built > start)
    assert.ok(Math.abs(await page.eval<number>(x) - startX) > 1, "party moved on its actual road")
    live.change("quest", "q1", { state: "paused", before: "working" })
    await page.waitFor(`${party}.dataset.state === 'paused'`)
    assert.equal(await position(), built)
    assert.equal(await page.eval(count), 0, "no workers while paused")
    assert.equal(await page.eval(`${party}.getAnimations({subtree:true}).length`), 0)
    live.change("task", "t1-1", { state: "running" })
    live.change("quest", "q1", { state: "working", round: 2 })
    await page.waitFor(`${party}.dataset.state === 'working'`)
    await Bun.sleep(400)
    assert.equal(await position(), built, "no backtracking on retries")
    live.change("quest", "q1", { state: "stuck" })
    await page.waitFor(`${party}.dataset.state === 'stuck'`)
    assert.equal(await position(), built, "blocked party stayed put")
    live.change("quest", "q1", { state: "judging", judge: run("angel") })
    await page.waitFor(`${party}.querySelector('[data-role="angel"]') && ${distance} > ${built}`)
    live.change("quest", "q1", { state: "delivered", ended: Date.now() })
    await page.waitFor(`${party}.dataset.state === 'delivered' && ${distance} === 84 && !${party}.hasAttribute('data-walking')`)
    const end = await position()
    assert.ok(end > built)
    await Bun.sleep(500)
    assert.equal(await position(), end)
    live.change("quest", "q1", { state: "working" })
    for (let n = 2; n <= 9; ++n) live.say("task", part(1, n, "running", { run: run("builder-" + n) }))
    await page.waitFor(`${party}.querySelector("b")?.textContent === "9" && ${count} === 6`, { label: "compact group, exact total" })
    assert.match(await page.eval<string>(`${party}.getAttribute("aria-label")`), /9 workers/)
    console.log("Large party shows six travelers and the exact total of nine workers")
    await page.eval('location.hash = "menu"')
    await page.waitFor('!!document.querySelector(".app[data-view=menu]")')
    assert.equal(await page.eval('!!document.querySelector(".wd-page, .atlas")'), false)
    await page.setViewport("desktop")
    await page.waitFor('!!document.querySelector(".app[data-view=menu] .wd-page")', { label: "All Gods beside the rail" })
    console.log("Party checkpoints on work, completion and delivery", start, built, end)
  })
} finally {
  live.close()
}
