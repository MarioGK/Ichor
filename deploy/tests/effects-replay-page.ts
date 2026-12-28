/** Time the mount and first draw of each real stage canvas, independently of the replay scheduler. */
import assert from "node:assert/strict"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  console.log("SKIP replay timing, Chromium unavailable")
  process.exit(process.argv.includes("--require-browser") ? 1 : 0)
}

const instrument = (firstRow: string) => `
  localStorage.setItem("effects", JSON.stringify({strength:"strong", offered:true, sound:false}))
  // Snapshot at the first render, before the scheduled stage warmup can
  // race a slow driver round trip. Include the modules used by this route.
  const initial = new MutationObserver(() => {
    if (!document.querySelector(${JSON.stringify(firstRow)})) return
    window.firstScripts = performance.getEntriesByType("resource")
      .filter(r => r.initiatorType === "script" && r.name.endsWith(".js")).map(r => r.name)
    initial.disconnect()
  })
  initial.observe(document, {childList:true, subtree:true})
  window.starts = []
  window.returns = []
  window.lights = 0
  window.mounted = []
  const eligible = () => !document.hidden && document.hasFocus()
  let ready = eligible()
  function gate() {
    if (!ready && eligible()) returns.push(performance.now())
    ready = eligible()
  }
  addEventListener("focus", gate)
  addEventListener("blur", gate)
  document.addEventListener("visibilitychange", gate)
  const mountedAt = new WeakMap()
  const drawn = new WeakSet()
  const clear = CanvasRenderingContext2D.prototype.clearRect
  CanvasRenderingContext2D.prototype.clearRect = function(...args) {
    const box = this.canvas.parentElement
    if (box?.matches(".effect-scene, #effect") && box.isConnected && !drawn.has(this.canvas)) {
      drawn.add(this.canvas)
      starts.push({ id: box.dataset.name + "/" + box.dataset.questId, at: performance.now(), mountedAt: mountedAt.get(this.canvas),
        eligible: eligible(), still: !!box.dataset.still, words: box.querySelector('[role=status]')?.textContent })
    }
    return clear.apply(this, args)
  }
  new MutationObserver(records => {
    for (const r of records) for (const node of r.addedNodes) {
      if (node.className === "back-lights") lights++
      if (node.id === "effect" || node.className === "effect-scene") {
        const canvas = node.querySelector("canvas")
        mountedAt.set(canvas, performance.now())
        mounted.push(canvas)
      }
    }
  }).observe(document, {childList:true, subtree:true})
`

type Start = { id: string; at: number; mountedAt?: number; eligible: boolean; still: boolean; words?: string }
const idle = `!document.querySelector(".effect-scene,#effect,.back-lights") &&
  !__ichorEffects.status().playing && !__ichorEffects.status().queued && !__ichorEffects.status().audio.active`
const notify = `document.dispatchEvent(new Event("visibilitychange")); dispatchEvent(new Event("focus"))`

/** Full Chromium switches tabs/windows. Some headless shells have no window manager. */
async function prepareSwitch(page: Page, focusOnly: boolean) {
  // Creating a target on a busy host can outlast the 700 ms between draws.
  // Probe support once before the replay and keep native targets ready.
  let targetId: string | undefined
  try {
    const other = await page.cdp("Target.createTarget", { url: "about:blank", newWindow: focusOnly })
    targetId = other.targetId
    await page.cdp("Target.activateTarget", { targetId })
  } catch (error) {
    if (!focusOnly) throw error
    console.log("Separate window unavailable", String(error))
  }
  await Bun.sleep(150)
  const gate = focusOnly ? "!document.hidden && !document.hasFocus()" : "document.hidden"
  const native = await page.eval<boolean>(gate)
  await page.cdp("Page.bringToFront")
  if (targetId && !native) await page.cdp("Target.closeTarget", { targetId })
  await page.waitFor("!document.hidden && document.hasFocus()")
  console.log(focusOnly ? "window blur" : "tab switch", native ? "native" : "emulated gate after unsupported switch")
  return async () => {
    if (native) {
      await page.cdp("Target.activateTarget", { targetId })
      await page.waitFor(gate)
    } else {
      await page.eval(focusOnly
        ? `Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false}); dispatchEvent(new Event("blur"))`
        : `Object.defineProperty(document,"hidden",{configurable:true,value:true}); document.dispatchEvent(new Event("visibilitychange"))`)
    }
    assert.ok(await page.eval(gate))
    await page.eval(notify)
    return async () => {
      if (native) await page.cdp("Page.bringToFront")
      else await page.eval(`delete document.hidden; delete document.hasFocus; ${notify}`)
      await page.waitFor("!document.hidden && document.hasFocus()")
      await page.eval(notify)
    }
  }
}

