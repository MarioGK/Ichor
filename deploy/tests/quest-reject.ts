/** A misaddressed quest can leave the queue without erasing its history or starting another turn. */
import assert from "node:assert/strict"
import type { Quest, Question } from "../../src/types.ts"
import { byKey, project } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Quest rejection skipped (Chromium unavailable).")
  process.exit(0)
}

const now = Date.now()
const question: Question = {
  id: "transcript", n: 1, who: "leader", thread: "test", server: "test",
  at: now - 10_000, kind: "asked", state: "open", about: "other",
  parts: [{ text: "Where should transcripts appear?", choices: ["In chat", "In the report"] }],
}
const q: Quest = {
  id: "transcribe", n: 421, project: project.id, round: 1, state: "planning", at: now - 20_000,
  title: "Send voice messages as text", goal: "Transcribe incoming audio",
  questions: [question, { ...question, id: "second", n: 2, thread: "different", at: now - 9_000 }],
}
const plan = byKey.asking!
const app = await startIchor({ docs: [
  { kind: "project", id: project.id, doc: project },
  { kind: "quest", id: q.id, doc: q },
  { kind: "quest", id: plan.id, doc: plan },
] })
const read = (id: string) => app.ts.get<Quest>("quest", id)!
try {
  await withPage({ viewport: "phone" }, async page => {
    const el = (selector: string) => `document.querySelector('${selector}')`
    const target = '[data-question="transcript"] [data-reject-quest]'
    const confirm = '[data-confirm-reject]'
    async function tap(selector: string) {
      await page.waitFor(`${el(selector)} && !${el(selector)}.disabled`, { label: selector, timeout: 3000 })
      const point = await page.eval<[number,number]>(`(() => {
        const target = ${el(selector)}
        target.scrollIntoView({ block: "center", behavior: "instant" })
        const {x, y, width, height} = target.getBoundingClientRect()
        const point = [x + width / 2, y + height / 2]
        if (height < 44 || width < 44 || !target.contains(document.elementFromPoint(...point))) throw Error("Covered or too small: " + target.outerHTML.slice(0, 140))
        return point
      })()`)
      await page.tap(point)
    }
    for (const width of [360,390]) {
      await page.setViewport({ width, height: width === 360 ? 740 : 844, mobile: true, touch: true })
      await app.signIn(page, "inbox")
      await page.waitFor(`!!${el('[data-question="transcript"]')}`)
      if (width === 360) {
        await page.eval(`location.hash = "#w/${project.id}/quest/${q.id}"`)
        await page.waitFor(`document.querySelectorAll(".gq-page [data-question]").length === 2`)
        assert.equal(await page.eval(`document.querySelectorAll(".gq-page [data-reject-quest]").length`), 1)
        await tap(".gq-page [data-reject-quest]")
        await tap('[data-keep-quest]')
        await page.waitFor(`!${el(confirm)}`)
        assert.deepEqual(read(q.id).questions!.map(x => x.state), ["open", "open"])
        assert.equal(read(q.id).state, "planning")
        console.log("360px quest detail: two open questions, one rejection and both questions still open after Cancel.")
        await page.eval(`location.hash = "#inbox"`)
        await page.waitFor(`!${el(".gq-page")} && !!${el(target)}`)
      }
      await tap(target)
      await page.waitFor(`!!${el(confirm)}`)
      assert.ok(await page.eval(`document.querySelector('[role=dialog]').textContent.includes('#421') && document.documentElement.scrollWidth <= innerWidth`))
      assert.equal(read(q.id).state, "planning")
      await Bun.sleep(320)
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/reject-" + width + ".png")
      if (width === 360) {
        await tap('[data-keep-quest]')
        await page.waitFor(`!${el(confirm)}`)
        assert.equal(read(q.id).questions![0]!.state, "open")
        console.log("360px touch: Cancel kept the quest and its questions open.")
      } else {
        await tap(confirm)
        await page.waitFor(`!${el(confirm)} && !${el('[data-question]')} && !!${el('[data-decision]')}`)
        await page.reload()
        await page.waitFor(`!!${el('[data-decision]')}`)
        assert.equal(read(q.id).state, "stopped")
        assert.deepEqual(read(q.id).questions!.map(x => x.state), ["closed", "closed"])
        assert.equal(read(plan.id).state, "asking")
        console.log("390px touch: Reject stopped one quest, closed both questions and kept the unrelated plan pending after reload.")
      }
    }
    await page.setViewport({ width:1440, height:900, mobile:false, touch:false })
    const row = '[data-decision] [data-reject-quest]'
    await page.waitFor(`!!${el(row)}`)
    await page.eval(`${el(row)}.focus()`)
    await page.press("F10", { shift: true })
    await page.waitFor(`!!${el('.context-menu [data-action=decline]')}`)
    await page.eval(`${el('.context-menu [data-action=decline]')}.click()`)
    await page.waitFor(`!!${el(confirm)}`)
    await Bun.sleep(320)
    if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/reject-1440.png")
    await page.press("Escape")
    await page.waitFor(`!${el(confirm)}`)
    assert.equal(read(plan.id).state, "asking")
    await page.eval(`${el(row)}.click()`)
    await page.waitFor(`!!${el(confirm)}`)
    await page.eval(`${el(confirm)}.click()`)
    await page.waitFor(`!${el(confirm)} && !${el(row)}`)
    for (let i = 0; i < 60 && read(plan.id).state !== "stopped"; i++) await Bun.sleep(50)
    assert.equal(read(plan.id).state, "stopped")
    console.log("1440px: Context menu opened confirmation, Escape cancelled and the plan was rejected only after confirmation.")
  })
} finally { await app.close() }
