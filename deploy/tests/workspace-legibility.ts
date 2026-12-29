/** Workspace names, active tasks and delivery labels on the real chat and board. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { liveProof } from "../../src/live-proof.ts"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.argv.includes("--require-browser")) throw Error("Workspace checks need Chromium")
  console.log("Workspace layout unproven. Chromium is unavailable.")
  process.exit(0)
}
const capture = process.argv.find(x => /^--capture=(before|after)$/.test(x))?.slice(10)
const dir = join(process.env.SHOTS || join(homedir(), "ichor/shots"), "workspace", capture ?? "check")
if (capture) mkdirSync(dir, { recursive: true })
const issues: string[] = []
async function exercise(page: Page, width: number) {
  const phone = width < 760
  const now = Date.now()
  const address = "https://example.invalid/version", commit = "a".repeat(40)
  const live = await fakeLive({
    user: [{ id: "me", name: "Olive", email: "o@example.invalid", role: "owner", at: 1, feast: now }],
    project: [god("lantern", { live: address })],
    leader: [leader("Ash", "lantern")],
    quest: [
      quest(1, "lantern", "working", { title: "Repair the pier lights", hero: "Ash" }),
      quest(2, "lantern", "asking", { title: "Move the ferry stop", hero: "Ash",
        plan: { summary: "Mark the new stop on the map.", tests: [], risks: [], assumed: [] } }),
      quest(3, "lantern", "delivered", { title: "Show boarding times", ended: now, commit, liveProof: liveProof(commit, now, address) }),
      quest(4, "lantern", "delivered", { title: "Check the tide", ended: now,
        report: { short: "High tide at noon.", text: "High tide at noon.", suggests: [] } }),
    ],
    task: [part(1, 1, "running", { title: "Replace the bulbs" })],
  })
  try {
    await page.setViewport({ width, height: phone ? 844 : 960, mobile: phone, touch: phone, scale: 1 })
    const check = (ok: boolean, problem: string) => { if (!ok) issues.push(width + " " + problem) }
    const wait = (s: string) => page.waitFor("Boolean(" + s + ")", { timeout: 20000, interval: 40 })
    const shot = async (name: string) => {
      if (!capture) return
      const pane = name === "chat" ? ".gchat" : ".gb-panel"
      // The frame reserves space before the lazy sigil pack and its image arrive.
      await wait(`["q1", "q3", "q4"].every(id => {
        const img = q("${pane} [data-quest=" + id + "] .gk-sigil img")
        return img?.complete && img.naturalWidth > 0
      })`)
      await page.eval(`Promise.all(document.getAnimations()
        .filter(a => a.id.startsWith("ichor-view-")).map(a => a.finished.catch(() => {}))).then(()=>true)`)
      await page.eval("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")
      await page.shot(join(dir, width + "-" + name + ".png"))
    }
    await page.goto(live.url + "/#w/lantern/chat")
    try {
      await wait('document.querySelector(".gchat-qrow[data-quest=q4] .gchat-qrow-end")')
    } catch (err) {
      console.error(width, "failed to render chat", await page.eval("document.body.innerText.slice(0, 320)"))
      throw err
    }
    await page.eval(`document.fonts.ready.then(() => {
      window.q = s => document.querySelector(s)
      window.fits = s => q(s).scrollWidth <= q(s).clientWidth + 1 && q(s).scrollHeight <= q(s).clientHeight + 1
      window.prefs = (strength, anyway) => {
        const newValue = JSON.stringify({strength,anyway,sound:false,offered:true})
        localStorage.setItem("effects",newValue)
        dispatchEvent(new StorageEvent("storage",{key:"effects",newValue}))
      }
    })`)
    await shot("chat")
    check(await page.eval<boolean>('fits(".gchat-head-title") && fits(".gchat-head-line")'), "workspace name or count line clipped")
    check(await page.eval<boolean>('q(".gchat-head-tile > *").getBoundingClientRect().right + 3 <= q(".gchat-head-title").getBoundingClientRect().left'), "portrait crowds workspace name")
    check(await page.eval<boolean>('q(".mp-head-btn").offsetWidth >= 44 && q(".mp-head-btn").offsetHeight >= 44'), "small model button")
    check(await page.eval<boolean>('document.documentElement.scrollWidth <= innerWidth'), "chat scrolls sideways")
    check(await page.eval<boolean>('fits(".gchat-qrow[data-quest=q1] .gchat-qrow-title") && fits(".gchat-qrow[data-quest=q3] .gchat-qrow-title")'), "short quest title clipped in chat")
    check(await page.eval<boolean>('!!q(".gchat-qrow[data-quest=q3] .gchat-live-mark")'), "live chat result missing")
    check(await page.eval<boolean>('!q(".gchat-qrow[data-quest=q4] .gchat-live-mark") && q(".gchat-qrow[data-quest=q4] .gchat-qrow-end").textContent.includes("Answered")'), "report got a Live chat badge")

    // Both a repeating kit pulse and the chat buttons' transitions must obey None.
    await page.eval(`window.pulse=document.createElement("span")
      pulse.className="gk-live-pulse"
      document.body.append(pulse)`)
    for (const [strength, reduce, anyway, expected] of [
      ["strong", false, false, true], ["none", false, false, false], ["none", true, true, false],
      ["strong", true, false, false], ["strong", true, true, true], ["strong", false, false, true],
    ] as const) {
      await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }] })
      await page.eval(`prefs("${strength}",${anyway})`)
      const moving = await page.eval('getComputedStyle(pulse).animationName !== "none"')
      check(moving === expected, `pulse ${strength} reduce=${reduce} override=${anyway} moving=${moving}`)
      const tap = await page.eval('parseFloat(getComputedStyle(q(".gchat-icon-btn")).transitionDuration) > 0')
      check(tap === expected, `tap ${strength} reduce=${reduce} override=${anyway} moving=${tap}`)
    }
    await page.eval('pulse.remove()')
    if (phone) await page.eval('q(\'.mn-phonebar [data-nav="w/lantern/board"]\').click()')
    await wait('q(".gb-row[data-quest=q1] .gb-row-party-who") && q(".gb-win-item[data-quest=q4]")')
    await page.eval("document.fonts.ready.then(()=>true)")
    const summary = '.gb-row[data-quest=q1] .gb-row-party-who > span:last-child'
    check(await page.eval<boolean>(`fits("${summary}")`), "short running task clipped")
    check(await page.eval<boolean>('q(".gb-row-party .gb-row-time").getBoundingClientRect().top < q(".gb-row-party-who").getBoundingClientRect().bottom'), "task age stranded on a separate line")
    check(await page.eval<boolean>('document.documentElement.scrollWidth <= innerWidth'), "board scrolls sideways")
    check(await page.eval<boolean>('q(".gb-win-item[data-quest=q3] .gb-win-top").textContent.includes("Live")'), "live tile missing")
    check(await page.eval<boolean>('fits(".gb-win-item[data-quest=q3] .gb-win-title")'), "short result title clipped on board")
    check(await page.eval<boolean>('q(".gb-win-item[data-quest=q4] .gb-win-top").textContent.includes("Answered")'), "report got a Live tile")
    check(await page.eval<boolean>('q(".gb-win-item[data-quest=q3] .gb-art-svg").dataset.tone === "done" && q(".gb-win-item[data-quest=q4] .gb-art-svg").dataset.tone !== "done"'), "unverified crest lit as Live")
    await shot("board")
    if (width !== 360) return

    live.change("task", "t1-1", { state: "done" })
    await wait('q(".gb-row[data-quest=q1][data-part-done]")')
    live.change("quest", "q1", { title: "Confirm the bulbs" })
    await wait('q(".gb-row[data-quest=q1]").textContent.includes("Confirm the bulbs")')
    const cleared = await page.waitFor<boolean>('!q(".gb-row[data-quest=q1][data-part-done],.gb-row[data-quest=q1][data-changed]")',
      { timeout: 4500, interval: 70 }).catch(() => false)
    check(cleared, "task mark survived unrelated update")
    live.change("project", "lantern", { live: undefined })
    live.change("quest", "q1", { state: "delivered", commit, ended: Date.now() })
    await wait('q(".gb-win-item[data-quest=q1]")')
    check(await page.eval<boolean>('!q(".gb-win-item[data-quest=q1][data-just-live]") && q(".gb-win-item[data-quest=q1] .gb-win-top").textContent.includes("Delivered")'), "repository delivery animated as Live")
    await page.eval('q(\'.mn-phonebar [data-nav="w/lantern/chat"]\').click()')
    await wait('q(".gchat-qrow[data-quest=q1] .gchat-qrow-end")')
    check(await page.eval<boolean>('q(".gchat-qrow[data-quest=q1] .gchat-qrow-end").textContent.includes("Delivered")'), "repository delivery labeled Live in chat")
    live.change("project", "lantern", { live: address })
    await wait('q(".gchat-qrow[data-quest=q3] .gchat-live-mark")')
    check(await page.eval<boolean>('!q(".gchat-qrow[data-quest=q1] .gchat-live-mark")'), "adding a URL promoted an earlier repository push")
    await shot("chat")
  } finally { live.close() }
}
await withPage({ chromeBin }, async page => {
  for (const width of [360, 390, 1440]) await exercise(page, width)
})
assert.deepEqual(issues, [])
console.log("Workspace at 360, 390 and 1440: names, tasks, touch targets, motion, report and release labels, expiring marks all passed")