async function run(page: Page, width: number, chat: boolean) {
  const live = await fakeLive({
    project: [god("Lantern")], leader: [leader("Sable", "Lantern")],
    quest: [1, 2, 3, 4].map(n => quest(n, "Lantern", "working", { hero: "Sable", round: 2 })),
  })
  const label = width + (chat ? " chat" : " board")
  const change = (n: number, state: string, extra = {}) => live.change("quest", "q" + n, { state, ...extra })
  const count = (n: number) => page.waitFor(`starts.length >= ${n}`, { interval: 15, label: label + " draw " + n })
  const quiet = async (n: number) => {
    await Bun.sleep(850)
    assert.equal(await page.eval("starts.length"), n, label + " played while away")
    assert.equal(await page.eval("mounted.length"), n, label + " mounted while away")
    assert.ok(await page.eval('!document.querySelector(".effect-scene,#effect,.back-lights")'))
  }
  const resume = async (back: () => Promise<void>, n: number) => {
    const index = await page.eval<number>("returns.length")
    await back()
    // A confirmed return with no draw inside the latency budget is a replay failure.
    const limit = 350
    const { start, returned } = await page.waitFor<{ start?: Start; returned: number }>(`
      returns.length > ${index} && (starts.length >= ${n} || performance.now() - returns[${index}] >= ${limit}) &&
      ({ start: starts[${n - 1}], returned: returns[${index}] })
    `, { interval: 15, label: label + " return " + index })
    assert.ok(start, `${label} missing replay draw ${n} within ${limit} ms of return`)
    if (n === 1) assert.equal(start.id, "judge/q1", label + " first missed event")
    const latency = start.at - returned
    console.log(label, "first draw after return (ms)", latency)
    assert.ok(latency >= 0 && latency < limit, label + " first eligible draw " + latency)
  }
  try {
    await page.setViewport({ width, height: 844, mobile: width < 500, touch: width < 500, scale: 1 })
    const firstRow = chat ? ".gchat [data-quest=q1]" : ".gb-row"
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: instrument(firstRow) })
    const motion = (reduce: boolean) => page.cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }],
    })
    await motion(false)
    await page.goto(live.url + "/#w/Lantern" + (chat ? "" : "/board"))
    await page.waitFor(`window.firstScripts && !!document.querySelector(${JSON.stringify(firstRow)})`)
    await page.waitFor("document.hasFocus() && !document.hidden")
    const scripts = await page.eval<string[]>("window.firstScripts")
    assert.ok(scripts.length, label + " missing first-page script measurements")
    const sources = await Promise.all(scripts.map(url => fetch(url).then(r => r.text())))
    assert.ok(!sources.some(s => s.includes("Quest effect failed")), label + " stage loaded on first page")

    const switchTab = await prepareSwitch(page, false)
    const blurWindow = await prepareSwitch(page, true)
    // Measure return to first draw on a ready page. The normal four-second
    // warmup can otherwise race the first return and include a cold import.
    await page.waitFor("__ichorEffects.stageReady", { timeout: 15_000, label: label + " stage warmup" })
    const tab = await switchTab()
    change(1, "judging", { title: "Already updated" })
    const ended = Date.now()
    change(2, "delivered", { ended })
    change(1, "working")
    change(3, "delivered", { ended: ended + 1 })
    change(4, "judging")
    if (!chat) {
      await page.waitFor(`document.querySelector('[data-quest="q1"][data-state="working"]')?.textContent.includes("Already updated") &&
        !!document.querySelector('[data-quest="q4"][data-state="judging"]')`, { timeout: 2500, label: "board updates before replay" })
    }
    await quiet(0)
    await resume(tab, 1)
    change(4, "working") // joins behind the other five, while the first scene still runs
    await count(2)
    const windowBack = await blurWindow()
    change(1, "judging")
    await quiet(2)
    await resume(windowBack, 3)
    await count(4)
    const tabAgain = await switchTab()
    await quiet(4)
    await resume(tabAgain, 5)
    await count(7)
    assert.ok(await page.eval('document.querySelector("#effect")?.dataset.questId === "q1"'))
    await page.waitFor(idle)
    await Bun.sleep(800)
    const starts = await page.eval<Start[]>("starts")
    // Animated scenes mount at launch and draw on the next animation frame.
    // A delayed first frame can shorten the observed gap to the following draw.
    const intervals = [1, 3, 5, 6]
    const draws = intervals.map(i => starts[i]!.at - starts[i - 1]!.at)
    const samples = intervals.map(i => starts[i]!.mountedAt! - starts[i - 1]!.mountedAt!)
    const sorted = [...samples].sort((a, b) => a - b)
    console.log(label, JSON.stringify({ starts, draws, samples, median: (sorted[1]! + sorted[2]!) / 2 }))
    assert.deepEqual(starts.map(s => s.id), ["judge/q1", "delivered/q2", "back/q1", "delivered/q3", "judge/q4", "back/q4", "judge/q1"])
    assert.ok(starts.every(s => s.eligible && !s.still))
    for (const s of starts) {
      assert.ok(s.mountedAt !== undefined && s.at >= s.mountedAt && s.at - s.mountedAt < 350,
        label + " missing or late first frame " + JSON.stringify(s))
    }
    // Keep the launch interval budget independent of rendering latency.
    for (const ms of samples) assert.ok(ms >= 620 && ms <= 820, label + " interval " + ms)
    assert.equal(await page.eval("lights"), 0, "return lights duplicated a scene")

    await motion(true)
    const reducedBack = await blurWindow()
    change(1, "working")
    await quiet(7)
    await resume(reducedBack, 8)
    const still = await page.eval<Start>("starts[7]")
    assert.ok(still.still && still.eligible && still.id === "back/q1" && still.words)
    await page.waitFor(idle)
    await page.eval(`dispatchEvent(new StorageEvent("storage",{key:"effects",newValue:JSON.stringify({strength:"none",offered:true})}))`)
    const disabledBack = await switchTab()
    change(1, "stuck")
    await quiet(8)
    await disabledBack()
    await page.waitFor(`document.querySelector(".effect-live-status")?.textContent.includes("stuck")`)
    await page.eval(notify)
    await Bun.sleep(850)
    assert.ok(await page.eval("mounted.length === 8 && mounted.every(c => !c.isConnected && !c.width && !c.height)"))
    assert.ok(await page.eval(`starts.length === 8 && lights === 0 && ${idle} && __ichorEffects.status().audio.played === 0`))

    if (!chat) {
      // Interrupt the foreground lookup before its one-second deadline. Keep the
      // destination absent to require an immediate fallback on return.
      await motion(false)
      await page.eval(`
        dispatchEvent(new StorageEvent("storage",{key:"effects",newValue:JSON.stringify({strength:"strong",offered:true})}))
        const mask = document.createElement("style")
        mask.textContent = '[data-quest="q4"], [data-news-quest="q4"] { display:none !important }'
        document.head.append(mask)
      `)
      change(4, "judging")
      await page.waitFor("__ichorEffects.status().queued === 1", { interval: 10, label: "foreground lookup" })
      await page.eval('Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false}); dispatchEvent(new Event("blur"))')
      await quiet(8)
      await resume(() => page.eval<void>('delete document.hasFocus; dispatchEvent(new Event("focus"))'), 9)
      await page.waitFor(idle)
      assert.deepEqual(await page.eval("starts.slice(8).map(s => s.id)"), ["judge/q4"])
      assert.ok(await page.eval("!__ichorEffects.met().moments.judge.hidden && !__ichorEffects.met().moments.judge.away"))
    }
  } finally { live.close() }
}

for (const width of [1440, 360, 390]) {
  for (const chat of [false, true]) await withPage(page => run(page, width, chat))
}
