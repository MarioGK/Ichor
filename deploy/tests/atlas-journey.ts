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
const live = await fakeLive({
  project: [god(project)],
  leader: [leader("Mara", project, { quest: "q1" })],
  quest: [quest(1, project, "working", { hero: "Mara" })],
  task: [part(1, 1, "running"), part(1, 2, "waiting")],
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
    const label = "document.querySelector('.atlas-party-name')?.textContent"
    assert.equal(await page.eval(label), "Mara · #1")
    live.change("leader", "Mara", { name: "Vale" })
    await page.waitFor(`${label} === "Vale · #1"`, { label: "updated party label", timeout: 2200 })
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
    assert.equal(await page.eval(`${party}.getAnimations({subtree:true}).length`), 0)
    live.change("task", "t1-1", { state: "running" })
    live.change("quest", "q1", { state: "working", round: 2 })
    await page.waitFor(`${party}.dataset.state === 'working'`)
    await Bun.sleep(400)
    assert.equal(await position(), built, "no backtracking on retries")
    live.change("quest", "q1", { state: "stuck" })
    await page.waitFor(`${party}.dataset.state === 'stuck'`)
    assert.equal(await position(), built, "blocked party stayed put")
    live.change("quest", "q1", { state: "judging" })
    await page.waitFor(`${party}.querySelector('[data-role="angel"]') && ${distance} > ${built}`)
    live.change("quest", "q1", { state: "delivered", ended: Date.now() })
    await page.waitFor(`${party}.dataset.state === 'delivered' && ${distance} === 84 && !${party}.hasAttribute('data-walking')`)
    const end = await position()
    assert.ok(end > built)
    await Bun.sleep(500)
    assert.equal(await position(), end)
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
