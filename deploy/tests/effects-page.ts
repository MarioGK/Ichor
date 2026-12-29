/**
 * The page "Effects" in a real browser, against a made-up Ichor.
 * - What the list says about where a moment plays is true for the code: no moment is said to play that nothing starts, none is forgotten.
 * - A tap plays every moment, every answer and everything that moves. Playing them here does not count as met.
 * - With "reduce motion" the page says so and nothing moves; "Show effects anyway" brings all of it back in Ichor alone, also after loading again.
 * - 360, 390 and 1440 px: nothing scrolls sideways, targets are 44 px high, the stage stays in sight. `SHOTS=folder` keeps pictures.
 */
import { MOMENT_FACTS, MOTION_FACTS } from "../../src/web/effects/catalogue.ts"
import { MOMENTS, MOVE_FEELS } from "../../src/web/effects/types.ts"
import { existsSync } from "node:fs"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"
import { freePort } from "../side.ts"

// Proof checkouts without a lockfile skip dependency setup. The browser bundle
// needs local packages even when Bun can load the test itself from its cache.
const root = `${import.meta.dir}/../..`
if (process.env.ICHOR_PROOF && !existsSync(`${root}/node_modules`)) {
  const setup = Bun.spawnSync([process.execPath, "install", "--no-save", "--ignore-scripts"], { cwd: root, stdout: "inherit", stderr: "inherit" })
  if (!setup.success) throw new Error("Could not prepare the browser proof dependencies")
}
const { happenedToday } = await import("../../src/web/game/effects-page.tsx")

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }

