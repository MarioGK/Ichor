/** SHOTS=/path/to/frames bun deploy/tests/question-recommendation.ts --require-browser */
import assert from "node:assert/strict"
import { join } from "node:path"
import type { Message, Quest, Question } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Editable recommendations unproven. Chrome is unavailable.")
  process.exit(process.argv.includes("--require-browser") ? 1 : 0)
}

const at = Date.now() - 45_000
const suggestion = { text: "Weekly highlights", why: "Matches the report’s weekly rhythm." }
const report: Question = {
  id: "report", n: 1, at, kind: "asked", state: "open", about: "other", who: "leader", thread: "agenda", server: "test",
  parts: [
    { text: "Which format?", choices: ["Markdown", "Plain text"], recommended: "Markdown" },
    { text: "What should we call the report?", choices: [], suggestion },
  ],
}
const quest: Quest = {
  id: "exports", project: project.id, n: 35, state: "working", at, round: 1,
  title: "Export the calendar", goal: "Prepare the weekly agenda", questions: [report],
}
const written: Message = {
  id: "heading", project: project.id, from: "god", asks: true, at: at + 3,
  text: "What title fits the weekly report?", suggestion,
}
const single: Message = {
  ...written, id: "first", at: at + 2, text: "What should come first?\nRecommended: Summary",
  answers: ["Summary", "Timeline"], suggestion: undefined,
}
const multi: Message = {
  ...written, id: "details", at: at + 1, text: "Which details should we include?", multi: true,
  answers: ["Dates (Recommended)", "Authors", "Tags"], suggestion: undefined,
}
const app = await startIchor({ docs: [
  { kind: "project", id: project.id, doc: project },
  { kind: "quest", id: quest.id, doc: quest },
  ...[written, single, multi].map(doc => ({ kind: "message", id: doc.id, doc })),
] })
try {
  await withPage({ viewport: "phone" }, async page => {
    const card = (id: string) => `document.querySelector('[data-question="${id}"]')`
    const button = (scope: string) => scope + ".querySelector('.gask-suggestion button')"
    const field = (scope: string) => scope + ".querySelector('input.gask-part-input,textarea')"
    const heading = card("god:heading"), first = card("god:first"), details = card("god:details")
    const parts = card("report"), composer = 'document.querySelector(".say")'
    const replies = () => app.ts.docs<Message>("message").filter(m => m.from === "you")
    const type = (text: string) => page.cdp("Input.insertText", { text })
    const scroll = async (target: string) => {
      await page.eval(`(${target}).scrollIntoView({block:"center",behavior:"instant"})`)
      await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
    }
    const tap = async (target: string) => {
      await scroll(target)
      await page.tap(await page.eval<[number, number]>(`(() => {
        const e = ${target}, r = e.getBoundingClientRect(), p = [r.left + r.width/2, r.top + r.height/2]
        if (r.height < 44 || r.width < 44 || e.disabled || !e.contains(document.elementFromPoint(...p)))
          throw Error("Unreachable " + e.outerHTML.slice(0, 150) + " " + JSON.stringify(r))
        return p
      })()`))
      await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
    }
    const selected = (scope: string) => page.eval<string>(`(() => {
      const t = ${field(scope)}
      return t === document.activeElement ? t.value.slice(t.selectionStart, t.selectionEnd) : "(unfocused)"
    })()`)
    const value = (scope: string) => page.eval<string>(field(scope) + ".value")
    const failures: string[] = []
    const check = (ok: boolean, what: string) => { if (!ok) failures.push(what) }
    const frame = async (name: string, width: number) => {
      await page.eval("document.fonts.ready.then(() => true)")
      await Bun.sleep(180)
      assert.ok(await page.eval(`innerWidth === ${width} && document.documentElement.scrollWidth === innerWidth &&
        [...document.querySelectorAll(".gask-suggestion")].every(e => e.scrollWidth <= e.clientWidth + 1) &&
        [...document.querySelectorAll(".gask-input,.say textarea")].every(e => parseFloat(getComputedStyle(e).fontSize) >= 16)`), name)
      if (process.env.SHOTS) await page.shot(join(process.env.SHOTS, name + "-" + width + ".png"))
    }
    await app.signIn(page, "inbox")
    await page.waitFor(`${heading}?.querySelector(".gask-suggestion button")?.disabled === false && !!${parts}`, { timeout: 45_000 })
    for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
      const viewport = { width, height, touch: true, mobile: width < 600 }
      await page.setViewport(viewport)
      await scroll(heading)
      await frame("inbox", width)
      await page.eval(`${field(heading)}.dispatchEvent(new CompositionEvent("compositionstart", {bubbles:true}))
        ${button(heading)}.click()
        ${field(heading)}.dispatchEvent(new CompositionEvent("compositionend", {bubbles:true}))`)
      assert.equal(await value(heading), "")
      await tap(button(heading))
      await frame("inserted", width)
      const range = await selected(heading)
      const clear = await page.eval<boolean>(button(heading) + ".textContent.includes('Clear suggestion')")
      const editable = await page.eval<boolean>(`!!${button(first)} && !!${button(details)}`)
      console.log(width + "px", JSON.stringify({ selected: range, clear, editable }))
      check(range === suggestion.text, width + "px inserted words unselected")
      check(clear, width + "px missing Clear suggestion")
      check(editable, width + "px missing editable choice")
      if (clear) await tap(button(heading))
      else {
        await page.eval(field(heading) + ".select()")
        await page.press("Backspace")
      }
      assert.equal(await value(heading), "")
      if (!editable) continue
      await tap(button(first))
      assert.equal(await selected(first), "Summary")
      await tap(button(first))
      const author = details + `.querySelector('[data-option-btn="Authors"]')`
      if (width === 360) await tap(author)
      await tap(button(details))
      assert.equal(await selected(details), "Dates")
      assert.ok(await page.eval(`!!${details}.querySelector('details[open] textarea')`))
      assert.equal(await page.eval(`${author}.getAttribute("aria-pressed")`), "true")
      assert.equal(await page.eval(`${details}.querySelectorAll('[aria-pressed=true]').length`), 1)
      await scroll(details)
      await frame("multi", width)
      await tap(button(details))
      assert.equal(await value(details), "")
      if (width === 1440) {
        await page.setViewport({ ...viewport, touch: false })
        await page.eval(field(heading) + ".focus()")
        await page.press("Period", { ctrl: true, shift: true })
        assert.equal(await selected(heading), suggestion.text)
        await page.press("Period", { ctrl: true, shift: true })
        assert.equal(await value(heading), suggestion.text)
        await frame("keyboard", width)
        await page.press("Backspace")
        assert.equal(await value(heading), "")
        await page.setViewport(viewport)
      }
    }
    assert.deepEqual(failures, [])
    await page.setViewport({ width: 390, height: 844, touch: true, mobile: true })
    await tap(parts + `.querySelector('[data-option-btn="Plain text"]')`)
    await tap(field(parts))
    await type("First draft")
    await tap(button(parts))
    assert.equal(await selected(parts), suggestion.text)
    await tap(button(parts))
    assert.equal(await value(parts), "First draft")
    await tap(button(parts))
    assert.equal(await value(parts), "First draft " + suggestion.text)
    await page.goto(app.url + "/#w/lantern/quest/exports")
    await page.waitFor(`!document.querySelector(".ib-page") && !!${parts}?.querySelector("input")`)
    assert.equal(await value(parts), "First draft " + suggestion.text)
    assert.equal(await page.eval(button(parts) + ".textContent"), "Select suggestion")
    await tap(button(parts))
    assert.equal(await selected(parts), suggestion.text)
    await type("with a title")
    assert.equal(await value(parts), "First draft with a title")
    assert.equal(await page.eval(parts + ".querySelector('[aria-pressed=true]').dataset.optionBtn"), "Plain text")
    await scroll(parts)
    await frame("quest", 390)
    await page.goto(app.url + "/#w/lantern/chat")
    for (const [id, expected] of [[single.id, "Summary"], [multi.id, "Dates"]] as const) {
      // A choice card uses the chat row's Reply shortcut. Written questions
      // have the inline Reply action exercised just below.
      const row = `document.querySelector('[data-msg="${id}"]')`
      await page.waitFor(`!!${row}?.querySelector(".gask")`)
      await page.eval(`${row}.focus()`)
      await page.press("r")
      await page.waitFor(`${button(composer)}?.disabled === false`)
      await tap(button(composer))
      assert.equal(await selected(composer), expected)
      await tap(button(composer))
      assert.equal(await value(composer), "")
    }
    const reply = `document.querySelector('[data-msg="heading"] .gchat-ask-reply')`
    await page.waitFor(`!!${reply}`)
    await tap(reply)
    await page.waitFor(`${button(composer)}?.disabled === false`)
    await tap(field(composer))
    await type("Keep headings.")
    await tap(button(composer))
    assert.equal(await selected(composer), suggestion.text)
    await frame("chat", 390)
    await tap(button(composer))
    assert.equal(await value(composer), "Keep headings.")
    await tap(button(composer))
    await type("Team notes")
    assert.equal(await value(composer), "Keep headings.\nTeam notes")
    assert.deepEqual(replies(), [])
    await tap(composer + ".querySelector('.send')")
    for (let i = 0; i < 100 && !replies().length; i++) await Bun.sleep(50)
    assert.deepEqual(replies().map(m => [m.re?.message, m.text]), [[written.id, "Keep headings.\nTeam notes"]])
    console.log("Quest keeps prior picks and text. Chat clears only the inserted words and sends the edited reply once.")
  })
} finally {
  await app.close()
}
