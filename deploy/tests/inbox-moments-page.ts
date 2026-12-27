/** Real visible and offscreen Inbox updates with an open draft. See also caption-position.ts. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { MOMENT_INFO } from "../../src/web/effects/types.ts"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("SKIP Inbox moments, Chromium unavailable")
  process.exit(process.argv.includes("--require-browser") ? 1 : 0)
}
const shots = process.env.INBOX_SHOTS
if (shots) mkdirSync(shots, { recursive: true })
const before = process.argv.includes("--capture-before")
const finding = { findings: [{ n: 1, weight: "must", open: true, text: "Restore the missing heading" }] }
await withPage(async page => {
  await page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true })
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
    'localStorage.setItem("effects", JSON.stringify({strength:"strong", offered:true, sound:false}))' })
  for (const width of [360, 390, 1440]) {
    const mobile = width < 500
    const live = await fakeLive({
      project: [god("Lantern")], leader: [leader("Ash", "Lantern")],
      quest: [
        ...["Beacon", "Juniper", "Kestrel"].map((title, i) =>
          quest(i + 1, "Lantern", "working", { title, hero: "Ash" })),
        ...Array.from({ length: 8 }, (_, i) => quest(51 + i, "Lantern", i === 0 ? "judging" : "working", {
          title: "Weekly report " + (i + 1), questions: [{
            id: "report" + i, n: 1, thread: "thread" + i, server: "test", who: "leader", kind: "asked", state: "open", at: Date.now()-60000+i,
            parts: [{ text: "Which format?", choices: ["Markdown", "Text"] }, { text: "What should we call the report?", choices: [] }],
          }],
        })),
      ],
    })
    try {
      await page.setViewport({ width, height: 844, mobile, touch: mobile, scale: 1 })
      await page.goto(live.url + "/#inbox")
      await page.waitFor('document.hasFocus() && document.querySelectorAll(".ib-item .gask-part-input").length>=6')
      await page.eval(`window.editor=document.querySelector(".ib-item .gask-part-input"); editor.focus()`)
      await page.keys("keep this draft")
      await page.eval('editor.setSelectionRange(5,9)')
      const layout = '[".ib-page",".mn-phonebar",".ib-item"].map(s=>{const r=document.querySelector(s)?.getBoundingClientRect();return r&&[r.x,r.y,r.width,r.height]})'
      const initial = await page.eval(layout)
      await page.eval('Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false}); dispatchEvent(new Event("blur"))')
      // Replay both the card being answered and a quest absent from the Inbox.
      assert(await page.eval(`editor.closest(".ib-item").dataset.quest === "q51" && editor.getBoundingClientRect().top < innerHeight`))
      live.change("quest", "q51", finding)
      live.change("quest", "q1", finding)
      await Bun.sleep(350)
      assert(await page.eval('!document.querySelector(".effect-scene, [data-effect-caption]")'))
      await page.eval('delete document.hasFocus; dispatchEvent(new Event("focus"))')
      await Bun.sleep(410)
      if (shots) await page.shot(shots + "/" + width + "-replay.png")
      if (before) {
        console.log(width,"before",await page.eval('[!!document.querySelector(".effect-scene"),document.querySelector("[data-effect-caption]")?.innerText]'))
        continue
      }
      assert(await page.eval('!document.querySelector(".effect-scene")'), "a visible Inbox card must not launch a separate animation")
      const verify = async (name: "wound" | "back" | "stuck", title: string, id: number) => {
        await page.waitFor(`document.querySelector('[data-effect-caption][data-moment="${name}"][data-quest="q${id}"] canvas')`, { timeout: 18000 })
        await Bun.sleep(350)
        const details = await page.eval<{ text: string; label: string; size: number[]; count: number; blocked: boolean; dim: boolean; draft: boolean; fits: boolean; moving: boolean }>(`(() => {
          const c=document.querySelector("[data-effect-caption]"), a=c.querySelector("canvas"), r=c.getBoundingClientRect()
          const b=a.getBoundingClientRect()
          const overlaps=[...document.querySelectorAll(".ib-page :is(button, input, textarea, select, summary, :focus), .mn-phonebar")].some(el=>{
            const f=el.getBoundingClientRect()
            return f.width && f.height && r.top<f.bottom && r.bottom>f.top && r.left<f.right && r.right>f.left
          })
          return { text:c.innerText,label:c.querySelector("strong")?.innerText,size:[b.width,b.height],count:document.querySelectorAll("[data-effect-caption]").length,
            blocked:getComputedStyle(a).pointerEvents!=="none" || overlaps,
            dim:!!document.querySelector(".effect-scene") || getComputedStyle(document.querySelector(".ib-page")).opacity!=="1",
            draft:document.activeElement===editor && editor.value==="keep this draft" && editor.selectionStart===5 && editor.selectionEnd===9,
            fits:r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=visualViewport.height && c.scrollWidth<=c.clientWidth,
            moving:a.getAnimations().length>0 }
        })()`)
        console.log(width, name, JSON.stringify(details))
        assert.equal(details.count, 1)
        assert.equal(details.label, name === "back" ? "Working" : MOMENT_INFO[name].label)
        assert.equal(await page.eval('document.querySelectorAll("[data-effect-caption] strong").length'), 1)
        assert.ok(details.size[0]! >= 120 && details.size[1]! >= 60)
        assert.ok(details.draft && details.fits && !details.dim && !details.blocked)
        assert.ok(details.text.includes(title) && details.text.includes("#"+id))
        assert.deepEqual(await page.eval(layout), initial)
        if (shots) await page.shot(shots + "/" + width + "-" + name + "-" + id + ".png")
        return details
      }
      const first = await verify("wound","Weekly report 1",51)
      assert.ok(first.moving && /problem|finding/i.test(first.text))
      await verify("wound","Beacon",1)
      live.change("quest","q51",{ state:"working", findings: [...finding.findings, { ...finding.findings[0]!, n: 2 }] })
      live.change("quest","q2",{ state:"stuck",why:"Worker timeout" })
      const second = await verify("back","Weekly report 1",51)
      assert.match(second.text,/problem.*back/s)
      const third = await verify("stuck","Juniper",2)
      assert.match(third.text,/stuck/i)
      await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
      live.change("quest","q3",finding)
      const still = await verify("wound","Kestrel",3)
      assert.ok(!still.moving)
      await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] })
      await page.keys("my")
      assert(await page.eval('editor.value==="keep my draft"'))
      const point = await page.eval<[number,number]>(`(() => {
        window.choice=editor.closest(".ib-item").querySelector(".gask-choice")
        const r=choice.getBoundingClientRect()
        return [(r.left+r.right)/2,(r.top+r.bottom)/2]
      })()`)
      if (mobile) await page.tap(point)
      else for (const type of ["mousePressed","mouseReleased"]) await page.cdp("Input.dispatchMouseEvent", { type, x: point[0], y: point[1], button: "left", clickCount: 1 })
      await page.waitFor('choice.getAttribute("aria-pressed")==="true"')
      await page.eval('dispatchEvent(new StorageEvent("storage",{key:"effects",newValue:JSON.stringify({strength:"none",offered:true})}))')
      assert(await page.eval('!document.querySelector("[data-effect-caption]")'))
    } finally { await live.close() }
  }
})