// --- The list and the code say the same ---
const web = `${import.meta.dir}/../../src/web`
let code = ""
for await (const f of new Bun.Glob("**/*.{ts,tsx}").scan(web)) if (!f.startsWith("effects/") && f !== "effects.tsx") code += await Bun.file(`${web}/${f}`).text()
// Every change is looked at in one place; only "live" is chosen by the stage, on the page of the quest itself.
const changes = await Bun.file(`${web}/effects/happened.ts`).text()
const stage = await Bun.file(`${web}/effects/stage.ts`).text()
need(!/(emitMoment|triggerMoment)\(\{/.test(code), "A page starts a moment by itself. Moments are started in effects/happened.ts, so that each plays once.")
for (const m of MOMENTS) {
  const starts = m.name === "live" ? stage : changes
  const plays = new RegExp(`name: [^}\n]*"${m.name}"`).test(starts), said = !!MOMENT_FACTS[m.name].where
  need(plays === said, plays ? `"${m.name}" plays, but the list says that no page plays it.` : `"${m.name}" is said to play ${MOMENT_FACTS[m.name].where}, but nothing starts it.`)
}

// --- "Show effects anyway" holds for every style sheet and every script ---
for await (const f of new Bun.Glob("**/*.css").scan(web)) {
  const text = await Bun.file(`${web}/${f}`).text()
  for (const m of text.matchAll(/@media[^{]*prefers-reduced-motion:\s*reduce[^{]*\{\s*(.{0,60})/g))
    need(m[1]!.startsWith(':root:not([data-motion="anyway"])'), `src/web/${f} has a rule for less motion that forgets "Show effects anyway". Put its rules inside :root:not([data-motion="anyway"]) { … }.`)
}
need(!/matchMedia\([^)]*prefers-reduced-motion/.test(code), "A page asks the device about motion by itself. Use reducedMotion() of effects/prefs.ts.")

const noon = new Date(2026, 11, 25, 12).getTime()
const counted = happenedToday([{ events: [{ at: noon - 60e3, what: "delivered" }, { at: noon - 86400e3, what: "delivered" }, { at: noon - 5, what: "done", n: 1 }] }, {}], noon)
need(counted.delivered === 1 && counted.done === 1, `Yesterday is counted as today: ${JSON.stringify(counted)}`)

if (!findChromium()) { console.log("Effects page: no browser here, only the list was checked."); process.exit(0) }

const port = await freePort(), shots = process.env.SHOTS
const day = new Date().setHours(0, 0, 0, 0), now = Math.max(day + 10, Date.now() - 1000)
const quest = { id: "q1", n: 1, project: "Lantern", title: "Lamps", goal: "Lamps", state: "delivered", round: 1, at: now, ended: now, files: [], events: [{ at: now, what: "posted" }, { at: now, what: "done", n: 1 }, { at: now, what: "done", n: 2 }, { at: now, what: "delivered" }] }
const ichor = await startIchor({
  docs: [
    { kind: "project", id: "Lantern", doc: { id: "Lantern", name: "Lantern", url: "git@github.com:a/b.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } } },
    { kind: "quest", id: "q1", doc: quest },
  ],
  env: { ICHOR_PORT: `${port}`, ICHOR_ORIGIN: `http://127.0.0.1:${port}`, ICHOR_TEST: "1" },
})
const sizes = [[360, 640], [390, 664], [390, 844], [1440, 900]] as const
const size = (page: Page, [width, height]: readonly [number, number]) => page.setViewport({ width, height, scale: width < 1000 ? 2 : 1, mobile: width < 1000, touch: width < 1000 })
const motion = (page: Page, value: "reduce" | "no-preference") => page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value }] })
const ready = (page: Page) => page.waitFor(`!!document.querySelector(".fx-lists")`, { label: "the page Effects" })
const press = (page: Page, words: string) => page.eval(`(() => { const b = [...document.querySelectorAll(".fx-page button, .st-main button, .st-main a")].find(b => b.textContent.trim() === ${JSON.stringify(words)}); if (!b) throw new Error("no button ${words}"); b.click() })()`)
const sections = { moments: "Moments", taps: "Answers to a tap", motion: "What moves on the pages" }
const section = (key: keyof typeof sections) =>
  `[...document.querySelectorAll(".fx-lists h2")].find(h => h.textContent.trim() === ${JSON.stringify(sections[key])}).closest("section")`
const playing = (page: Page) => page.eval<number>(`document.getAnimations().filter(a => a.playState === "running" && a.effect?.target?.closest?.(".fx-look")).length`)

async function sized(page: Page, name: string, which: readonly (readonly [number, number])[] = sizes) {
  for (const s of which) {
    await size(page, s)
    await Bun.sleep(150)
    const x = await page.eval<{ wide: number; small: string[]; cut: string[] }>(`(() => {
      const root = document.querySelector(".page"), all = [...root.querySelectorAll("button, a, summary, label.switch")].filter(e => e.getClientRects().length)
      return { wide: Math.max(document.documentElement.scrollWidth - innerWidth, root.scrollWidth - root.clientWidth),
        small: innerWidth < 1000 ? all.filter(e => e.getBoundingClientRect().height < 43.5).map(e => e.textContent) : [],
        cut: all.filter(e => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "inline").map(e => e.textContent) }
    })()`)
    // The same rule as in deploy/phone.ts: scrolled to, each target is in sight and nothing lies over it.
    const covered = await page.eval<string[]>(`(() => {
      const root = document.querySelector(".page"), bar = document.querySelector(".tabbar")?.getBoundingClientRect(), end = bar?.height ? bar.top : innerHeight
      const bad = [...root.querySelectorAll("button, a, summary, label.switch")].filter(e => e.getClientRects().length).filter(e => {
        e.scrollIntoView({ block: "center" })
        const r = e.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        return r.top < 0 || r.bottom > end + 1.5 || !hit || !(e === hit || e.contains(hit) || hit.contains(e))
      }).map(e => e.textContent.slice(0, 40))
      root.scrollTo(0, 0)
      return bad
    })()`)
    need(!covered.length, `${name} covers targets at ${s[0]} px: ${covered}`)
    need(x.wide <= 0, `${name} scrolls sideways at ${s[0]} px.`)
    need(!x.small.length, `${name} has small targets at ${s[0]} px: ${x.small}`)
    need(!x.cut.length, `${name} cuts words off at ${s[0]} px: ${x.cut}`)
    if (shots) await page.shot(`${shots}/${name}-${s[0]}x${s[1]}.png`)
  }
  await size(page, sizes[2])
}

try {
  await withPage({}, async page => {
    // On a full server a page takes long to open. That is not a fault of the page.
    const wait = page.waitFor.bind(page)
    page.waitFor = (x, o) => wait(x, { timeout: 40_000, ...o })
    await size(page, sizes[2])
    await motion(page, "no-preference")
    await ichor.signIn(page, "settings/look")
    await page.waitFor(`!!document.querySelector(".st-main")`, { label: "settings" })
    need(!await page.eval(`!!document.querySelector(".fx-notice")`), "It speaks of less motion although nobody asked for it.")
    await press(page, "See and play all effects")
    await ready(page)
    await sized(page, "effects")

    // The stage stays in sight at the end of the list.
    await page.eval(`document.querySelector(".page").scrollTo(0, 1500)`)
    await Bun.sleep(100)
    const top = await page.eval<[number, number]>(`(() => { const r = document.querySelector(".sample-plate").getBoundingClientRect(); return [r.top, r.bottom] })()`)
    need(top[0] > 0 && top[1] < 420, `The stage scrolls away: ${top}`)
    await page.eval(`document.querySelector(".page").scrollTo(0, 0)`)

    const words = await page.eval<string>(`document.querySelector(".fx-lists").innerText`)
    need(words.includes("Today you met 0 of 15, 0 times in all. 4 things happened in your quests."), `The numbers of today are wrong: ${words.slice(0, 120)}`)
    need(/Delivered[\s\S]{0,120}Ichor was closed, or did not count yet\s+0 of 1/.test(words), "Delivered does not say 0 of 1.")

    // Every moment draws something, and none of this counts as met.
    for (const m of MOMENTS) {
      await press1(page, "moments", m.name, MOMENTS.findIndex(x => x.name === m.name))
      const drawn = await page.waitFor<string>(`(() => { const e = document.querySelector("#effect"), c = e?.querySelector("canvas"); if (!c?.width) return; const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; for (let i = 3; i < d.length; i += 4) if (d[i] > 20) return e.dataset.name })()`, { label: `${m.name} to be drawn` })
      need(drawn === m.name, `${m.name} plays ${drawn}.`)
      if (shots && ["delivered", "healed"].includes(m.name)) { await Bun.sleep(700); await page.shot(`${shots}/plays-${m.name}.png`) }
    }
    for (let i = 0; i < MOVE_FEELS.length; i++) {
      const res = await page.eval<{ seen: boolean; overlays: number; maxMs: number; maxDelay: number; gold: boolean; startedInMs: number }>(`(() => {
        const b = ${section("taps")}.querySelectorAll(".fx-row")[${i}]
        b.scrollIntoView({ block: "center" })
        const t0 = performance.now()
        b.click()
        const overlays = [...document.querySelectorAll(".tap-answer")]
        const anims = [...overlays.flatMap(n => n.getAnimations({ subtree: true })), ...[b, ...b.querySelectorAll("b")].flatMap(e => e.getAnimations())]
        const maxMs = anims.reduce((m, a) => Math.max(m, Number(a.effect?.getTiming().duration) || 0), 0)
        const maxDelay = anims.reduce((m, a) => Math.max(m, Number(a.effect?.getTiming().delay) || 0), 0)
        const gold = overlays.some(n => {
          const inner = n.querySelector("i")
          if (!inner) return false
          const cs = getComputedStyle(inner)
          return [cs.borderTopColor, cs.backgroundColor].some(c => c.includes("255, 207, 132"))
        })
        return { seen: overlays.length > 0 || anims.length > 0, overlays: overlays.length, maxMs, maxDelay, gold, startedInMs: performance.now() - t0 }
      })()`)
      need(res.seen, `${MOVE_FEELS[i]} is not to be seen.`)
      need(res.overlays <= 1, `${MOVE_FEELS[i]} left competing tap overlays: ${res.overlays}`)
      need(res.startedInMs <= 100, `${MOVE_FEELS[i]} took too long to answer: ${res.startedInMs} ms`)
      need(res.maxDelay === 0, `${MOVE_FEELS[i]} delayed its feedback by ${res.maxDelay} ms`)
      need(res.maxMs <= 240, `${MOVE_FEELS[i]} exceeded 240 ms ceiling: ${res.maxMs} ms`)
      need(!res.gold, `${MOVE_FEELS[i]} used gold for a regular interaction answer.`)
      await Bun.sleep(120)
    }

    // Rapid interaction taps never stack competing overlays or repeated shakes.
    const openIdx = MOVE_FEELS.indexOf("open"), closeIdx = MOVE_FEELS.indexOf("close"), armIdx = MOVE_FEELS.indexOf("arm")
    const rapid = await page.eval<{ overlays: number; armAnims: number }>(`(() => {
      const rows = ${section("taps")}.querySelectorAll(".fx-row")
      rows[${openIdx}].click()
      rows[${closeIdx}].click()
      const overlays = document.querySelectorAll(".tap-answer").length
      rows[${armIdx}].click()
      rows[${armIdx}].click()
      const armAnims = rows[${armIdx}].getAnimations().length
      return { overlays, armAnims }
    })()`)
    need(rapid.overlays <= 1, `Rapid taps stacked ${rapid.overlays} competing overlays.`)
    need(rapid.armAnims <= 1, `Repeated arm taps stacked ${rapid.armAnims} animations.`)
    await Bun.sleep(220)

    for (let i = 0; i < MOTION_FACTS.length; i++) {
      const f = MOTION_FACTS[i]!
      if (f.look === "count") {
        const before = await page.eval<string>(`${section("motion")}.querySelectorAll(".fx-look")[${i}].innerText`)
        await press1(page, "motion", f.look, i)
        await page.waitFor(`${section("motion")}.querySelectorAll(".fx-look")[${i}].innerText !== ${JSON.stringify(before)}`, { label: "the count" })
        continue
      }
      need(await playing(page) === 0 || i > 0, "Something moves before it is tapped.")
      await press1(page, "motion", f.look, i)
      await page.waitFor(`document.getAnimations().some(a => a.playState === "running" && a.effect?.target?.closest?.(".fx-row[data-on]"))`, { label: `${f.look} to move` })
      passed++
    }
    need(await page.eval(`window.__ichorEffects.met().moments.delivered === undefined && Object.keys(window.__ichorEffects.met().moments).length === 0`), "Playing them on this page counts as met.")

    // Foreground competition: non-still #effect pauses competing live pulses and resumes cleanly afterwards.
    await press1(page, "motion", "pulse", 0)
    await page.waitFor(`getComputedStyle(document.querySelector(".fx-look[data-on] .gk-live-pulse")).animationPlayState === "running"`, { label: "pulse running before foreground effect" })
    const fg = await page.eval<{ pausedDuring: string; resumedAfter: string }>(`(() => {
      const pulse = document.querySelector(".fx-look[data-on] .gk-live-pulse")
      const box = document.createElement("div")
      box.id = "effect"
      box.dataset.name = "delivered"
      document.documentElement.append(box)
      const pausedDuring = getComputedStyle(pulse).animationPlayState
      box.remove()
      const resumedAfter = getComputedStyle(pulse).animationPlayState
      return { pausedDuring, resumedAfter }
    })()`)
    need(fg.pausedDuring === "paused", `Competing pulse did not pause during foreground effect: ${fg.pausedDuring}`)
    need(fg.resumedAfter === "running", `Competing pulse did not resume after foreground effect: ${fg.resumedAfter}`)

    // Strength "None" keeps previews and interaction overlays still; "Strong" restores them.
    await press(page, "None")
    await Bun.sleep(100)
    const quietNone = await page.eval<{ overlays: number; running: number }>(`(() => {
      const send = ${section("taps")}.querySelectorAll(".fx-row")[${MOVE_FEELS.indexOf("send")}]
      send.click()
      const pulse = ${section("motion")}.querySelectorAll(".fx-row")[0]
      pulse.click()
      return { overlays: document.querySelectorAll(".tap-answer").length, running: document.getAnimations().filter(a => a.playState === "running" && a.effect?.target?.closest?.(".fx-look")).length }
    })()`)
    need(quietNone.overlays === 0, `Strength None showed ${quietNone.overlays} tap overlays.`)
    need(quietNone.running === 0, `Strength None showed ${quietNone.running} moving previews.`)
    await press(page, "Strong")
    await Bun.sleep(100)

    await page.eval(`document.querySelector(".fx-lists summary").click()`)
    await page.waitFor(`document.querySelectorAll(".fx-grow img").length === 27`, { label: "the pictures" })
    await sized(page, "pictures", [sizes[0], sizes[3]])

    // --- Less motion: said, and only the tap changes it ---
    await motion(page, "reduce")
    await page.reload()
    await ready(page)
    const says = await page.eval<string>(`document.querySelector(".fx-notice")?.innerText ?? ""`)
    need(says.includes("asks for less motion, so nothing moves in Ichor") && says.includes("You miss") && says.includes("Only in Ichor"), `It does not say why nothing moves: ${says}`)
    await sized(page, "less-motion")
    await press1(page, "motion", "pulse", 0)
    await Bun.sleep(200)
    need(await playing(page) === 0, "Something moves although less motion is asked for.")
    const tapOpen = () => page.eval<number>(`(() => {
      const row = ${section("taps")}.querySelectorAll(".fx-row")[${openIdx}]
      row.scrollIntoView({ block: "center" })
      row.click()
      return document.querySelectorAll(".tap-answer").length
    })()`)
    need(await tapOpen() === 0, "Tap answer moved although reduced motion is active.")
    await press1(page, "moments", "delivered", 7)
    need(await page.waitFor(`document.querySelector("#effect")?.dataset.still === "true"`, { label: "a still picture" }), "Delivered moves.")

    await press(page, "Show effects anyway")
    await page.waitFor(`document.querySelector("#effect") && !document.querySelector("#effect").dataset.still`, { label: "Delivered to play after the tap" })
    need(await page.eval(`document.documentElement.dataset.motion`) === "anyway", "The style sheets do not hear of it.")
    await Bun.sleep(100) // Repeated answers of the same kind coalesce within 75 ms.
    need(await tapOpen() === 1, "Tap answer did not play after 'Show effects anyway'.")
    // Observe the exact pulse before tapping. It must replace the automatic
    // Delivered preview, even when that preview would outlast the pulse.
    await page.eval(`document.addEventListener("animationstart", function pulseStarted(event) {
      const pulse = event.target
      if (!pulse.matches(".fx-row[data-on] .fx-look[data-on] .gk-live-pulse")) return
      if (!pulse.getAnimations().some(a => a.playState === "running")) return
      window.pulseStarted = true
      document.removeEventListener("animationstart", pulseStarted)
    })`)
    await press1(page, "motion", "pulse", 0)
    need(!await page.eval(`!!document.querySelector("#effect")`), "The automatic Delivered preview still blocks the selected pulse.")
    await page.waitFor(`window.pulseStarted === true`, { label: "the pulse after the tap" })
    await sized(page, "anyway", [sizes[0]])
    await page.reload()
    await ready(page)
    need((await page.eval<string>(`document.querySelector(".fx-notice").innerText`)).includes("Effects show in Ichor."), "The choice is forgotten after loading again.")
    await page.eval(`location.hash = "settings/look"`)
    await page.waitFor(`document.querySelector(".st-main .fx-notice button")?.textContent.startsWith("Follow my ")`, { label: "the same choice in the settings" })
    await page.eval(`document.querySelector(".st-main .fx-notice button").click()`)
    await page.waitFor(`document.documentElement.dataset.motion === undefined && document.querySelector(".fx-notice").innerText.includes("so nothing moves")`, { label: "following the device again" })
    if (shots) await page.shot(`${shots}/settings-390.png`)
  })
  console.log(`Effects page: ${passed} checks passed.`)
} finally { await ichor.close() }

/** Taps row `i` of list `list`. */
async function press1(page: Page, list: keyof typeof sections, name: string, i: number) {
  const ok = await page.eval<boolean>(`(() => { const b = ${section(list)}?.querySelectorAll(".fx-row")[${i}]; b?.click(); return !!b })()`)
  if (!ok) throw new Error(`No row for ${name}.`)
}
