/** Walk individual crew members and Angels along outbound, review, repair, and home legs. */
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
    // Use the browser's native path length and transformed rects, independent of the
    // placement sampler. Check both the quest button anchor and every traveler's feet.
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
    const memberFootErrors = () => page.eval<{ role: string; pct: number; err: number }[]>(`(() => {
      const button = ${party}
      const map = button.closest(".atlas-heartland")
      const bounds = map.getBoundingClientRect()
      const scale = bounds.width / map.offsetWidth
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
      path.setAttribute("d", JSON.parse(button.style.offsetPath.slice(5, -1)))
      const total = path.getTotalLength()
      return [...button.querySelectorAll(":scope > .atlas-traveler")].map(el => {
        const pct = Number(el.dataset.foot)
        const expected = path.getPointAtLength(total * pct / 100)
        const r = el.getBoundingClientRect()
        const err = Math.hypot(
          r.left + r.width / 2 - bounds.left - expected.x * scale,
          r.bottom - bounds.top - expected.y * scale,
        )
        return { role: el.dataset.role || "", pct, err }
      })
    })()`)
    const assertAllFeet = async (where: string) => {
      const btnErr = await footError()
      assert.ok(btnErr < 1.5, `quest target feet drift ${btnErr.toFixed(2)}px at ${where}`)
      const members = await memberFootErrors()
      assert.ok(members.length > 0, `expected visible travelers at ${where}`)
      assert.equal(new Set(members.map(m => m.pct)).size, members.length, `distinct road positions at ${where}`)
      for (const m of members) {
        assert.ok(Number.isFinite(m.pct), `missing data-foot for ${m.role} at ${where}`)
        assert.ok(m.err < 1.5, `${m.role} feet drift ${m.err.toFixed(2)}px at ${where}`)
      }
    }

    await page.waitFor("!!document.querySelector('.atlas-focus')")
    assert.equal(await page.eval(`!!${party}`), true, "a working party must travel on the map")
    assert.equal(await page.eval(`${party}.dataset.quest`), "q1", "journey button exposes data-quest")
    assert.equal(await page.eval(`${party}.dataset.leg`), "outbound", "initial leg is outbound")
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
      await assertAllFeet("outbound " + width)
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
      await assertAllFeet("checker joined " + width)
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
    // Reload after reconnect/refresh. Party keeps valid road position and exact count.
    await page.reload()
    await page.waitFor(`${party} && ${companions} === 1`)
    assert.equal(await page.eval(`${party}.dataset.leg`), "outbound")
    await assertAllFeet("after reconnect")
    console.log("Party details update on touch at 390 and 360, hover and keyboard at 1440")
    const start = await position()
    const origin = await point()
    await Bun.sleep(500)
    assert.equal(await position(), start, "work without new progress held its checkpoint")
    if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/journey.png")

    live.change("task", "t1-1", { state: "done" })
    // Hold a real intermediate frame while another live update renders the same checkpoint.
    await page.waitFor(`(() => {
      const button = ${party}
      const walk = button.getAnimations().find(a => a.transitionProperty === "offset-distance")
      if (!walk || !button.hasAttribute("data-walking") || !(${distance} > ${start} && ${distance} < Number(button.dataset.slot))) return false
      walk.pause()
      return true
    })()`, { interval: 20, label: "walk on part completion" })
    live.change("quest", "q1", { title: "Make search faster again" })
    await page.waitFor(`${party}.ariaLabel.includes("Make search faster again")`)
    assert.ok(await page.eval(`${party}.hasAttribute("data-walking") && ${distance} < Number(${party}.dataset.slot)`),
      "a live title update must not snap the party to its destination")
    assert.ok(await footError() < 1.5, "walking quest target follows the rendered path mid-walk")
    const midMembers = await memberFootErrors()
    for (const m of midMembers) {
      assert.ok(m.err < 2.5, `mid-walk ${m.role} feet drift ${m.err.toFixed(2)}px`)
    }
    await page.eval(`${party}.getAnimations().find(a => a.transitionProperty === "offset-distance").play()`)
    await page.waitFor(`!${party}.hasAttribute('data-walking')`, { label: "stop at checkpoint" })
    await assertAllFeet("settled after walk")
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
    const waitingParty = async (state: string, role = "leader") => {
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/party-" + state + ".png")
      assert.equal(await visibleTravelers(), 1, state + " party keeps its lead visible")
      assert.equal(await page.eval(`${party}.querySelectorAll('.atlas-traveler[data-role="${role}"]').length`), 1)
      assert.equal(await page.eval(`${party}.querySelectorAll('.atlas-traveler:not([data-role="${role}"])').length`), 0)
      assert.doesNotMatch(await page.eval<string>(`${party}.getAttribute("aria-label")`), /[1-9]\d* workers?\b/, state + " has no active workers")
    }
    // A status change can reflow the gates. The checkpoint stays fixed even
    // when the corresponding safe spot on the redrawn road changes.
    const checkpoint = () => page.eval<string>(`${party}.dataset.checkpoint`)
    const heldAt = async (expected: string, state: string) => {
      assert.equal(await checkpoint(), expected, state + " retained its checkpoint")
      assert.equal(await page.eval(`${party}.hasAttribute("data-walking")`), false)
      const stopped = await position()
      await assertAllFeet(state)
      await Bun.sleep(400)
      assert.equal(await position(), stopped, state + " stayed put after reflow")
    }
    const builtCheckpoint = await checkpoint()
    assert.equal(Number(builtCheckpoint), .45 / .78, "one of two parts complete")
    await waitingParty("idle")
    live.change("quest", "q1", { state: "paused", before: "working" })
    await page.waitFor(`${party}.dataset.state === 'paused' && ${party}.hasAttribute('data-held')`)
    await heldAt(builtCheckpoint, "paused")
    await waitingParty("paused")
    assert.equal(await page.eval(`${party}.getAnimations({subtree:true}).length`), 0)
    live.change("quest", "q1", { state: "planning", leader: run("replan") })
    await page.waitFor(`${party}.dataset.state === 'planning' && ${party}.getAttribute("aria-label").includes("1 worker")`)
    assert.equal(await page.eval(leaders), 1, "the planning Leader is counted exactly once")
    assert.equal(await page.eval(companions), 0)
    await heldAt(builtCheckpoint, "planning")
    live.change("task", "t1-1", { state: "running" })
    live.change("quest", "q1", { state: "working" })
    await page.waitFor(`${party}.dataset.state === 'working'`)
    await heldAt(builtCheckpoint, "retry")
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
    assert.equal(await page.eval(`!!${party}.querySelector("b")`), false, "a party of six needs no overflow badge")
    for (const width of [360, 390]) {
      await resize(width, 3)
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/party-six-" + width + ".png")
      await assertAllFeet("six builders " + width)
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
    const beforeBlock = await checkpoint()
    live.change("quest", "q1", { state: "stuck" })
    await page.waitFor(`${party}.dataset.state === 'stuck' && ${party}.hasAttribute('data-held')`)
    await heldAt(beforeBlock, "blocked")
    await waitingParty("blocked")

    // Complete build tasks and enter Angel review at the Cathedral.
    for (let n = 1; n <= 9; ++n) live.change("task", `t1-${n}`, { state: "done" })
    live.change("quest", "q1", { state: "judging", judge: run("angel") })
    await page.waitFor(`${party}.dataset.leg === 'review' && !!${party}.querySelector('[data-role="angel"]')`, { label: "review leg at Cathedral" })
    await assertAllFeet("review leg")

    // Failed review returns work to the party on the repair leg.
    live.change("quest", "q1", {
      state: "working", round: 2, judge: undefined,
      events: [{ what: "back", at: Date.now(), n: 1, cause: "fault" }],
    })
    live.change("task", "t1-1", { state: "running", run: run("repair-1") })
    await page.waitFor(`${party}.dataset.leg === 'repair'`, { label: "repair leg after failed review" })
    await assertAllFeet("repair leg")

    // Renewed review followed by unconfirmed return held short of arrival.
    live.change("task", "t1-1", { state: "done" })
    live.change("quest", "q1", { state: "judging", judge: run("angel-2") })
    await page.waitFor(`${party}.dataset.leg === 'review'`, { label: "renewed review" })
    live.change("quest", "q1", { state: "push?" })
    const overflow = "document.querySelector('.atlas-overflow-toggle')"
    await page.waitFor(`${party}?.dataset.state === 'push?' || !!${overflow}`, { label: "release approval" })
    if (!await page.eval(`!!${party}`)) {
      await page.eval(`${overflow}.click()`)
      const item = `document.querySelector('.atlas-overflow-item[data-party="q1"]')`
      await page.waitFor(`${item}?.querySelector(".atlas-overflow-pct").innerText === "88%"`)
      assert.equal(await page.eval(`${item}.getAttribute("href")`), "#w/Lantern/quest/q1")
      assert.ok(await page.eval(`${item}.getBoundingClientRect().height >= 44`))
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/party-approval-overflow.png")
      console.log("Release approval in the phone party list", await page.eval(`${item}.ariaLabel`))
      await page.press("Escape")
      await resize(1440)
    }
    await page.waitFor(`${party}?.dataset.leg === 'home' && ${party}.hasAttribute('data-held') && !${party}.hasAttribute('data-confirmed')`, { label: "unconfirmed home leg" })
    assert.equal(await page.eval(`${party}.querySelector(':scope > .atlas-traveler')?.dataset.role`), "angel", "Angel leads delivery home")
    assert.ok(await page.eval(`Number(${party}.dataset.checkpoint) < 1`), "unconfirmed return holds short of arrival")
    await assertAllFeet("unconfirmed home leg")

    // Confirmed delivery arrives at the Citadel.
    live.change("quest", "q1", { state: "delivered", ended: Date.now() })
    await page.waitFor(`${party}.dataset.state === 'delivered' && ${party}.dataset.leg === 'home' && ${party}.hasAttribute('data-confirmed') && ${party}.dataset.checkpoint === '1' && !${party}.hasAttribute('data-walking')`, { label: "confirmed Citadel arrival" })
    await assertAllFeet("delivered at Citadel")
    const end = await position()
    await Bun.sleep(500)
    assert.equal(await position(), end)
    await waitingParty("delivered", "angel")
    console.log("Outbound, review, repair, unconfirmed hold, and confirmed Angel arrival verified")

    // Reduced motion disables journey transitions and traveler animations.
    await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
    await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
    assert.equal(await page.eval(`${party}.getAnimations({subtree:true}).length`), 0, "reduced motion keeps journey still")
    await page.cdp("Emulation.setEmulatedMedia", { features: [] })

    await resize(390, 3)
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
