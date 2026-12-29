/**
 * The moments of quests are met: they play once, where the quest is seen, and what one missed plays in short when one comes back.
 * A real browser with a made-up live connection. `ONLY=rules` checks the rules alone.
 */
import { newsSince, questMoments, streakOf, taskMoments, tellsStreak } from "../../src/web/effects/happened.ts"
import type { Quest, Task } from "../../src/types.ts"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { wayTo } from "../../src/web/game/pages.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
const names = (old: object | undefined, now: object, others: object[] = [], created = false) => questMoments(old as Quest | undefined, now as Quest, others as Quest[], undefined, undefined, undefined, created).map(m => m.count && m.count > 1 ? `${m.name} ${m.count}` : m.name).join(", ")
const f = (n: number, open: boolean, weight = "must") => ({ n, text: "x", weight, rounds: [1], open })
const same = (is: string, want: string, what: string) => need(is === want, `${what}: "${is}" instead of "${want}"`)

same(names(undefined, quest(1, "A", "posted"), [], true), "posted", "A new quest")
same(names(quest(1, "A", "judging"), quest(1, "A", "working", { findings: [f(1, true), f(2, true), f(3, true, "later")] })), "back, wound 2", "Sent back with two faults")
same(names(quest(1, "A", "judging", { findings: [f(1, true), f(2, true)] }), quest(1, "A", "judging", { findings: [f(1, false), f(2, true)] })), "healed", "One fault is repaired")
same(names(quest(1, "A", "judging"), quest(1, "A", "push?")), "passed, asks", "Passed, and waits for the owner")
same(names(quest(1, "A", "working"), quest(1, "A", "working")), "", "Nothing happened")
const won = (n: number, more: object = {}) => quest(n, "A", "delivered", { ended: n * 1000, ...more })
same(names(quest(3, "A", "pushing"), won(3), [won(1), won(2), quest(9, "B", "delivered", { ended: 1 })]), "delivered, streak 3", "The third in a row")
same(names(quest(4, "A", "pushing"), won(4), [won(1), won(2), won(3)]), "delivered", "The fourth in a row is no news")
need(streakOf(won(3) as unknown as Quest, [won(1), won(2, { round: 2 })] as unknown as Quest[]) === 1 && streakOf(won(3, { round: 2 }) as unknown as Quest, []) === 0, "A second round does not end the streak.")
need([1, 2, 3, 4, 5, 6, 10].filter(tellsStreak).join() === "3,5,10", "The streak is told at the wrong numbers.")
const t = (n: number, s: string) => part(1, n, s) as unknown as Task
need(taskMoments(t(1, "running"), t(1, "done"), undefined, [t(1, "done"), t(2, "running")])[0]?.name === "vein", "A part does not fill its vein.")
need(taskMoments(t(2, "running"), t(2, "done"), undefined, [t(1, "done"), t(2, "done")])[0]?.name === "task", "The last part does not say that all are done.")
need(!taskMoments(t(1, "done"), t(1, "done"), undefined, []).length, "A part that was done is done again.")
const news = newsSince([won(1), won(5), quest(6, "A", "asking", { events: [{ at: 900, what: "waits" }] }), quest(7, "A", "working", { events: [{ at: 900, what: "done", n: 1 }] }), quest(8, "A", "working", { events: [{ at: 10, what: "done", n: 1 }] })] as unknown as Quest[], 2000, 500)
same(news.map(n => `${n.quest} ${n.kind}`).sort().join(), "q5 live,q6 you,q7 part", "What is news")
need(!newsSince([won(5)] as unknown as Quest[], undefined, 500).length, "The first visit ever plays the whole past.")
const on = (page: string, view: string, more: object = {}) => ({ page, view, ...more })
need(wayTo(on("chat", "chat", { id: "A" }), on("chat", "board", { id: "A" })) === 1 && wayTo(on("chat", "board", { id: "A" }), on("chat", "chat", { id: "A" })) === -1, "Pages beside each other come from the wrong side.")
need(wayTo(on("chat", "board"), on("chat", "quest", { quest: "q" })) === 1 && wayTo(on("chat", "quest", { quest: "q" }), on("chat", "board")) === -1, "Into a quest and back go the same way.")
need(wayTo(undefined, on("world", "chat")) === 0 && wayTo(on("chat", "board", { id: "A" }), on("chat", "board", { id: "A" })) === 0, "The same page glides.")
const required = process.argv.includes("--require-browser")
if (!required && process.env.ONLY === "rules") { console.log(`Moments: ${passed} rules hold.`); process.exit(0) }
const chromeBin = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium")
if (!chromeBin) throw Error("Moments requires Chrome or Chromium")

