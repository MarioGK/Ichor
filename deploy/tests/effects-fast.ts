/**
 * Effects cost nothing one feels: 60 quests on a phone with a processor four times slower: what the page has to do for one frame fits into 16.7 ms.
 * Measured while missed deliveries replay, while a moment plays on a card, and while pages glide.
 * The stage with its pictures is not part of the first page, and nothing runs once all is over, or while the page is hidden.
 */
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"
import { within } from "../pace.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
if (!findChromium()) { console.log("Effects: no browser here, skipped."); process.exit(0) }
const now = Date.now(), h = 3600e3
const live = await fakeLive({
  user: [{ id: "me", name: "Olive", email: "", role: "owner", at: 1, feast: now - 2 * h }], project: [god("Lantern"), god("Harbor")], leader: [leader("Sable", "Lantern")],
  quest: Array.from({ length: 60 }, (_, i) => quest(i + 1, "Lantern", i < 14 ? "asking" : i < 34 ? "working" : "delivered", { hero: "Sable", round: 2, title: `A quest with a longer name, number ${i + 1}`, ...(i >= 34 ? { ended: now - (i < 44 ? .5 : 3) * h } : {}), ...(i < 14 ? { plan: { summary: "s", tests: [], risks: [], assumed: [] }, events: [{ at: now - h, what: "planned" }] } : {}) })),
  task: Array.from({ length: 20 }, (_, i) => [part(i + 15, 1, "done"), part(i + 15, 2, "running"), part(i + 15, 3, "waiting")]).flat(),
})
/** Counts the frames of 900 ms. */
const FRAMES = `new Promise(done => { let n = 0; const t = performance.now(), f = () => { n++; if (performance.now() - t < 900) requestAnimationFrame(f); else done(n) }; requestAnimationFrame(f) })`
try {
  await withPage({}, async page => {
    const wait = page.waitFor.bind(page)
    page.waitFor = (x, o) => wait(x, { timeout: 40_000, interval: 25, ...o })
    await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true, touch: true })
    await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] })
    await page.goto(`${live.url}/#w/Lantern/board`)
    await page.waitFor(`document.querySelectorAll(".gb-row").length > 20`, { label: "the board" })
    const first = await page.eval<string>(`performance.getEntriesByType("resource").filter(r => r.name.endsWith(".js") && r.initiatorType === "script").map(r => r.name).join()`)
    const text = await Promise.all(first.split(",").filter(Boolean).map(u => fetch(u).then(r => r.text())))
    need(text.length > 0 && !text.some(t => t.includes("Quest effect failed")), "The stage comes with the first page.")
    // Processor time of the page itself for script, style and layout, without waiting for a full server. Painting is left out:
    // here the processor paints, on a phone the graphics chip. A slow phone needs four times as much.
    await page.cdp("Performance.enable", { timeDomain: "threadTicks" })
    const spent = async () => {
      const all = (await page.cdp("Performance.getMetrics")).metrics as { name: string; value: number }[]
      return ["ScriptDuration", "RecalcStyleDuration", "LayoutDuration"].reduce((a, n) => a + all.find(m => m.name === n)!.value * 1000, 0)
    }
    const said: string[] = []
    const blinks = await page.eval<number>(`Math.max(0, ...Object.values(Object.groupBy(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations === Infinity && a.effect.target?.closest("[data-quest]")), a => a.effect.target.closest("[data-quest]").dataset.quest)).map(l => l.length))`)
    need(blinks <= 1, `${blinks} things blink at once on one quest. One sign of life is enough.`)
    const smooth = async (what: string, start: () => Promise<unknown>) => {
      const ms = await within(what, 16.7, async () => {
        await start()
        // The board draws what is new once, with or without effects.
        await Bun.sleep(300)
        const before = await spent(), frames = await page.eval<number>(FRAMES)
        return Math.round((await spent() - before) / frames * 4 * 10) / 10
      }, { tries: 4, maxMs: 60_000 })
      said.push(`${ms} ms each frame while ${what}`)
      passed++
    }
    // The phone was put away with Ichor open. Three quests went live meanwhile, and one looks again.
    await page.eval(`window.__away = false; Object.defineProperty(document, "hidden", { configurable: true, get: () => window.__away })`)
    const away = (is: boolean) => page.eval(`window.__away = ${is}; document.dispatchEvent(new Event("visibilitychange"))`)
    let next = 34
    await smooth("missed deliveries replay", async () => {
      await page.waitFor('!document.querySelector(".effect-scene")', { label: "previous replay over" })
      const before = await page.eval<number>("window.__ichorEffects.met().moments.delivered?.seen ?? 0")
      await away(true)
      for (const q of [next--, next--, next--]) live.change("quest", `q${q}`, { state: "delivered", ended: Date.now() })
      await Bun.sleep(1500)
      need(!await page.eval(`document.querySelector(".back-lights, #effect")`), "Something plays while nobody looks.")
      await page.eval(`document.querySelector('.gb-win-item').scrollIntoView({ block: "start" })`)
      await away(false)
      await page.waitFor(`document.querySelector('#effect[data-name="delivered"] canvas')?.width`, { label: "first replay" })
      await page.waitFor(`window.__ichorEffects.met().moments.delivered?.seen === ${before + 2}`, { label: "second replay" })
    })
    await page.waitFor(`!document.querySelector(".effect-scene, .back-lights")`, { label: "the end of replay" })
    need(await page.eval(`window.__ichorEffects.met().moments.delivered.seen === ${34 - next}`), "Each missed delivery must play once.")
    let n = 15
    await smooth("a part fills on its card", async () => {
      await page.waitFor(`!document.querySelector("#effect")`, { label: "a free stage" })
      await page.eval(`document.querySelector('.gb-row[data-quest="q${n}"]').scrollIntoView({ block: "center" })`)
      live.change("task", `t${n}-2`, { state: "done" }); n++
      await page.waitFor(`document.querySelector("#effect canvas")?.width`, { label: "the vein" })
    })
    await smooth("a quest goes live", async () => {
      await page.waitFor(`!document.querySelector("#effect")`, { label: "a free stage" })
      live.change("quest", `q${n}`, { state: "delivered", ended: Date.now() }); n++
      await page.waitFor(`document.querySelector('#effect[data-name="delivered"]')`, { label: "going live" })
    })
    // Over is over: no picture, no light, no answer is left behind.
    await page.waitFor(`!document.querySelector(".effect-scene, .back-lights, .tap-answer")`, { label: "the end of it all" })
    await page.eval(`window.__n = 0; { const r = window.requestAnimationFrame; window.requestAnimationFrame = f => { window.__n++; return r(f) } }`)
    await Bun.sleep(1500)
    const left = await page.eval<number>(`window.__n`)
    need(left < 5, `After the effects something still draws: ${left} frames in 1.5 s.`)
    console.log(said.join("; "))
  })
  console.log(`Effects are fast: ${passed} checks passed.`)
} finally { live.close() }
