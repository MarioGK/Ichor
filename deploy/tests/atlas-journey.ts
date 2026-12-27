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
    // Use the browser's native path length and the transformed button rect,
    // independent of the placement sampler. This also catches CSS translations.
    const footError = () => page.eval<number>(`(() => {
      const button = ${party}
      const map = button.closest(".atlas-heartland")
      const bounds = map.getBoundingClientRect()
      const scale = bounds.width / map.offsetWidth
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
      path.setAttribute("d", JSON.parse(button.style.offsetPath.slice(5, -1)))
      const foot = path.getPointAtLength(path.getTotalLength() * ${distance} / 100)
      const r = button.getBoundingClientRect()
      return Math.hypot(r.left + r.width / 2 - bounds.left - foot.x * scale,
        r.top + r.height * 42 / 52 - bounds.top - foot.y * scale)
    })()`)
    await page.waitFor("!!document.querySelector('.atlas-focus')")
    assert.equal(await page.eval(`!!${party}`), true, "a working party must travel on the map")
    // The Leader stays with the party, even while it waits for a worker.
    const companions = `${party}.querySelectorAll('.atlas-traveler:not([data-role="leader"])').length`
    const leaders = `${party}.querySelectorAll('.atlas-traveler[data-role="leader"]').length`
    assert.equal(await page.eval(leaders), 1, "the Leader stays with the active builder")
    assert.equal(await page.eval(companions), 1, "one active builder joins the Leader")
    assert.ok(await page.eval(`${party}.querySelector('[data-role="builder"]') !== null`))
    const label = "document.querySelector('.atlas-party-name')?.textContent"
    assert.equal(await page.eval(label), "Mara · #1")
    live.change("leader", "Mara", { name: "Vale" })
    await page.waitFor(`${label} === "Vale · #1"`, { label: "updated party label", timeout: 2200 })
    const tip = "document.querySelector('.atlas-party-detail')"
    const point = () => page.eval<{ x: number; y: number }>(`(() => {
      const r = ${party}.getBoundingClientRect()
      return {x: r.left + r.width / 2, y: r.top + r.height / 2}
    })()`)
    const resize = async (width: number, scale = 1) => {
      await page.setViewport({ width, height: 844, mobile: width < 600, scale })
      await page.waitFor(`innerWidth === ${width}`)
      await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
    }
    for (const width of [390, 360, 1440]) {
      await resize(width)
      assert.ok(await footError() < 1, "feet stay on the rendered path at " + width)
      const center = await point()
      const hit = await page.eval(`document.elementFromPoint(${center.x}, ${center.y})?.closest("button")?.className`)
      assert.equal(hit, "atlas-journey", "party center at " + width)
      if (width < 600) await page.tap(center)
      else await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...center })
      await page.waitFor(`${tip}?.textContent.includes("Make search faster")`, { label: "quest details at " + width })
      assert.match(await page.eval<string>(`${tip}.textContent`), /Vale.*1 worker/)
      live.change("task", "t1-2", { state: "running", check: run("checking") })
      await page.waitFor(`${companions} === 2 && ${tip}?.textContent.includes("2 workers")`, { label: "live worker count" })
      assert.ok(await page.eval(`${tip}.textContent.includes("Checker") && ${party}.querySelector('[data-role="checker"]') !== null`))
      assert.equal(await page.eval(leaders), 1)
      assert.ok(await page.eval(`(() => {
        const { left, right, top, bottom } = ${tip}.getBoundingClientRect()
        const stage = document.querySelector(".atlas-stage").getBoundingClientRect()
        return left >= stage.left && right <= stage.right && top >= stage.top && bottom <= stage.bottom
      })()`))
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/party-" + width + ".png")
      if (width < 600) {
        // The checker advances the party. Its old center can now hit a different control.
        await page.waitFor(`${party}.getAnimations().length === 0`, { label: "party settled at " + width })
        await page.tap(await point())
      } else {
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 })
        await page.waitFor(`!${tip}`)
        await page.press("Tab")
        await page.eval(`${party}.focus()`)
        await page.waitFor(`!!${tip}`, { label: "keyboard focus" })
        await page.press("Escape")
      }
      await page.waitFor(`!${tip}`, { label: "dismiss party details" })
      live.change("task", "t1-2", { state: "waiting" })
      await page.waitFor(`${party} && ${companions} === 1`, { label: "party back to one worker at " + width })
    }
    await page.setViewport("phone")
    // Reload after the simulated check. Retries retain their furthest checkpoint until a fresh visit.
    await page.reload()
    await page.waitFor(`${party} && ${companions} === 1`)
    console.log("Party details update on touch at 390 and 360, hover and keyboard at 1440")
    const start = await position()
    const origin = await point()
    await Bun.sleep(500)
    assert.equal(await position(), start, "work without new progress held its checkpoint")
    if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/journey.png")

    live.change("task", "t1-1", { state: "done" })
    await page.waitFor(`${party}.hasAttribute('data-walking') && ${distance} > ${start}`, { interval: 20, label: "walk on part completion" })
    assert.ok(await footError() < 1, "walking follows the rendered path")
    await page.waitFor(`!${party}.hasAttribute('data-walking')`, { label: "stop at checkpoint" })
    const built = await position()
    assert.ok(built > start)
    const next = await point()
    assert.ok(Math.hypot(next.x - origin.x, next.y - origin.y) > 1, "party moved on its actual road")
    // Every sprite, including those next to a transparent fort edge, must be tappable.
    const visibleTravelers = () => page.eval<number>(`[...${party}.querySelectorAll('.atlas-traveler')].filter(el => {
      const person = el.querySelector('i')
      if (!person || !person.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
      const box = el.getBoundingClientRect()
      return getComputedStyle(person).backgroundImage !== "none" &&
        ${party}.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
    }).length`)
    const waitingParty = async (state: string) => {
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/party-" + state + ".png")
      assert.equal(await visibleTravelers(), 1, state + " party keeps its Leader visible")
      assert.equal(await page.eval(leaders), 1)
      assert.equal(await page.eval(companions), 0)
      assert.doesNotMatch(await page.eval<string>(`${party}.getAttribute("aria-label")`), /[1-9]\d* workers?\b/, state + " has no active workers")
    }
    await waitingParty("idle")
    live.change("quest", "q1", { state: "paused", before: "working" })
    await page.waitFor(`${party}.dataset.state === 'paused'`)
    assert.equal(await position(), built)
    await waitingParty("paused")
    assert.equal(await page.eval(`${party}.getAnimations({subtree:true}).length`), 0)
    live.change("quest", "q1", { state: "planning", leader: run("replan") })
    await page.waitFor(`${party}.dataset.state === 'planning' && ${party}.getAttribute("aria-label").includes("1 worker")`)
    assert.equal(await page.eval(leaders), 1, "the planning Leader is counted exactly once")
    assert.equal(await page.eval(companions), 0)
    assert.equal(await position(), built)
    live.change("task", "t1-1", { state: "running" })
    live.change("quest", "q1", { state: "working", round: 2 })
    await page.waitFor(`${party}.dataset.state === 'working'`)
    await Bun.sleep(400)
    assert.equal(await position(), built, "no backtracking on retries")
    for (let n = 2; n <= 6; ++n) {
      live.say("task", part(1, n, "running", { run: run("builder-" + n) }))
      await page.waitFor(`${companions} === ${n} && ${party}.getAttribute("aria-label").includes("${n} workers")`, { label: n + " active builders" })
    }
    const rows = await page.eval<string[]>(`(async () => {
      const styles = [...${party}.querySelectorAll('[data-role="builder"] i')].map(el => getComputedStyle(el))
      await Promise.all([...new Set(styles.map(style => style.backgroundImage))].map(async background => {
        const image = new Image()
        image.src = background.slice(5, -2)
        await image.decode()
      }))
      return styles.map(style => style.backgroundPositionY)
    })()`)
    assert.equal(await page.eval(leaders), 1)
    assert.equal(new Set(rows).size, 6, "six builders have distinct character art")
    assert.equal(await position(), built, "new workers keep their party's checkpoint")
    assert.equal(await page.eval(`!!${party}.querySelector("b")`), false, "a party of six needs no overflow badge")
    for (const width of [360, 390]) {
      await resize(width, 3)
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/party-six-" + width + ".png")
      assert.equal(await visibleTravelers(), 7, "all six builders and the Leader are tappable at " + width)
    }
    for (let n = 7; n <= 9; ++n) live.say("task", part(1, n, "running", { run: run("builder-" + n) }))
    await page.waitFor(`${party}.querySelector("b")?.textContent === "9" && ${companions} === 6`, { label: "compact group, exact total" })
    assert.match(await page.eval<string>(`${party}.getAttribute("aria-label")`), /9 workers/)
    assert.equal(await page.eval(leaders), 1)
    await page.tap(await point())
    await page.waitFor(`${tip}?.textContent.includes("9 workers")`, { label: "inspect a large party" })
    if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/party-nine.png")
    await page.tap(await point())
    await page.waitFor(`!${tip}`)
    console.log("Six distinct builder rows", rows.join(", "), "and a Leader alongside six of nine workers")
    live.change("quest", "q1", { state: "stuck" })
    await page.waitFor(`${party}.dataset.state === 'stuck'`)
    assert.equal(await position(), built, "blocked party stayed put")
    await waitingParty("blocked")
    live.change("quest", "q1", { state: "judging", judge: run("angel") })
    await page.waitFor(`${party}.querySelector('[data-role="angel"]') && ${distance} > ${built}`)
    live.change("quest", "q1", { state: "delivered", ended: Date.now() })
    await page.waitFor(`${party}.dataset.state === 'delivered' && ${party}.dataset.checkpoint === '1' && Math.abs(${distance} - Number(${party}.dataset.slot)) < .001 && !${party}.hasAttribute('data-walking')`)
    assert.ok(await footError() < 1, "delivered at a safe gate approach")
    const end = await position()
    assert.ok(end > built)
    await Bun.sleep(500)
    assert.equal(await position(), end)
    await waitingParty("delivered")
    console.log("Idle, paused, blocked and delivered parties keep a visible Leader with no active workers")
    await page.eval('location.hash = "menu"')
    await page.waitFor('!!document.querySelector(".app[data-view=menu]")')
    assert.equal(await page.eval('!!document.querySelector(".wd-page, .atlas")'), false)
    await page.setViewport("desktop")
    await page.waitFor('!!document.querySelector(".app[data-view=menu] .wd-page")', { label: "All Gods beside the rail" })
    console.log("Party checkpoints on work, completion and delivery", start, built, end)

    // Even with the same fixture in memory, a guest opening a saved link gets no party labels.
    live.quietly("user", "me", { role: "guest" })
    await page.setViewport("phone")
    await page.eval(`location.hash = "w/${project}"`)
    await page.reload()
    await page.waitFor('!!document.querySelector(".app[data-view=chat] main")')
    assert.equal(await page.eval('!!document.querySelector(".atlas-map, .atlas-journey")'), false)
    assert.equal(await page.eval('document.body.innerHTML.includes("Make search faster")'), false)
    console.log("Guest workspace link shows no map or party title")
  })
} finally {
  live.close()
}
