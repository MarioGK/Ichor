/** SHOTS=/path/to/frames bun deploy/tests/question-controls.ts --require-browser */
import assert from "node:assert/strict"
import { join } from "node:path"
import type { Message, Quest, Question } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Question controls unproven. Chrome is unavailable.")
  process.exit(process.argv.includes("--require-browser") ? 1 : 0)
}

const at = Date.now() - 60_000
const question: Question = {
  id: "format", at, n: 1, state: "open", who: "leader", server: "test", thread: "report",
  kind: "asked", about: "other", parts: [
    { text: "Which format should we use?", choices: ["Markdown", "Plain text", "HTML"], recommended: "Markdown" },
    { text: "Which details should we include?", choices: ["Start date", "End date", "Author", "Tags"], multi: true },
    { text: "What title should we use?", choices: [] },
  ],
}
const quest: Quest = {
  id: "exports", project: project.id, n: 35, state: "working", at, round: 1,
  title: "Export the calendar", goal: "Publish an agenda", questions: [question],
}
const options = [
  { label: "Highlights (Recommended)", detail: "Main results" },
  { label: "Milestones", detail: "Progress by goal" },
  { label: "Open issues", detail: "Current blockers" },
  { label: "Next steps", detail: "Work ahead" },
  { label: "Team notes", detail: "Comments" },
  { label: "Statistics", detail: "Key numbers" },
]
const note: Message = {
  id: "brief", project: project.id, from: "god", asks: true, at: at + 3,
  text: "What belongs in the weekly report?", multi: true, answers: options.map(o => o.label), options,
}
const single: Message = {
  ...note, id: "window", at: at + 1, text: "When should the report go out?", multi: false,
  answers: ["Monday (Recommended)", "Friday"], options: undefined,
}
const duplicate: Message = {
  ...single, id: "editions", at: at + 2, text: "Which edition should appear first?",
  answers: ["Short (Recommended)", "Short", "Long"],
  options: [{ label: "Short (Recommended)", detail: "With a summary" }, { label: "Short", detail: "Headings only" }],
}
const json = JSON.stringify
const failures: string[] = []

async function tap(page: Page, target: string) {
  await page.eval(`(${target}).scrollIntoView({ block: "center", behavior: "instant" })`)
  await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
  const point = await page.eval<[number, number]>(`(() => {
    const el = ${target}
    const r = el.getBoundingClientRect()
    const p = [r.left + r.width / 2, r.top + r.height / 2]
    if (el.disabled || !el.contains(document.elementFromPoint(...p)) || r.height < 44 || r.width < 44)
      throw Error("Unreachable control " + el.outerHTML.slice(0, 140) + " " + JSON.stringify(r))
    return p
  })()`)
  await page.tap(point)
}

