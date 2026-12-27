/** Real Atlas and live document stream. SHOTS=folder records the painted frames. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { madeUpWorld } from "../made-up-worlds.ts"
import { within } from "../pace.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const shots = process.env.SHOTS
const required = process.argv.includes("--require-browser")
if (!findChromium()) {
  console.log("SKIP Atlas effects, screenshots, sound and 4x CPU pan/zoom. Chromium is unavailable.")
  process.exit(shots || required ? 1 : 0)
}
if (shots) mkdirSync(shots, { recursive: true })
const status = "window.__ichorEffects.status()"
const camera = `document.querySelector('.atlas-world')?.style.transform ?? document.querySelector('.atlas-city-scroll')?.scrollTop`
const idle = `!document.querySelector('#effect, .effect-scene') && !${status}.playing && !${status}.queued && !${status}.audio.active`
const city = '.atlas-city[data-place="city:pages"]'
const row = '.atlas-city-card[data-place="q1"]'
const project = "Lantern"
const hero = "Sable"

async function motion(page: Page, reduce: boolean) {
  await page.cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }],
  })
}

async function settings(page: Page, strength: string, sound = true) {
  await page.eval(`dispatchEvent(new StorageEvent('storage', {key:'effects',
    newValue:JSON.stringify({strength:'${strength}', sound:${sound}, volume:42, offered:true})}))`)
}

async function start(page: Page, width: number, url: string) {
  await page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true })
  await page.setViewport({ width, height: width === 360 ? 800 : 844, mobile: width < 500, touch: true, scale: 1 })
  await motion(page, false)
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
    localStorage.setItem("effects", JSON.stringify({strength:"strong",sound:true,volume:42,offered:true}))
    window.AudioContext = class extends AudioContext {
      constructor(...args) { super(...args); window.atlasAudio = this }
    }
    window.starts = []
    window.maxActive = 0
    document.addEventListener("DOMContentLoaded", () => {
      new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node.id === "effect") starts.push(node.dataset.name)
        }
        maxActive = Math.max(maxActive, document.querySelectorAll("#effect").length)
      }).observe(document.documentElement, {childList:true})
    })
  ` })
  await page.goto(url)
  await page.waitFor(`!!document.querySelector('.atlas-world, .atlas-city-delivered')`)
  await Bun.sleep(350)
  assert.deepEqual(await page.eval("starts"), [], "old documents replayed")
}

/** Inspect real RGBA pixels, independently of the resolver's clip and mask list. */
async function inspect(page: Page, target: string, edge = false) {
  const result = await page.eval<{ ink: number; near: number; blocked: string[]; edge: string; pass: boolean }>(`(() => {
    const effect = document.querySelector('#effect'), c = effect.querySelector('canvas')
    const r = c.getBoundingClientRect()
    const t = document.querySelector('${target}').querySelector('.atlas-city-frame,.atlas-citadel-frame,.atlas-sheet-sigil').getBoundingClientRect()
    const pane = document.querySelector('.atlas-stage, .atlas-city-scroll').getBoundingClientRect()
    const labels = '.atlas-city-name,.atlas-citadel-name,.atlas-citadel-caption,.atlas-numbers,.atlas-city-copy,.atlas-city-head,.atlas-controls button,.atlas-city-delivered,.write,.tabbar'
    const masks = [...document.querySelectorAll(labels)].map(e => {
      const box = e.getBoundingClientRect()
      if (e.closest(".atlas-city-scroll")) {
        const top = Math.max(box.top, pane.top)
        box.height = Math.max(0, Math.min(box.bottom, pane.bottom) - top)
        box.y = top
      }
      return [e.className, box]
    })
      .filter(([,m]) => m.width && m.height)
    const inside = (x,y,b) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom
    const blocked = new Set()
    const data = c.getContext('2d').getImageData(0,0,c.width,c.height).data
    let ink = 0, near = 0
    for (let i=3; i<data.length; i+=4) {
      if (data[i] < 8) continue
      const j = i >> 2, x = r.left + (j%c.width+.5)*r.width/c.width, y = r.top + (Math.floor(j/c.width)+.5)*r.height/c.height
      ink++
      if (inside(x,y,t)) near++
      if (!inside(x,y,{left:pane.left-2,right:pane.right+2,top:pane.top-2,bottom:pane.bottom+2})) blocked.add("outside")
      for (const [name,m] of masks) if (inside(x,y,m)) blocked.add(name)
    }
    const p = effect.querySelector('p:not([data-sr-only])')?.getBoundingClientRect()
    const controls = [...document.querySelectorAll('.atlas-city-head > *')].map(e => [e.tagName, e.getBoundingClientRect()])
    if (p) for (const [name,m] of [...masks, ...controls]) {
      if (name === "atlas-city-head" && effect.dataset.edge && effect.dataset.still) continue
      if (p.left < m.right && p.right > m.left && p.top < m.bottom && p.bottom > m.top) blocked.add("words over "+name)
    }
    return {ink,near,blocked:[...blocked],edge:effect.dataset.edge||"",pass:getComputedStyle(effect).pointerEvents==="none"}
  })()`)
  assert.ok(result.ink > 8 && result.pass, JSON.stringify(result))
  assert.deepEqual(result.blocked, [], target)
  if (edge) {
    assert.match(result.edge, /^(top|bottom|left|right)$/)
    assert.equal(result.near, 0)
  } else {
    assert.equal(result.edge, "", target)
    assert.ok(result.near > 5, `no paint at ${target} ${JSON.stringify(result)}`)
  }
}

