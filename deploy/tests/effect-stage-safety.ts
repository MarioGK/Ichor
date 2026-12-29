/** Drive the real live stream. Check the painted bitmap independently of the stage's masks. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Stage safety unproven. Chromium unavailable.")
  process.exit(process.argv.includes("--require-browser") ? 1 : 0)
}

// Without a lockfile Ichor skips dependency setup, but fakeLive bundles the real page.
const root = `${import.meta.dir}/../..`
if (process.env.ICHOR_PROOF && !existsSync(`${root}/node_modules`)) {
  const setup = Bun.spawnSync([process.execPath, "install", "--no-save", "--ignore-scripts"], { cwd: root, stdout: "inherit", stderr: "inherit" })
  if (!setup.success) throw new Error("Could not prepare the browser proof dependencies")
}

const status = "window.__ichorEffects.status()"
const canvas = 'document.querySelector("#effect canvas")'
const reaction = (kind: string) => `[...document.querySelectorAll('canvas.quest-reaction-overlay[data-reaction-kind="${kind}"]:not([data-reaction-notice])')].at(-1)`
const idle = `!${canvas} && !document.querySelector(".quest-reaction-overlay,.impact-overlay") && !${status}.playing && !${status}.queued`
const hidden = (value: boolean) => `Object.defineProperty(document,"hidden",{configurable:true,value:${value}})
  document.dispatchEvent(new Event("visibilitychange"))`
const playing = (name: string) => `${status}.playing === "${name}" && ${canvas}?.width`
const draft = "document.activeElement === editor && editor.value === 'keep this draft' && editor.selectionStart === 5 && editor.selectionEnd === 9"

async function inspect(page: Page, container: string, masks: string) {
  const result = await page.eval<{ ink: number; errors: string[] }>(`(() => {
    const c = ${canvas}, r = c.getBoundingClientRect(), vv = visualViewport
    const bounds = document.querySelector('${container}').getBoundingClientRect()
    const errors = new Set()
    const caption = document.querySelector("#effect p:not([data-sr-only])")?.getBoundingClientRect()
    const blocked = [...document.querySelectorAll('${masks}')].map(e => e.getBoundingClientRect()).filter(b => b.width && b.height)
    for (const box of [r, caption].filter(Boolean)) {
      if (box.x < Math.max(bounds.left,vv.offsetLeft)-1 || box.right > Math.min(bounds.right,vv.offsetLeft+vv.width)+1 ||
          box.y < Math.max(bounds.top,vv.offsetTop)-1 || box.bottom > Math.min(bounds.bottom,vv.offsetTop+vv.height)+1) errors.add("bounds")
    }
    if (caption && blocked.some(m => caption.left < m.right && caption.right > m.left && caption.top < m.bottom && caption.bottom > m.top)) errors.add("caption")
    const pixels = c.getContext("2d").getImageData(0,0,c.width,c.height).data
    let ink = 0
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] < 8) continue
      ink++
      const j = i >> 2, x = r.left + (j % c.width + .5)*r.width/c.width, y = r.top + (Math.floor(j/c.width)+.5)*r.height/c.height
      if (blocked.some(m => x >= m.left && x <= m.right && y >= m.top && y <= m.bottom)) errors.add("paint")
    }
    if (getComputedStyle(c).pointerEvents !== "none") errors.add("input")
    return {ink, errors:[...errors]}
  })()`)
  assert.deepEqual(result.errors, [], container)
  assert.ok(result.ink > 8, JSON.stringify(result))
  console.log(container, result)
}

for (const width of [360, 390, 1440]) {
  const live = await fakeLive({
    project: [god("Lantern")],
    leader: [leader("Ash", "Lantern", { quest: "q1" })],
    quest: [1, 2, 3].map(n => quest(n, "Lantern", "working", { hero: "Ash", round: 2 })),
  })
  const update = (state: string) => live.change("quest", "q1", { state })
  try {
    await withPage({}, async page => {
      await page.setViewport({ width, height: 800, scale: 1, mobile: width < 500, touch: width < 500 })
      const motion = (reduce: boolean) => page.cdp("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }],
      })
      await motion(false)
      await page.cdp("Page.bringToFront")
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
        window.received = []
        window.WebSocket = class extends WebSocket {
          set onmessage(fn) {
            super.onmessage = event => {
              fn.call(this,event)
              const message = JSON.parse(event.data)
              if (message.kind === "quest") received.push(message.doc)
            }
          }
        }
      ` })
      await page.goto(live.url + "/#w/Lantern")
      await page.waitFor('!!document.querySelector(".gchat .write textarea") && !!document.querySelector(".gchat [data-quest=q1]")')
      await page.eval(`
        window.starts = []
        window.peak = 0
        new MutationObserver(records => {
          for (const record of records) for (const node of record.addedNodes)
            if (node.id === "effect") starts.push(node.dataset.name)
            else if (node.matches?.(".quest-reaction-overlay:not([data-reaction-notice])")) starts.push(node.dataset.reactionKind)
          peak = Math.max(peak,document.querySelectorAll("#effect").length)
        }).observe(document.documentElement,{childList:true})
        window.editor = document.querySelector(".gchat .write textarea")
        editor.focus()
      `)
      await page.keys("keep this draft")
      await page.eval("editor.setSelectionRange(5,9)")
      update("judging")
      await page.waitFor(playing("judge"))
      await Bun.sleep(400)
      await inspect(page, ".gchat", ".gchat-head,.gchat-qrow-main,.gchat-qrow-end,.gchat button,.write,.tabbar,.mn-phonebar")
      assert.ok(await page.eval(draft))
      await page.keys("my")
      assert.ok(await page.eval("document.activeElement === editor && editor.value === 'keep my draft'"))
      update("working")
      update("stuck")
      await page.waitFor(`${status}.playing !== "judge" && !document.querySelector(".impact-overlay")`)
      await page.waitFor(`${status}.playing === "stuck" && ${reaction("blocking")}?.style.width &&
        !!document.querySelector('.gchat [data-quest=q1][data-state=stuck][data-reaction=blocking]')`)
      assert.ok(await page.eval("document.activeElement === editor && editor.value === 'keep my draft'"))
      await page.eval(hidden(true))
      await page.waitFor(idle)
      assert.deepEqual(await page.eval("starts"), ["judge", "blocking"])
      const ended = Date.now() - 100
      for (const n of [2, 3]) live.change("quest", "q" + n, { state: "delivered", ended: ended + n })
      await page.waitFor('received.filter(q => q.state === "delivered").length === 2')
      await page.waitFor('[2,3].every(n=>document.querySelector(".gchat [data-quest=q"+n+"][data-state=delivered]"))')
      assert.ok(await page.eval(idle))
      await motion(true)
      await page.eval(hidden(false))
      // Still frames may overlap. Check the newest canvas against its own row.
      const delivery = reaction("delivery")
      for (const n of [2, 3]) {
        await page.waitFor(`(() => {
          const row = document.querySelector('.gchat [data-quest=q${n}][data-state=delivered][data-reaction=delivery][data-reaction-still]')
          const c = ${delivery}
          if (!row || !c?.width || ${status}.played.at(-1)?.questId !== "q${n}") return false
          const r = row.getBoundingClientRect(), b = c.getBoundingClientRect()
          return b.top >= r.top-1 && b.bottom <= r.bottom+1 &&
            c.getContext("2d").getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4===3 && v>8)
        })()`, { label: "still delivery on q" + n })
      }
      const bitmap = await page.eval(`${delivery}.toDataURL()`)
      await Bun.sleep(240)
      assert.equal(await page.eval(`${delivery}.toDataURL()`), bitmap)
      // Captions keep their own reading clock. Dismiss earlier updates in order.
      for (const n of [2, 3]) {
        await page.waitFor(`(() => {
          const cap = document.querySelector(".god-cap")
          if (!cap) return false
          if (cap.dataset.moment !== "delivered") {
            cap.querySelector("[data-god-caption-dismiss]").click()
            return false
          }
          const state = cap.dataset.godCaption === "folded" ? "Delivered" : "#${n} delivered"
          return cap.dataset.quest === "q${n}" && cap.querySelector("[data-effect-state]").textContent === state
        })()`, { label: "named delivery caption for q" + n })
        assert.equal(await page.eval('document.querySelectorAll(".effect-words").length'), 0)
        await page.eval('document.querySelector("[data-god-caption-dismiss]").click()')
      }
      await page.waitFor(idle)
      await page.eval(hidden(true))
      await page.eval(hidden(false))
      await Bun.sleep(500)
      assert.deepEqual(await page.eval("starts"), ["judge", "blocking", "delivery", "delivery"])
      assert.ok(await page.eval("editor.value === 'keep my draft'"))
      await motion(false)
      update("asking")
      await page.waitFor(`${status}.playing === "asks" && ${reaction("decision")}?.style.width &&
        !!document.querySelector('.gchat [data-quest=q1][data-state=asking][data-reaction=decision]')`)
      update("judging")
      await page.waitFor(playing("judge"))
      await page.eval('location.hash = "w/Lantern/board"')
      await page.waitFor(`${idle} && !!document.querySelector(".gb-row")`)

      // A fixed clipping ancestor makes the same partial row and active form
      // reproducible across board layouts, without exposing a stage test API.
      await page.eval(`
        document.querySelector(".app").style.display = "none"
        const pane = document.createElement("section")
        pane.id = "pane"
        pane.style.cssText = "position:fixed;left:12px;right:12px;top:100px;height:180px;overflow:hidden"
        pane.innerHTML = '<article data-news-quest="q1" style="height:120px;margin-top:-24px"><button style="position:absolute;right:4px;top:8px;height:48px;width:86px">Answer</button></article><form style="height:80px"><textarea></textarea></form>'
        document.body.append(pane)
        window.editor = pane.querySelector("textarea")
        editor.focus()
        // Simulate the keyboard lifting the lower edge into the pane.
        Object.defineProperty(visualViewport, "height", {configurable:true,value:230})
        visualViewport.dispatchEvent(new Event("resize"))
        starts.length = 0
      `)
      await page.keys("keep this draft")
      await page.eval("editor.setSelectionRange(5,9)")
      // Findings still use the generic stage on a clipped news row. A plan
      // decision now belongs to its quest card, exercised above.
      live.change("quest", "q1", { findings: [{ n: 1, weight: "must", rounds: [2], open: true, text: "Check the draft" }] })
      await page.waitFor(playing("wound"))
      live.change("leader", "Ash", { level: 4 })
      live.change("quest", "q1", { state: "delivered", ended: Date.now() })
      await page.waitFor(`${status}.queued === 2`)
      await Bun.sleep(240)
      await inspect(page, "#pane", "#pane button,#pane form")
      assert.ok(await page.eval(draft))
      // No visible quest card here. The delivery gets a notice before the
      // level starts, without a second generic blast on the news row.
      await page.waitFor(playing("level"))
      assert.deepEqual(await page.eval(`${status}.played.slice(-3).map(p=>p.name)`), ["wound", "delivered", "level"])
      assert.deepEqual(await page.eval("starts"), ["wound", "level"])
      assert.equal(await page.eval("peak"), 1)
      await page.eval(`editor.form.style.cssText = "position:absolute;inset:0"`)
      await page.waitFor(`(() => {
        const c = ${canvas}
        return !!document.querySelector("#effect p[data-sr-only][role=status]") &&
          c.getContext("2d").getImageData(0,0,c.width,c.height).data.every(v => !v)
      })()`, { label: "only accessible status remains when the form fills the pane" })
      assert.ok(await page.eval(draft))
      await page.eval(hidden(true))
      await page.waitFor(idle)
      console.log(width, "single stage, selection, typing, replay, still, navigation and delivery order passed")
    })
  } finally { live.close() }
}