const now = Date.now(), hours = 3600e3
const live = await fakeLive({
  user: [{ id: "me", name: "Olive", email: "o@example.invalid", role: "owner", at: 1, feast: now - 2 * hours }],
  project: [god("Lantern", { live: "https://example.invalid/version" }), god("Harbor")], leader: [leader("Sable", "Lantern")],
  quest: [
    quest(1, "Lantern", "delivered", { ended: now - 2, round: 2 }), quest(2, "Lantern", "delivered", { ended: now - 1, round: 2 }),
    quest(3, "Lantern", "asking", { plan: { summary: "s", tests: [], risks: [], assumed: [] }, events: [{ at: now - 1 * hours, what: "planned" }] }),
    quest(4, "Lantern", "working", { hero: "Sable" }), quest(5, "Lantern", "judging"), quest(6, "Lantern", "pushing"), quest(7, "Lantern", "pushing"), quest(8, "Lantern", "pushing"),
    quest(20, "Harbor", "pushing"),
  ],
  task: [part(4, 1, "running"), part(4, 2, "waiting"), part(5, 1, "done")],
})
const played = (page: Page) => page.eval<{ name: string; questId?: string }[]>(`window.__ichorEffects.status().played.map(p => ({ name: p.name, questId: p.questId }))`)
/** Waits until it plays, then until it is over, and says how long it was seen. */
async function plays(page: Page, name: string, questId: string) {
  const before = Date.now()
  await page.waitFor(`!!document.querySelector('#effect[data-name="${name}"][data-quest-id="${questId}"]')`, { label: `${name} of ${questId}`, timeout: 15_000 })
  const at = Date.now()
  await page.waitFor(`!document.querySelector('#effect[data-name="${name}"]')`, { label: `the end of ${name}`, timeout: 20_000 })
  need((await played(page)).some(p => p.name === name && p.questId === questId), `${name} plays for another quest.`)
  const seen = Date.now() - at
  console.log(`${questId} ${name} after ${at - before} ms, visible for ${seen} ms`)
  return { waited: at - before, seen }
}