for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
  const viewport = { width, height, mobile: width < 600, touch: true }
  const app = await startIchor({ docs: [
    { kind: "project", id: project.id, doc: project },
    { kind: "quest", id: quest.id, doc: quest },
    ...[note, single, duplicate].map(doc => ({ kind: "message", id: doc.id, doc })),
  ] })
  try {
    await withPage({ viewport }, async page => {
      const check = (ok: boolean, what: string) => {
        if (!ok) failures.push(width + "px " + what)
      }
      const card = (id: string) => `document.querySelector('[data-question="${id}"]')`
      const choice = (id: string, label: string) => `${card(id)}.querySelector('[data-option-btn="${label}"]')`
      const shot = async (name: string) => {
        await page.eval("document.fonts.ready.then(() => true)")
        await Bun.sleep(160)
        assert.ok(await page.eval(`innerWidth === ${width} && document.documentElement.scrollWidth === innerWidth &&
          [...document.querySelectorAll(".gask, [data-option-btn]")].every(e => e.scrollWidth <= e.clientWidth + 1) &&
          [...document.querySelectorAll(".gask-input")].every(e => parseFloat(getComputedStyle(e).fontSize) >= 16)`), name)
        if (process.env.SHOTS) await page.shot(join(process.env.SHOTS, name + "-" + width + ".png"))
      }
      const report = card("format")
      const input = report + ".querySelector('input')"
      const brief = card("god:brief")
      const send = brief + ".querySelector('.gask-progress button')"
      await app.signIn(page, "inbox")
      await page.waitFor(`${report}?.querySelector("input") && !${choice("format", "Markdown")}.disabled`, { timeout: 45_000 })
      await shot("inbox")
      await tap(page, choice("format", "HTML"))
      if (width === 1440) {
        await page.setViewport({ ...viewport, touch: false })
        await page.eval(choice("format", "Markdown") + ".focus()")
        await page.press("Tab")
        assert.ok(await page.eval(`document.activeElement === ${choice("format", "Plain text")} &&
          document.activeElement.matches(":focus-visible")`))
        await page.press("Space")
        assert.ok(await page.eval(`${choice("format", "Plain text")}.getAttribute("aria-pressed") === "true" &&
          ${choice("format", "HTML")}.getAttribute("aria-pressed") === "false"`))
        await page.setViewport(viewport)
      } else await tap(page, choice("format", "Plain text"))
      await tap(page, choice("format", "Tags"))
      await tap(page, choice("format", "Author"))
      await tap(page, input)
      await page.cdp("Input.insertText", { text: "Weekly digest" })
      await page.waitFor(`!${report}.querySelector('.gask-progress button').disabled`)
      await page.goto(app.url + "/#w/lantern/quest/exports")
      await page.waitFor(`!document.querySelector(".ib-page") && !!${report}?.querySelector("input")`)
      assert.equal(await page.eval(input + ".value"), "Weekly digest")
      assert.deepEqual(await page.eval(`[...${report}.querySelectorAll('[aria-pressed=true]')].map(b => b.dataset.optionBtn)`),
        ["Plain text", "Author", "Tags"])
      await page.eval(`${report}.scrollIntoView({block:"start", behavior:"instant"})`)
      await shot("quest")
      await page.goto(app.url + "/#w/lantern/chat")
      await page.waitFor(`${brief}?.querySelector("[data-option-btn]") && !${choice("god:brief", "Statistics")}.disabled`)
      await page.eval(`${brief}.scrollIntoView({block:"center",behavior:"instant"})`)
      await shot("chat")
      await tap(page, choice("god:brief", "Statistics"))
      await tap(page, choice("god:brief", "Highlights"))
      await page.waitFor(`${brief}.querySelectorAll('[aria-pressed=true]').length === 2`)
      await tap(page, brief + ".querySelector('.gask-custom summary')")
      await tap(page, brief + ".querySelector('textarea')")
      await page.cdp("Input.insertText", { text: "Keep the intro" })
      await page.press("Enter")
      assert.equal(await page.eval(brief + ".querySelector('textarea').value"), "Keep the intro\n")
      await page.reload(45_000)
      await page.waitFor(`${brief}?.querySelector('details[open] textarea') && !${send}.disabled`, { timeout: 45_000 })
      await page.eval(`${brief}.scrollIntoView({block:"center",behavior:"instant"})`)
      await shot("alternative")
      const visible = await page.eval<boolean>(`!!${send}.getClientRects().length`)
      check(visible, "opening an alternative hid Send for two selected answers")
      if (!visible) await tap(page, brief + ".querySelector('.gask-custom summary')")
      await tap(page, send)
      await page.waitFor(`!${brief}`)
      async function replies(id: string) {
        // The live page can receive its confirmation before the backing store flushes.
        for (const until = Date.now() + 10_000; Date.now() < until; ) {
          const saved = app.ts.docs<Message>("message").filter(m => m.re?.message === id)
          if (saved.length) return saved.map(m => m.text)
          await Bun.sleep(50)
        }
        throw Error("No answer persisted for " + id)
      }
      assert.deepEqual(await replies(note.id), ["Statistics, Highlights (Recommended)"])
      const kept = await page.eval<string[]>(`Object.keys(localStorage).filter(k => k.includes("god:brief"))`)
      check(!kept.some(k => k.startsWith("ichor:qpicks:")), "confirmed choices remained in localStorage")
      assert.ok(kept.some(k => k.startsWith("ichor:qdraft:")), "submitted picks erased a written alternative")
      await page.goto(app.url + "/#inbox")
      const editions = card("god:editions")
      await page.waitFor(`!!${editions}?.closest(".ib-item")`)
      const labels = await page.eval<string[]>(`[...${editions}.querySelectorAll('[data-option-btn]')].map(b=>b.dataset.optionBtn)`)
      check(labels.length === 3, "recommendation suffix hid a distinct choice " + json(labels))
      await tap(page, choice("god:editions", "Short"))
      await page.waitFor(`!${editions}`)
      const sent = await replies(duplicate.id)
      check(json(sent) === '["Short"]', "plain Short submitted " + json(sent))
      const windowCard = card("god:window")
      await tap(page, windowCard + ".querySelector('textarea')")
      await page.cdp("Input.insertText", { text: "Monday" })
      if (width === 1440) {
        await page.setViewport({ ...viewport, touch: false })
        const pending = await page.eval<boolean>(`(() => {
          const field = ${windowCard}.querySelector('textarea')
          return field === document.activeElement && !matchMedia("(pointer: coarse)").matches &&
            field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true }))
        })()`)
        check(pending, "Return used to confirm input composition submitted a draft")
        if (pending) {
          await page.press("Enter", { shift: true })
          assert.equal(await page.eval(windowCard + ".querySelector('textarea').value"), "Monday\n")
          await page.press("Enter")
        }
      } else await tap(page, windowCard + ".querySelector('button[type=submit]')")
      await page.waitFor(`!${windowCard}`)
      const typed = await replies(single.id)
      check(json(typed) === '["Monday"]', "written Monday submitted " + json(typed))
      console.log(width + "px", json({ visible, kept, labels, sent, typed }))
    })
  } finally {
    await app.close()
  }
}
assert.deepEqual(failures, [])
