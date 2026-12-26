/** A recovered tool request can be finished, reloaded and sent by touch in the owner's Inbox. */
import assert from "node:assert/strict"
import { formatAnswerForAgent, parsePendingRequests } from "../../src/ask.ts"
import type { Quest, Question } from "../../src/types.ts"
import { byKey, project } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Inbox touch skipped (Chromium unavailable).")
  process.exit(0)
}

const recovered = parsePendingRequests([{ input: { questions: [
  { question: "Which format?", options: [{ label: "Markdown", recommended: true }, { label: "Text" }] },
  { question: "Which fields?", options: ["Title", "Date", "Tags"], multiSelect: true },
  { question: "What should the report be called?" },
] } }], 3)
assert.ok(recovered)
const now = Date.now()
const first: Question = {
  id: "report", n: 1, who: "leader", thread: "report-thread", server: "test",
  at: now - 60_000, kind: "asked", state: "open", ...recovered,
}
const second: Question = {
  ...first, id: "intro", n: 2, thread: "intro-thread", at: now - 30_000,
  parts: [{ text: "How should the report start?", choices: ["Summary", "Timeline"] }],
}
const quest: Quest = {
  id: "weekly", n: 12, project: project.id, round: 1, state: "working", at: now - 120_000,
  title: "Export weekly updates", goal: "Share a report", questions: [first, second],
}
const app = await startIchor({ docs: [
  { kind: "project", id: project.id, doc: project },
  { kind: "quest", id: quest.id, doc: quest },
  { kind: "quest", id: byKey.asking!.id, doc: byKey.asking! },
] })

async function saved(id: string, text: string) {
  const find = () => app.ts.get<Quest>("quest", quest.id)?.questions?.find(q => q.id === id)
  for (let i = 0; i < 100 && find()?.state !== "answered"; i++) await Bun.sleep(40)
  const q = find()
  assert.equal(q?.state, "answered")
  assert.equal(q.by, "owner")
  assert.equal(q.answer, text)
  return q
}

try {
  await withPage({ viewport: "phone" }, async page => {
    const report = '.ib-item [data-question="report"]'
    const intro = '.ib-item [data-question="intro"]'
    const el = (selector: string) => `document.querySelector('${selector}')`
    async function tap(selector: string) {
      await page.waitFor(`${el(selector)} && !${el(selector)}.disabled`)
      const center = await page.eval<[number, number]>(`(() => {
        const target = ${el(selector)}
        target.scrollIntoView({ block: "center", behavior: "instant" })
        const {x, y, width, height} = target.getBoundingClientRect()
        const point = [x + width / 2, y + height / 2]
        if (height < 44 || width < 44 || !target.contains(document.elementFromPoint(...point)))
          throw Error("Covered or too small: " + target.outerHTML.slice(0, 150))
        return point
      })()`)
      await page.tap(center)
    }
    const field = report + " .gask-part-input"
    const send = report + ' button[aria-label="Send all answers"]'
    const chosen = report + ' .gask-choice[aria-pressed="true"]'
    await page.setViewport({ width: 360, height: 740, mobile: true })
    await app.signIn(page, "inbox")
    await page.waitFor(`!!${el(field)}`)
    assert.ok(await page.eval(`!${el(chosen)}`), "A recommendation must not select itself")
    await tap(report + " button:has(.gask-recommended)")
    await tap(report + " .gask-part:nth-child(2) button:first-child")
    await tap(report + " .gask-part:nth-child(2) button:last-child")
    await page.waitFor(`document.querySelectorAll('${chosen}').length === 3`)
    assert.ok(await page.eval(`${el(send)}.disabled`), "An incomplete request cannot be sent")
    await tap(field)
    await page.keys("Weekly digest")
    await page.waitFor(`!${el(send)}.disabled`)
    await tap(".ib-filters [role=tab]:nth-child(3)")
    await page.waitFor(`!${el(report)} && !!${el(".ib-item[data-decision]")}`)
    await tap(".ib-filters [role=tab]:nth-child(2)")
    await page.waitFor(`!!${el(field)} && !${el(".ib-item[data-decision]")}`)
    assert.equal(await page.eval(`${el(field)}.value`), "Weekly digest")
    assert.equal(await page.eval(`document.querySelectorAll('${chosen}').length`), 3)
    await page.reload()
    await page.waitFor(`${el(field)} && !${el(field)}.disabled`)
    assert.equal(await page.eval(`${el(field)}.value`), "Weekly digest")
    assert.equal(await page.eval(`document.querySelectorAll('${chosen}').length`), 3)
    assert.equal(await page.eval("document.documentElement.scrollWidth"), 360)
    if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/inbox-ready-360.png")
    await tap(send)
    await page.waitFor(`!${el(report)} && !!${el(intro)}`)
    await page.waitFor(`${el(intro)}.contains(document.activeElement)`, { label: "Focus moves to the next question" })
    const answer = await saved(first.id, "1. Markdown\n2. Title, Tags\n3. Weekly digest")
    assert.equal(formatAnswerForAgent(answer),
      "1. Which format?\nAnswer: Markdown\n\n2. Which fields?\nAnswer: Title, Tags\n\n3. What should the report be called?\nAnswer: Weekly digest")
    assert.ok(await page.eval('!Object.keys(sessionStorage).some(k => k.endsWith(":report"))'))
    console.log("360px touch: choices and text survived filters and reload. Three answers matched storage and agent text. Focus advanced.")

    await page.setViewport({ width: 390, height: 844, mobile: true })
    const manual = intro + " textarea"
    await tap(manual)
    await page.cdp("Input.insertText", { text: "Start with blockers." })
    await page.press("Enter")
    assert.equal(await page.eval(`${el(manual)}?.value`), "Start with blockers.\n", "Phone Return must leave the draft open")
    await page.cdp("Input.insertText", { text: "Show deadlines next." })
    const reply = "Start with blockers.\nShow deadlines next."
    await page.reload()
    await page.waitFor(`${el(manual)} && !${el(manual)}.disabled`)
    assert.equal(await page.eval(`${el(manual)}.value`), reply)
    if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/inbox-manual-390.png")
    await tap(intro + ' button[type="submit"]')
    await page.waitFor(`!${el(intro)} && !${el(".ib-filters")} && !!${el(".ib-item[data-decision]")}`)
    await saved(second.id, reply)
    assert.equal(app.ts.get<Quest>("quest", byKey.asking!.id)?.state, "asking")
    console.log("390px touch: Return added a newline. Send answer stored both lines and left the decision untouched.")
  })
} finally {
  await app.close()
}