try {
  await withPage({ chromeBin }, async page => {
    const wait = page.waitFor.bind(page)
    page.waitFor = (x, o) => wait(x, { interval: 25, ...o })
    // Start with the wins below the fold, even on the compact board.
    await page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true })
    await page.setViewport({ width: 390, height: 640, scale: 1, mobile: true, touch: true })
    await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] })
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `if (location.search.startsWith("?away=")) { localStorage.setItem("effects-here", String(Date.now() - 2 * 3600e3)) } window.__lights = []; document.addEventListener("DOMContentLoaded", () => new MutationObserver(l => { for (const n of l.flatMap(m => [...m.addedNodes])) if (n.className === "back-lights") for (const e of n.children) window.__lights.push([Math.round(performance.now()), e.dataset.tone]) }).observe(document.documentElement, { childList: true }))` })
    // Open the board on the first greeting. Opening All Gods first can
    // advance the server's feast watermark while the board is loading.
    const lights = `document.querySelectorAll(".back-light").length`
    let visit = 0
    const cameBack = () => page.goto(`${live.url}/?away=${++visit}#w/Lantern/board`)
    await cameBack()
    const said = () => page.eval<string>(`window.__lights.map(l => l[1]).sort().join()`)
    await page.waitFor(`window.__lights.length >= 1`, { label: "the lights of what happened" })
    need(await page.eval<boolean>(`getComputedStyle(document.querySelector(".back-lights")).pointerEvents === "none"`), "The lights take taps away.")
    const began = Date.now()
    await page.waitFor(`${lights} === 0`, { label: "the end of the lights" })
    need(Date.now() - began < 5000, `The lights take ${Date.now() - began} ms.`)
    same(await said(), "you", "What is in sight")
    await page.eval(`document.querySelector('.gb-win-item[data-quest="q1"]').scrollIntoView({ block: "center" })`)
    await page.waitFor(`window.__lights.length >= 3`, { label: "what went live, once one scrolls there" })
    same(await said(), "live,live,you", "What lights up in all")
    need(Number(live.get("user", "me").feast) >= now - 1, "It is not kept that this person has seen it.")
    await cameBack()
    await page.waitFor(`document.querySelectorAll('[data-quest="q1"]').length`, { label: "the board" })
    await Bun.sleep(1500)
    await page.eval(`document.querySelector('.gb-win-item[data-quest="q1"]').scrollIntoView({ block: "center" })`)
    await Bun.sleep(1200)
    need(!(await said()).includes("live"), "What went live lights up a second time.")

    // Running quests start in view. A delivery can move below the phone bar.
    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true, touch: true })
    // Any tap ends it.
    live.quietly("user", "me", { feast: now - 2 * hours })
    await cameBack()
    await page.waitFor(`${lights} >= 1`, { label: "the lights again" })
    await page.eval(`document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`)
    need(await page.eval(`${lights} === 0`), "A tap does not end the lights.")

    // --- While one looks: on the board ---
    // A tap ends the lights, but the three return captions still get their
    // full reading time. Start the live checks on a normal, up-to-date visit.
    live.quietly("user", "me", { feast: now - 1 })
    // Load the real quest module before measuring its entrance. The route
    // controller stops watching lazy placeholders after 1200 ms.
    await page.goto(`${live.url}/?current=1#w/Lantern/quest/q4`)
    await page.waitFor(`document.querySelector('.gq-page[data-quest="q4"] .gq-scroll')?.offsetWidth`,
      { label: "Quest 4 ready before the board visit" })
    await page.eval('location.hash = "w/Lantern/board"')
    const showRow = async (id: string) => {
      const row = `document.querySelector('.gb-row[data-quest="${id}"]')`
      await page.waitFor(`${row}?.getBoundingClientRect().width > 0`)
      await page.eval(`${row}.scrollIntoView({ block: "center", behavior: "instant" })`)
      await page.waitFor(`(() => {
        const row = ${row}, pane = row.closest(".gb-panel").getBoundingClientRect()
        const r = row.querySelector(".gb-row-bar").getBoundingClientRect()
        return r.width && r.height && r.top >= pane.top && r.bottom <= Math.min(pane.bottom, innerHeight)
      })()`, { label: `visible meter for ${id}` })
    }
    await showRow("q4")
    await page.waitFor(`!document.querySelector(".app[data-pending]") &&
      !document.querySelector(".gb-panel").getAnimations().some(a => a.id === "ichor-view-content")`,
      { label: "board entrance finished" })
    live.change("task", "t4-1", { state: "done" })
    const vein = await plays(page, "vein", "q4")
    need(vein.waited < 3000, `A part that is done shows after ${vein.waited} ms.`)

    // Scroll the entire row completely out of the pane for the final task.
    await page.setViewport({ width: 390, height: 390, scale: 1, mobile: true, touch: true })
    await page.eval(`{
      const row = document.querySelector('.gb-row[data-quest="q4"]'), pane = row.closest(".gb-panel")
      pane.scrollTop = 0
      if (row.getBoundingClientRect().top < pane.getBoundingClientRect().bottom) pane.scrollTop = pane.scrollHeight
    }`)
    await page.waitFor(`(() => {
      const row = document.querySelector('.gb-row[data-quest="q4"]'), pane = row.closest(".gb-panel").getBoundingClientRect()
      const r = row.getBoundingClientRect()
      return r.bottom <= pane.top || r.top >= pane.bottom
    })()`, { label: "q4 row outside the board" })
    // The played log includes compact notice feedback. Observe actual scene mounts throughout lookup.
    await page.eval(`{
      window.__offscreenScenes = []
      window.__offscreenObserver = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes)
          if (node.matches?.(".effect-scene,.impact-overlay,.quest-reaction-overlay:not([data-reaction-notice])"))
            __offscreenScenes.push(node.outerHTML.slice(0, 200))
      })
      __offscreenObserver.observe(document.documentElement, { childList: true, subtree: true })
    }`)
    live.change("task", "t4-2", { state: "done" })
    await page.waitFor(`document.querySelector('[data-effect-caption][data-quest="q4"][data-moment="task"]')?.textContent.includes('quest #4 "Quest 4"')`,
      { label: "named notice for the offscreen completion" })
    await page.waitFor(`document.querySelector('[data-effect-caption][data-quest="q4"][data-moment="task"][data-reaction="progress"]') &&
      document.querySelector('canvas[data-reaction-notice][data-reaction-kind="progress"][data-quest-id=q4][data-name=task]')?.width`,
      { label: "offscreen progress on the named notice" })
    await page.waitFor(`!__ichorEffects.status().queued && !__ichorEffects.status().playing`, { label: "offscreen lookup finished" })
    same(await page.eval(`(__offscreenObserver.disconnect(), __offscreenScenes.join())`), "", "Scenes outside the notice")
    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true, touch: true })
    await showRow("q5")
    live.change("quest", "q5", { state: "working", findings: [f(1, true)] })
    await plays(page, "back", "q5")
    need(!(await played(page)).some(p => p.questId === "q5" && p.name === "wound"), "One Angel return started two impacts.")
    await showRow("q5")
    live.change("quest", "q5", { state: "judging", findings: [f(1, false)] })
    await plays(page, "healed", "q5")
    // Capture the stripe when it starts, even if it finishes between CDP polls.
    const running = `document.querySelector('.gb-ftab[data-group="run"]')`
    const all = `document.querySelector('.gb-ftab[data-group="all"]')`
    await page.waitFor(`${all}?.ariaPressed === "true" && ${running}?.ariaPressed === "false"`, { label: "All before the tap" })
    const at = await page.eval<[number, number]>(`(() => {
      const button = ${running}
      button.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
      const animate = button.animate.bind(button)
      button.animate = (frames, options) => {
        const animation = animate(frames, options)
        if (animation.id === "ichor-view-selection") {
          window.__answer = animation
          const stripe = button.getBoundingClientRect()
          window.__onFilter = Math.abs(stripe.x - r.x) < 2 && Math.abs(stripe.y - r.y) < 2
          delete button.animate
        }
        return animation
      }
      const r = button.getBoundingClientRect()
      return [r.x + r.width / 2, r.y + r.height / 2]
    })()`)
    await page.tap(at)
    await page.waitFor(`window.__answer?.effect.target === ${running} && ${running}.ariaPressed === "true" && ${all}.ariaPressed === "false"`,
      { label: "selection on the tapped filter", timeout: 3000 })
    need(await page.eval(`(() => {
      const frames = __answer.effect.getKeyframes()
      return __onFilter && frames.every(f => f.backgroundImage?.includes("linear-gradient")) &&
        new Set(frames.map(f => f.backgroundSize)).size > 1
    })()`), "Expected a moving stripe on the tapped filter.")
    await page.waitFor(`__answer.playState === "finished" && !${running}.getAnimations().some(a => a.id === "ichor-view-selection")`,
      { label: "the end of the answer", timeout: 2000 })
    await page.tap(at)
    await page.waitFor(`${all}?.ariaPressed === "true" && ${running}?.ariaPressed === "false" &&
      !${all}.getAnimations().some(a => a.id === "ichor-view-selection")`, { label: "All restored after the second tap", timeout: 3000 })

    // The card moves to another group, and the effect goes with it to its end. The numbers count, and the card is seen moving.
    await page.eval(`window.__moves = []; { const a = Element.prototype.animate; Element.prototype.animate = function (k, o) { window.__moves.push([this.dataset?.quest ?? this.className, Object.keys(k[0] ?? {}).join()]); return a.call(this, k, o) } }`)
    // Keep the Running source and the Live today destination in the same viewport.
    await page.setViewport({ width: 390, height: 1100, scale: 1, mobile: true, touch: true })
    await showRow("q6")
    live.change("quest", "q6", { state: "delivered", ended: now })
    await page.waitFor(`!!document.querySelector('#effect[data-impact="2"][data-quest-id="q6"] canvas')`, { label: "the card on its way to the other group", timeout: 5000 })
    await page.waitFor(`window.__moves.some(m => String(m[0]).includes("gk-count"))`, { label: "a number that counts", timeout: 5000 })
    const went = await plays(page, "delivered", "q6")
    need(went.seen > 1500, `Going live is cut off after ${went.seen} ms.`)
    console.log(`Going live followed the moving card for ${went.seen} ms.`)
    // The invitation expires independently of later deliveries and the streak.
    await page.waitFor(`document.querySelector(".effect-offer")?.innerText.includes("Look and sound")`, { label: "the offer of sound", timeout: 5000 })
    need(await page.eval(`JSON.parse(localStorage.getItem("effects")).offered === true && JSON.parse(localStorage.getItem("effects")).sound === false`), "The offer would come again, or sound is on without a yes.")
    await showRow("q7")
    live.change("quest", "q7", { state: "delivered", ended: now + 1 })
    await plays(page, "delivered", "q7")
    await showRow("q8")
    live.change("quest", "q8", { state: "delivered", ended: now + 2 })
    await plays(page, "delivered", "q8"); await plays(page, "streak", "q8")

    // --- On the page of a quest each plays once. The page itself comes from the right. ---
    await page.eval(`window.__moves.length = 0; location.hash = "w/Lantern/quest/q4"`)
    await page.waitFor(`document.querySelector('.gq-page[data-quest="q4"] .gq-scroll')?.offsetWidth &&
      window.__moves.some(m => String(m[0]).includes("gq-scroll") && m[1].includes("translate"))`,
      { label: "Quest 4 content to glide in" })
    await page.waitFor(`!document.querySelector(".effect-offer")`, { label: "the offer to go with its page", timeout: 3000 })
    const n = (await played(page)).length
    live.change("quest", "q4", { state: "judging" })
    await plays(page, "judge", "q4")
    await Bun.sleep(700)
    same((await played(page)).slice(n).map(p => p.name).join(), "judge", "What plays when the Angel comes")
    live.change("quest", "q4", { state: "delivered", ended: now + 3, round: 2 })
    await plays(page, "live", "q4")
    await Bun.sleep(700)
    same((await played(page)).slice(n).map(p => p.name).join(), "judge,live", "What plays when it goes live")

    await page.eval('location.hash = "w/Harbor/chat"')
    // Allow the chat header to subscribe and the new route to finish its opening glide.
    await page.waitFor(`document.querySelector('.gchat-qrow[data-quest="q20"][data-state="pushing"]')?.offsetWidth &&
      document.querySelector(".gchat .write textarea")?.offsetWidth`, { label: "Harbor quest in chat" })
    await page.waitFor(`!document.querySelector(".gchat").getAnimations().some(a => a.playState === "running")`,
      { label: "Harbor chat glide finished" })
    live.change("quest", "q20", { state: "delivered", ended: now + 4 })
    const notice = `document.querySelector('[data-effect-caption][data-quest="q20"][data-moment="delivered"]')`
    await page.waitFor(`document.querySelector('[data-quest="q20"][data-reaction="delivery"]') &&
      ${notice}?.querySelector("[data-god-caption-toggle]") && document.querySelector('canvas[data-reaction-kind="delivery"][data-quest-id=q20][data-name=delivered]')?.width`,
      { label: "repository delivery reaction and caption on Quest 20" })
    same(await page.eval(`${notice}.querySelector("[data-effect-state]").textContent`), "#20 delivered", "Delivery in chat")
    need(await page.eval(`${notice}.querySelector("[data-god-caption-toggle]").ariaLabel.includes("#20 delivered") && !document.querySelector("[data-impact], .effect-words")`),
      "Repository delivery must name Quest 20 without a Live scene.")
    if (process.env.SHOTS) { await Bun.sleep(500); await page.shot(`${process.env.SHOTS}/chat.png`) }
  })
  console.log(`Moments: ${passed} checks passed.`)
} finally { live.close() }
