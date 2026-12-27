/** A phone opens the requested pane first. History fills automatically and a tab switch keeps the same editor. */
import { strict as assert } from "node:assert"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"
import { pickQuestSigil } from "../../src/web/game/kit/sigil-art.tsx"

const title = "Repair the phone keyboard"
const original = pickQuestSigil({ title, tone: "run" })
const delivered = pickQuestSigil({ title, tone: "done" })
assert.deepEqual(delivered, { ...original, state: "live" })
assert.equal(pickQuestSigil({ title, subject: "map" }).subject, "map")
assert.equal(pickQuestSigil({ title, sigil: { subject: "eye", act: "seek", ground: "tile" } }).subject, "eye")
assert.deepEqual(pickQuestSigil({ title, tone: "run" }), original)

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("No Chromium available for phone opening checks.")
  process.exit(0)
}
const now = Date.now()
const messages = Array.from({ length: 90 }, (_, i) => {
  const id = "opening-" + i
  return { kind: "message", id, doc: { id, project: project.id, from: "god", text: "Update " + i, at: now - (100 - i) * 1000 } }
})
const app = await startIchor({ docs: [{ kind: "project", id: project.id, doc: project }, ...messages] })
try {
  for (const width of [360, 390]) {
    await withPage({ chromeBin, viewport: { width, height: 800, touch: true, mobile: true, scale: 1 } }, async page => {
      const root = "w/" + project.id
      const tab = async (view: string) => {
        const point = await page.eval<[number, number]>(`(() => {
          const r = document.querySelector('.mn-phonebar [data-nav="${root}/${view}"]').getBoundingClientRect()
          return [r.x + r.width/2, r.y + r.height/2]
        })()`)
        await page.tap(point)
        await page.waitFor(`!!document.querySelector('.app[data-view="${view}"]')`)
      }
      // Sign-in visits the default chat. Start a fresh document on the board
      // so this measures a direct opening, never a switch from a mounted chat.
      await app.signIn(page)
      await page.goto("about:blank")
      await page.goto(app.url + "/#" + root + "/board")
      await page.waitFor('!!document.querySelector(".gb-topbar-tabs")')
      assert.equal(await page.eval('!!document.querySelector(".chatpane")'), false, "phone built hidden chat")
      await page.eval(`new MutationObserver((_, observer) => {
        const rows = document.querySelectorAll('.gchat-item[data-msg]')
        if (!rows.length) return
        window.firstRows = rows.length
        window.lastRow = rows[rows.length-1]
        observer.disconnect()
      }).observe(document.body, { childList:true, subtree:true })`)
      await tab("chat")
      await page.waitFor('document.querySelectorAll(".gchat-item[data-msg]").length === 90')
      const first = await page.eval<number>("window.firstRows")
      assert.ok(first > 0 && first < 90, "long history blocked the opening frame")
      assert.equal(await page.eval('window.lastRow === document.querySelector(\'[data-msg="opening-89"]\')'), true)
      await page.waitFor('(() => { const b=document.querySelector(".chatpane .chat");return b.scrollHeight-b.clientHeight-b.scrollTop <= 2 })()')
      await page.eval('window.editor = document.querySelector(".chatpane textarea"); editor.focus()')
      await page.cdp("Input.insertText", { text: "Keep my draft" })
      await page.eval("editor.blur()")
      await page.waitFor('document.querySelector(".mn-ptab")?.getClientRects().length')
      await tab("board")
      // A hidden pane must still receive live edits while its parent props are unchanged.
      const text = "Edited from another device at " + width
      app.ts.seed("message", { ...messages.at(-1)!.doc, text })
      await page.waitFor(`document.querySelector('[data-msg="opening-89"]')?.textContent.includes(${JSON.stringify(text)})`)
      await tab("chat")
      assert.equal(await page.eval('editor === document.querySelector(".chatpane textarea") && editor.value === "Keep my draft"'), true)
      await page.reload()
      await page.waitFor('document.querySelector(".chatpane textarea")?.value === "Keep my draft"')
      assert.equal(await page.eval('!!document.querySelector(".gb-topbar-tabs")'), false, "phone built hidden board")
      await page.setViewport("desktop")
      await page.waitFor('!!document.querySelector(".gb-topbar-tabs")?.getClientRects().length && document.querySelector(".chatpane")?.getClientRects().length')
      console.log(width, "px first rows", first, "then all 90. Draft, live edit, last row, scroll and desktop panes passed.")
    })
  }
} finally { await app.close() }