async function exercise(page: Page, width: number, inside: boolean) {
  const seen = Date.now() - 60_000
  const live = await fakeLive({
    user: [{ id: "me", name: "Olive", email: "", role: "owner", at: 1, feast: seen }],
    project: [god(project)],
    leader: [leader(hero, project, { quest: "q1" }), ...(inside ? [leader("Ash", project, { field: "Storage" })] : [])],
    quest: [
      ...(inside ? [quest(8, project, "pushing", { hero: "Ash", round: 2 })] : []),
      ...[2, 3].map(n => quest(n, project, "delivered", { hero, ended: seen })),
      ...Array.from({ length: inside ? 24 : 0 }, (_, i) => quest(i + 10, project, "delivered", { hero, round: 2, ended: seen - i - 1 })),
    ],
    task: [part(1, 1, "running"), part(1, 2, "waiting")],
  })
  const view = inside ? "city" : "world"
  const target = inside ? row : city
  const change = (state: string, extra = {}) => live.change("quest", "q1", { state, ...extra })
  const photo = async (label: string) => {
    if (shots) await page.shot(join(shots, `${width}-${view}-${label}.png`))
  }
  const begin = async (name: string) => {
    const label = `${view} ${width} ${name}`
    // Both stages record a completed lookup with no target as "away".
    const outcome = await page.waitFor(`document.querySelector('#effect[data-name="${name}"] canvas')?.width
      ? "canvas started" : (window.__ichorEffects.met().moments.${name}?.away ?? 0) > (window.beforeMoments.${name}?.away ?? 0)
        ? "dropped without a target" : false`, { interval: 15, label })
    assert.equal(outcome, "canvas started", label)
  }
  async function reset(audible = true) {
    await page.eval("starts.length = 0; window.__ichorEffects.resetStats(); window.beforeMoments = window.__ichorEffects.met().moments")
    // Count eligible sounds with Chromium's real context ready before the event.
    // atlas-effect-history separately exercises refused, suspended and late resumes.
    if (audible) {
      await page.eval("window.atlasAudio.resume()")
      assert.equal(await page.eval(`${status}.audio.state`), "running")
    }
  }
  async function check(names: string[], sounds = names.length) {
    await page.waitFor(`${idle} && ${status}.audio.state !== "running"`)
    await Bun.sleep(100)
    assert.deepEqual(await page.eval("starts"), names)
    assert.equal(await page.eval("maxActive"), 1)
    assert.equal(await page.eval(`${status}.audio.played`), sounds, names.join())
    assert.equal(await page.eval(`${status}.audio.coalesced`), 0)
    assert.ok(await page.eval(idle))
  }
  async function play(name: string, send: () => void, opts: {
    label?: string; at?: string; quiet?: boolean; edge?: boolean; still?: boolean
  } = {}) {
    await reset(!opts.quiet)
    const before = await page.eval(camera)
    send()
    await begin(name)
    await Bun.sleep(75)
    const at = await page.eval(camera)
    if (opts.edge || name === "vein" || name === "task") assert.equal(at, before)
    await Bun.sleep(opts.edge ? 210 : name === "delivered" ? 1420 : ["asks", "level", "stuck"].includes(name) ? 500 : 325)
    await inspect(page, opts.at ?? target, opts.edge)
    assert.equal(await page.eval(camera), at, name + " moved the view")
    await photo(opts.label ?? name)
    if (opts.still) {
      assert.ok(await page.eval(`!!document.querySelector('#effect[data-still] p:not([data-sr-only])')?.textContent`))
      const pixels = "document.querySelector('#effect canvas').toDataURL()"
      const first = await page.eval(pixels)
      await Bun.sleep(240)
      assert.equal(await page.eval(pixels), first)
      if (inside) {
        await page.eval("document.querySelector('.atlas-city-scroll').scrollTop = 800")
        await page.waitFor("!!document.querySelector('#effect[data-edge=top]')")
        assert.ok(await page.eval(`document.querySelector('#effect p:not([data-sr-only])')?.textContent === "With the Angel"`),
          "Offscreen Angel words missing")
        await inspect(page, row, true)
        await photo("scroll-edge")
        await page.eval("document.querySelector('.atlas-city-scroll').scrollTop = 0")
        await page.waitFor("!!document.querySelector('#effect:not([data-edge])')")
        await inspect(page, row)
      }
    }
    await check([name], opts.quiet ? 0 : 1)
  }
  try {
    await start(page, width, live.url + "/#w/Lantern" + (inside ? "/city/pages" : ""))
    if (inside) {
      await page.eval("document.querySelector('.atlas-city-delivered').click()")
      await page.waitFor("!!document.querySelector('.atlas-city-card')")
    }
    const finding = { n: 1, text: "Repair", weight: "must", rounds: [1], open: true }
    await play("wound", () => live.change("quest", "q2", { findings: [finding] }),
      { quiet: true, at: inside ? '.atlas-city-card[data-place="q2"]' : city, label: "before-tap" })
    assert.equal(await page.eval(`${status}.audio.created`), false)
    // Chromium expands touch targets near All Gods. Unlock audio without tapping navigation.
    const route = await page.eval("location.hash")
    await page.eval(`const pad = document.createElement("div")
      pad.style.cssText = "position:fixed;inset:0;z-index:999999"
      document.body.append(pad)`)
    await page.tap([100, 100])
    await page.eval("pad.remove()")
    await Bun.sleep(300)
    await page.waitFor(`${status}.audio.state === "suspended"`)
    assert.equal(await page.eval("location.hash"), route, "unlock tap left Atlas")
    assert.equal(await page.eval(`${status}.audio.played`), 0, "a missed sound replayed")
    // A new wish already has a city before a Leader picks it up.
    await play("posted", () => live.say("quest", quest(1, project, "posted", inside ? { hero } : {})),
      { at: inside ? row : '.atlas-city[data-place="city:outpost q1"][data-members~="q1"]' })
    await play("taken", () => change("planning", { hero }))
    change("working")
    await play("vein", () => live.change("task", "t1-1", { state: "done" }))
    await play("task", () => live.change("task", "t1-2", { state: "done" }))
    await play("judge", () => change("judging"))
    await play("back", () => change("working"))
    await play("wound", () => change("working", { findings: [finding] }))
    await play("healed", () => change("working", { findings: [] }))
    await play("stuck", () => change("stuck", { why: "Waiting" }))
    await play("level", () => live.change("leader", hero, { level: 4 }))
    await play("judge", () => change("judging"), { label: "review" })
    await play("passed", () => change("pushing"))
    await play("asks", () => change("asking", { why: "Ready?" }))
    change("pushing")
    await Bun.sleep(200)
    await play("delivered", () => change("delivered", { ended: Date.now() }))
    // The third first-try delivery emits a streak in the same update. Only the bloom wins.
    assert.ok(await page.eval("window.__ichorEffects.met().moments.streak?.newer"))
    await motion(page, true)
    await play("judge", () => change("judging"), { label: "still", still: true })
    await motion(page, false)
    if (!inside) await extras()
    else {
      // A Storage lookup times out in Pages. It must neither spend the feast
      // nor prevent the next Pages delivery from blooming on its own sigil.
      const feast = live.get("user", "me").feast
      live.change("quest", "q10", { state: "pushing", ended: undefined })
      await page.waitFor(`!!document.querySelector('.atlas-city-card[data-place="q10"][data-group="run"]')`)
      await reset(false)
      live.change("quest", "q8", { state: "delivered", ended: Date.now() })
      await Bun.sleep(2400)
      await check([])
      assert.equal(live.get("user", "me").feast, feast)
      const ended = Date.now()
      await play("delivered", () => live.change("quest", "q10", { state: "delivered", ended }),
        { at: '.atlas-city-card[data-place="q10"]', label: "after-storage" })
      assert.equal(live.get("user", "me").feast, ended)

      // A delivery at the citadel has no destination inside this city.
      await reset(false)
      live.say("quest", quest(9, project, "delivered", { ended: Date.now(), round: 2 }))
      await Bun.sleep(1350)
      await check([])
    }
    console.log(width, view, "live moments, geometry, protected labels, audio, still and cleanup passed")
  } finally { live.close() }

  async function extras() {
    // One live change emits both passed and asks. Then a mixed burst arrives while busy.
    await reset()
    change("push?")
    await begin("asks")
    live.say("quest", quest(4, project, "working", { hero }))
    live.say("quest", quest(5, project, "working", { hero }))
    change("stuck")
    const now = Date.now()
    live.change("quest", "q4", { state: "delivered", ended: now })
    live.change("quest", "q5", { state: "delivered", ended: now + 1 })
    live.change("leader", hero, { level: 5 })
    await begin("delivered")
    assert.match(await page.eval<string>("document.querySelector('#effect p').textContent"), /2 live/)
    await check(["asks", "delivered"])

    // A board card remains visible during the transition back to Atlas.
    await page.eval("location.hash = 'w/Lantern/board'")
    await page.waitFor(`!!document.querySelector('[data-quest="q1"]')`)
    await page.eval(`window.card = document.querySelector('[data-quest="q1"]').cloneNode(true)
      location.hash = 'w/Lantern'`)
    await page.waitFor("!!document.querySelector('.atlas-world')")
    await Bun.sleep(400)
    await page.eval(`card.style.cssText = "position:fixed;top:0;left:0;width:220px;height:80px;z-index:10"
      document.body.append(card)`)
    assert.ok(await page.eval("card.getBoundingClientRect().width > 0 && !!document.querySelector('.atlas-city')"))
    await settings(page, "wild")
    await play("judge", () => change("judging"), { label: "overlap" })
    await page.eval("card.remove()")
    await settings(page, "calm", false)
    await play("back", () => change("working"), { label: "calm", quiet: true })
    await settings(page, "none")
    await reset()
    change("judging")
    await page.waitFor(`${status}.audio.active === 1`)
    await check([], 1)
    await settings(page, "strong")

    // Zoom toward the opposite side of the stage and drag the city completely out of view.
    const [x,y,w,dir] = await page.eval<[number,number,number,number]>(`(() => {
      const r = document.querySelector('.atlas-stage').getBoundingClientRect()
      const t = document.querySelector('.atlas-city').getBoundingClientRect()
      const dir = t.left+t.width/2 < r.left+r.width/2 ? -1 : 1
      const x = r.left+r.width/2, y = r.top+r.height*.35
      for (let i=0;i<2;i++) document.querySelector('.atlas-stage').dispatchEvent(
        new WheelEvent('wheel',{clientX:x-dir*r.width*.4,clientY:y,deltaY:-400,cancelable:true}))
      return [x,y,r.width,dir]
    })()`)
    await Bun.sleep(180)
    for (let i = 0; i < 3; i++) {
      await page.drag([[x-dir*w*.4,y],[x+dir*w*.4,y]], { steps: 8 })
    }
    await Bun.sleep(450)
    await play("back", () => change("working"), { label: "edge", edge: true })
    await page.eval("document.querySelector('.atlas-ctrl-whole').click()")
    await Bun.sleep(450)

    await reset()
    change("judging")
    await begin("judge")
    change("working")
    await page.waitFor(`${status}.queued === 1`)
    await page.eval(`Object.defineProperty(document,'hidden',{configurable:true,value:true})
      document.dispatchEvent(new Event('visibilitychange'))`)
    await check(["judge"])
    await page.eval("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))")
    await begin("back")
    await check(["judge", "back"], 1)
    await reset()
    change("judging")
    await begin("judge")
    await page.eval("location.hash = 'w/Lantern/board'")
    await page.waitFor(idle, { timeout: 600 })
    await Bun.sleep(500)
    await page.eval(`window.framesLeft=0
      const request = window.requestAnimationFrame.bind(window)
      window.requestAnimationFrame = f => { framesLeft++; return request(f) }`)
    await Bun.sleep(1200)
    assert.ok(await page.eval("framesLeft < 5 && " + idle), "animation work after leaving Atlas")
  }
}

const threshold = process.env.ICHOR_PERF ? 55 : 30
async function performanceRun(page: Page) {
  const world = madeUpWorld({ cities: 20, quests: 150 })
  const q = world.quests.find(q => q.state !== "delivered")!
  const live = await fakeLive({
    user: [{ id: "me", name: "Olive", email: "", role: "owner", at: 1, feast: Date.now() }],
    project: [{ ...world.project }], leader: world.leaders.map(l => ({ ...l })),
    quest: world.quests.map(item => item === q ? { ...item, state: "working", hero: undefined } : { ...item }),
    task: world.tasks.map(t => ({ ...t })),
  })
  try {
    await page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true })
    await page.setViewport({ width: 390, height: 640, scale: 2, mobile: true, touch: true })
    await motion(page, false)
    await page.goto(live.url + "/#w/" + world.project.id)
    await page.waitFor("document.querySelectorAll('.atlas-city').length === 20")
    await settings(page, "strong", false)
    // Measure motion on an open map, after its fonts, artwork and initial layout settle.
    await page.eval(`(async () => {
      await document.fonts.ready
      await Promise.all([...document.querySelectorAll('.atlas-world img')].map(img => img.decode()))
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
    })()`)
    await page.cdp("Emulation.setCPUThrottlingRate", { rate: 4 })
    await Bun.sleep(200)
    live.change("quest", q.id, { state: "delivered", ended: Date.now(), round: 2 })
    await page.waitFor("!!document.querySelector('#effect[data-name=delivered] canvas')")
    const mistState = "getComputedStyle(document.querySelector('.atlas-mist')).animationPlayState"
    assert.equal(await page.eval(mistState), "paused", "pause scenery during the delivery")
    const [x,y] = await page.eval<[number,number]>(`(() => {
      const stage = document.querySelector('.atlas-stage').getBoundingClientRect()
      const world = document.querySelector('.atlas-world')
      const effect = document.querySelector('#effect canvas')
      window.samples = []
      const frame = now => {
        if (!effect.isConnected || !window.samples) return
        const m = new DOMMatrix(getComputedStyle(world).transform)
        samples.push([now,m.e,Math.hypot(m.a,m.b)])
        requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
      return [stage.left+stage.width/2,stage.top+stage.height*.4]
    })()`)
    // CDP waits for each touch event at 4x CPU. Finish both gestures within the bloom.
    await page.drag([[x+28,y],[x-28,y-15]], { steps: 3, delayMs: 8 })
    await page.pinch([[x-40,y],[x+40,y]], [[x-64,y],[x+64,y]], { steps: 5, delayMs: 8 })
    await page.waitFor("samples.length >= 31 || !document.querySelector('#effect')")
    const perf = await page.eval<{ fps: number; frames: number; pan: number; zoom: number; max: number; overflow: number }>(`(() => {
      const data = samples
      window.samples = null
      const xs = data.map(s=>s[1]), zs = data.map(s=>s[2])
      const times = data.slice(1).map(([t],i)=>t-data[i][0])
      return {fps:1000*times.length/(data.at(-1)[0]-data[0][0]), frames:times.length,
        pan:Math.max(...xs)-Math.min(...xs),zoom:Math.max(...zs)/Math.min(...zs),
        max:Math.max(...times),overflow:document.documentElement.scrollWidth-innerWidth}
    })()`)
    console.log("20 cities, 150 quests, 390x640, 4x CPU during bloom", perf, "minimum fps", threshold)
    assert.ok(perf.overflow <= 0)
    await page.waitFor(idle)
    assert.equal(await page.eval(mistState), "running", "resume scenery after the delivery")
    // A stalled host can exhaust the bloom before the pinch. Never count idle
    // frames or combine the frame rate of one run with movement from another.
    if (!(perf.frames >= 30 && perf.pan > 20 && perf.zoom > 1.15)) return 0
    return perf.fps
  } finally {
    live.close()
    await page.cdp("Emulation.setCPUThrottlingRate", { rate: 1 })
  }
}

for (const width of shots || required ? [360, 390, 1440] : [390]) {
  for (const inside of [false, true]) await withPage(page => exercise(page, width, inside))
}
await within("Atlas pan and pinch during delivery at 4x CPU", threshold, () => withPage(performanceRun),
  { mode: "at least", tries: 4, maxMs: 60_000 })
console.log("Chromium emulation only. Safari, physical iPhone audio and speaker loudness were not tested.")
