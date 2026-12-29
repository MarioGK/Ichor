/** A real private conversation and uploads, with no provider, shared state or live workspace. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { waitUntil } from "../browser-harness.ts"
import { project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage } from "../page.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.argv.includes("--require-browser")) throw Error("Plan chat proof needs Chrome.")
  console.log("Plan chat browser checks skipped because Chrome is unavailable.")
  process.exit(0)
}
const before = process.argv.includes("--capture=before")
const dir = process.env.ICHOR_PLAN_CHAT_SHOTS
if (dir) mkdirSync(dir, { recursive: true })
const owner = { id: "owner", role: "owner", email: "owner@example.com", name: "Owner", at: 1 }
const member = { id: "reader", role: "guest", email: "reader@example.com", name: "Reader", at: 2 }
const title = "Make the reading list easier to browse"
const question: PlanReply = {
  phase: "ideas", text: "A short list makes the first visit easier.",
  question: "What belongs at the top?",
  choices: [
    { label: "Recent reads", detail: "Pick up the last book.", recommended: true },
    { label: "New arrivals", detail: "Discover new books." },
  ],
}
const written: PlanReply = {
  phase: "ideas", text: "A short title makes the shelf easy to find.", question: "Which title fits the shelf?",
  suggestion: { text: "Reading now", why: "It names the current shelf." },
}
const latest: PlanReply = {
  phase: "research", text: "In the reading test, five people finished the short list before opening the full library.",
  question: "How many books should we show?",
  tradeoff: "Three fit on a phone. Five give readers more to choose from.",
  choices: [
    { label: "Three books", detail: "Keep every title in view.", recommended: true },
    { label: "Five books", detail: "Let the list scroll." },
  ],
}
const review: PlanReply = {
  phase: "review", text: "Give readers a shorter list.",
  briefs: [{ project: "library", title: "Show three recent books", goal: "Use the last three titles.", proof: "Read the list on a phone.", after: [] }],
  proof: "Return to the third book on a phone.",
}
const turns = [{ text: title, reply: question }, { text: "Recent reads", reply: latest }]
const long = Array.from({ length: 20 }, (_, i) => ({ text: "Keep section " + i, reply: question }))
const planId = (n: number) => String(n).padStart(24, "0")
const saved = (n: number, history: PlanDraft["turns"], by = owner.id) => {
  const id = planId(n)
  const plan: PlanDraft = { id, by, updated: Date.now() + n, version: 5, projects: ["library"], turns: history }
  return { kind: "private_kv", doc: { id: "planning__k_" + id, ns: "planning", k: id, v: { ...plan, ownerContext: by === owner.id } } }
}
const users = [owner, member]
const app = await startIchor({
  docs: [
    ...users.map(doc => ({ kind: "user", doc })),
    { kind: "project", doc: { ...project, name: "Library", id: "library", members: [member.id] } },
    { kind: "project", doc: { ...project, name: "Elsewhere", id: "elsewhere" } },
    saved(1, [{ text: "Compare reading lists", reply: question }, { text: "Three books", reply: review }]),
    saved(2, [{ text: "Earlier chapters", reply: question }, ...long, turns[1]!]),
    saved(3, [{ text: "Billing decision", reply: { ...question, question: "Approve spending on a subscription?" } }]),
    saved(4, [{ text: "My separate reading list", reply: question }], member.id),
    saved(5, [{ text: "My shelf title", reply: written }], member.id),
    saved(6, [{ text: "Pick a label", reply: { ...written, question: "Approve spending?" } }]),
    ...[360, 390, 1440].map(width => saved(width + 10_000, [{ text: "Name the shelf " + width, reply: written }])),
    ...[360, 390, 1440].map(width => saved(width, [{ text: title + " " + width, reply: question }, turns[1]!])),
  ],
  sessions: users.map(({ id, email }) => ({ token: id, user: id, email })),
})
const browser = await startBrowser({ chromeBin })
const find = (selector: string, text = "") =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.getClientRects().length && !el.disabled && el.textContent.includes(${JSON.stringify(text)}))`
const wait = (page: BrowserPage, expression: string) => page.waitFor(expression, expression, 12_000)
async function tap(page: BrowserPage, selector: string, text = "", scroll = true) {
  const expr = find(selector, text)
  await wait(page, `!!${expr}`)
  const hit = await page.eval<{ x: number; y: number; touch: boolean }>(`(async () => {
    const el = ${expr}
    if (${scroll}) el.scrollIntoView({ block:"center", behavior:"instant" })
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const r = el.getBoundingClientRect(), x = r.left + r.width/2, y = r.top + r.height/2
    if (!el.contains(document.elementFromPoint(x,y))) throw Error("Covered control " + el.outerHTML.slice(0,200))
    return { x, y, touch: navigator.maxTouchPoints > 0 }
  })()`)
  if (hit.touch) await page.touchTap(hit.x, hit.y)
  else await page.mouseClick(hit.x, hit.y)
}

// The directory may still show a question after the draft changed in another tab.
// Read the current signed-in record when tapped, even when that question is gone.
async function resumeChangedPlan() {
  const example = saved(5000, [{ text: "Compare editions", reply: question }]).doc.v
  const cases: [string, Partial<PlanDraft>, string][] = [
    ["draft", { turns: [{ text: "Compare editions" }] }, ".brainstorm textarea"],
    ["interrupted", { busy: true, turns: [{ text: "Compare editions" }] }, ".brainstorm [role=alert] button"],
    ["review", { turns: [{ text: "Compare editions", reply: review }] }, ".brain-start button"],
    ["starting", { starting: true, turns: [{ text: "Compare editions", reply: review }] }, ".brain-start button"],
  ]
  let version = example.version
  for (const [name, next, expected] of cases) {
    const page = await browser.newPage({ width: 390, height: 844, mobile: true, isolated: true })
    try {
      const current = { ...example, updated: Date.now() + 5000, version: ++version }
      app.ts.seedPrivate("planning", example.id, current)
      await page.setCookie({ name: "ichor", value: owner.id, url: app.url })
      await page.goto(app.url + "/")
      const shortcut = '[data-plan-resume=library][data-plan-draft="' + example.id + '"]'
      await wait(page, `!!${find(shortcut)}`)
      app.ts.seedPrivate("planning", example.id, { ...current, ...next, version: ++version })
      await Bun.sleep(250) // allow the private store event to reach this isolated app
      await tap(page, shortcut)
      await wait(page, `!!${find(expected)}`)
      const text = await page.eval<string>('document.querySelector(".gk-sheet").innerText')
      assert.match(text, /Compare editions/)
      assert.ok(!text.includes(question.question!))
      if (name === "starting") assert.match(text, /Retry Start/)
      if (name === "interrupted") assert.match(text, /Try again/)
      assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0)
      if (dir) {
        await wait(page, '!document.querySelector(".gk-sheet-backdrop")?.getAnimations().some(a => a.playState === "running")')
        await page.screenshot(dir + "/390-resume-" + name + ".png")
      }
      console.log("390px · stale question shortcut reopened the latest " + name + " state by ID, no launch")
    } finally { await page.close() }
  }
}

try {
  for (const width of [360, 390, 1440]) {
    const mobile = width < 700
    const height = width === 360 ? 740 : 844
    const page = await browser.newPage({ width, height, mobile, isolated: true })
    const chat = app.url + "/#w/library/chat"
    const field = `document.querySelector(".brainstorm textarea")`
    const body = `document.querySelector(".brainstorm")?.innerText`
    const open = async () => {
      await tap(page, '[data-plan-open="library"]')
      await wait(page, `!!${field}`)
    }
    const choose = async (name: string) => {
      await tap(page, ".brainstorm summary", "Saved plans")
      await tap(page, ".brainstorm button", name)
      await wait(page, '!!document.querySelector(".brain-round")')
    }
    const close = async () => {
      await tap(page, ".gk-sheet-close")
      await wait(page, '!document.querySelector(".brainstorm")')
    }
    const shot = async (name: string) => {
      await wait(page, '!document.querySelector(".gk-sheet-backdrop")?.getAnimations().some(a => a.playState === "running")')
      await page.eval("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))")
      if (dir) await page.screenshot(dir + "/" + width + "-" + name + ".png")
      if (before) return
      const issues = await page.eval(`[document.documentElement, ...document.querySelectorAll(
        ".brainstorm, .brain-stream, .brainstorm :is(button,textarea,summary), .brain-start button"
      )].filter(el => {
        const r=el.getBoundingClientRect()
        if (!r.height) return false
        return el.scrollWidth > el.clientWidth + 1 || r.left < -1 || r.right > innerWidth + 1 ||
          (el.matches("button,textarea,summary") && r.height < 43.9) ||
          (el.matches("textarea") && parseFloat(getComputedStyle(el).fontSize) < 16)
      }).map(el => [el.tagName,el.className,el.clientWidth,el.scrollWidth,el.getBoundingClientRect().height])`)
      assert.deepEqual(issues, [], width + "px " + name + " layout")
      const covered = await page.eval(`[...document.querySelectorAll(".brainstorm textarea,.brain-send,.brain-start button${["question", "keyboard", "long"].includes(name) ? ",.brain-question" : ""}")].filter(el => {
        const r = el.getBoundingClientRect()
        return r.top < 0 || r.bottom > innerHeight + 1 || !el.contains(document.elementFromPoint(r.left + r.width/2, r.top + r.height/2))
      }).map(el => [el.tagName, el.className, el.getBoundingClientRect().toJSON()])`)
      assert.deepEqual(covered, [], width + "px " + name + " covered controls")
    }
    try {
      await page.setCookie({ name: "ichor", value: owner.id, url: app.url })
      await page.goto(chat)
      assert.equal(await page.eval("navigator.maxTouchPoints > 0"), mobile)
      await open()
      await wait(page, `!!${find(".brainstorm summary", "Saved plans")}`)
      await shot("wish")
      if (!before) {
        await wait(page, 'document.querySelector(".brain-intro img[data-being]")?.complete')
        assert.deepEqual(await page.eval('(() => { const img = document.querySelector(".brain-intro img"); return [img.width,img.height,img.naturalWidth,img.naturalHeight] })()'), [128,128,128,128])
      }
      if (!before) {
        const id = planId(width + 10_000)
        const privateTurns = () => app.ts.privateRows<PlanDraft & Record<string, unknown>>("planning").find(p => p.id === id)!.turns
        await choose("Name the shelf " + width)
        await shot("written")
        assert.ok(await page.eval(`!!${find(".brainstorm button", "Use suggestion")}`), "Written answer needs an explicit Use suggestion button")
        assert.ok((await page.eval<string>(body)).includes(written.suggestion!.why!))
        assert.equal(await page.eval(`${field}.value`), "")
        await tap(page, ".brainstorm textarea")
        await page.type("My title")
        await tap(page, ".brainstorm button", "Use suggestion")
        const inserted = "My title\nReading now"
        await wait(page, `${field}.value === ${JSON.stringify(inserted)}`)
        assert.deepEqual(await page.eval(`[${field}.selectionStart,${field}.selectionEnd]`), [9, inserted.length])
        await shot("inserted")
        await tap(page, ".brainstorm button", "Clear suggestion")
        assert.equal(await page.eval(`${field}.value`), "My title")
        await tap(page, ".brainstorm textarea")
        await page.key(">", { modifiers: 10, code: "Period", keyCode: 190 })
        await wait(page, `${field}.value === ${JSON.stringify(inserted)}`)
        await close()
        await open()
        await choose("Name the shelf " + width)
        await tap(page, ".brainstorm button", "Select suggestion")
        // A keyboard can resize in steps as the suggestions row appears.
        for (const h of [408, 344, 304]) {
          await page.setViewport({ width, height: h, mobile })
          await shot("written-keyboard-" + h)
          const selectors = [".gask-suggestion button"]
          if (h === 408) selectors.push(".brain-question")
          assert.ok(await page.eval(`(() => {
            const visible = document.querySelector(".brain-stream").getBoundingClientRect()
            return ${JSON.stringify(selectors)}.every(selector => {
              const el = document.querySelector(".brainstorm " + selector), r = el.getBoundingClientRect()
              return r.top >= visible.top - 1 && r.bottom <= visible.bottom + 1 &&
                el.contains(document.elementFromPoint(r.left + r.width/2, r.top + r.height/2))
            })
          })()`), width + "px written answer controls above the keyboard at height " + h)
        }
        await page.setViewport({ width, height, mobile })
        await page.type("On my shelf")
        assert.equal(await page.eval(`${field}.value`), "My title\nOn my shelf")
        assert.equal(privateTurns().length, 1, "Editing words must not answer the question")
        await shot("rewritten")
        await tap(page, ".brain-send", "", false)
        await wait(page, `${body}?.includes("Try again")`)
        assert.deepEqual(privateTurns().map(turn => turn.text), ["Name the shelf " + width, "My title\nOn my shelf"])
        assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0)
        await close()
        await open()
        await choose("Pick a label")
        assert.equal(await page.eval('!!document.querySelector(".brainstorm .gask-suggestion")'), false)
        await close()
        await open()
        console.log(width + "px · written suggestion selected, cleared, reopened and replaced. One explicit private Reply, no shared message or quest.")
      }
      await choose(title + " " + width)
      await shot("question")
      const visible = await page.eval<string>(body)
      const inline = [title, question.question!, "Recent reads", latest.question!].every(t => visible.includes(t))
      console.log(width + "px · earlier turns visible without opening history =", inline)
      if (before) continue
      assert.ok(inline, "Earlier turns must be in the conversation without another tap")
      assert.ok(!visible.includes("My separate reading list"))
      assert.equal(await page.eval('document.querySelectorAll(".brain-question").length'), 1)
      await tap(page, ".brainstorm textarea", "", false)
      await page.key(">", { modifiers: 10, code: "Period", keyCode: 190 })
      await wait(page, `${field}.value === "Three books"`)
      await tap(page, ".brainstorm button", "Clear suggestion")
      await wait(page, `${field}.value === ""`)
      await tap(page, ".brainstorm button", "Edit recommended answer")
      await wait(page, `${field}?.value === "Three books" && document.activeElement === ${field}`)
      assert.equal(await page.eval(`${field}.selectionEnd - ${field}.selectionStart`), "Three books".length)
      await page.key("End")
      await page.type(" with covers")
      await wait(page, `${field}.value === "Three books with covers"`)
      await shot("edit")
      await close()
      await open()
      await choose(title + " " + width)
      assert.equal(await page.eval(`${field}.value`), "Three books with covers")
      await tap(page, ".brainstorm textarea", "", false)
      await page.eval(`(() => {
        const files = new DataTransfer()
        files.items.add(new File(["Three covers"], "covers.txt", {type:"text/plain"}))
        ${field}.dispatchEvent(new ClipboardEvent("paste", {clipboardData: files, bubbles:true, cancelable:true}))
      })()`)
      await wait(page, `!document.querySelector(".brain-send").disabled && !!document.querySelector('[aria-label="Remove covers.txt"]')`)
      await shot("attachment")
      await page.reload()
      await open()
      await choose(title + " " + width)
      await wait(page, `${field}.value === "Three books with covers" && !!document.querySelector('[aria-label="Remove covers.txt"]')`)
      await tap(page, ".brainstorm textarea", "", false)
      await page.eval(`${field}.setSelectionRange(6,11)`)
      await page.setViewport({ width, height: 380, mobile })
      await shot("keyboard")
      assert.deepEqual(await page.eval(`[document.activeElement === ${field}, ${field}.selectionStart, ${field}.selectionEnd]`), [true, 6, 11])
      await page.setViewport({ width, height, mobile })
      await close()
      await open()
      await choose("Earlier chapters")
      await shot("long")
      await tap(page, ".brainstorm textarea", "", false)
      await page.type("Keep this note")
      await page.key("Enter", { modifiers: 8, text: "\r" })
      await page.type("And this one")
      await wait(page, `${field}.value === "Keep this note\\nAnd this one"`)
      await page.eval(`document.querySelector(".brain-stream").scrollTop = 0`)
      await wait(page, `!!${find(".brainstorm button", "Latest")}`)
      await shot("scrollback")
      await tap(page, ".brainstorm button", "Latest", false)
      await wait(page, 'document.querySelector(".brain-question").getBoundingClientRect().top > 0')
      assert.equal(await page.eval(`${field}.value`), "Keep this note\nAnd this one")
      await close()
      await open()
      await choose("Billing decision")
      assert.equal(await page.eval(`!!${find(".brainstorm button","Edit recommended answer")}`), false)
      await close()
      await open()
      await choose("Compare reading lists")
      await shot("review")
      await tap(page, ".brainstorm textarea", "", false)
      await page.type("Include the author")
      await wait(page, 'document.querySelector(".brain-start button")?.disabled')
      await close()
      assert.equal(app.ts.docs("quest").length, 0)
      assert.equal(app.ts.docs("message").length, 0)
      await open()
      await choose(title + " " + width)
      await tap(page, ".brainstorm textarea", "", false)
      if (mobile) await tap(page, ".brain-send", "", false)
      else await page.key("Enter", { modifiers: 2 })
      await wait(page, `${body}?.includes("Try again")`)
      const received = app.ts.privateRows<PlanDraft & Record<string, unknown>>("planning").find(p => p.id === planId(width))!
      assert.equal(received.turns.length, 3)
      assert.equal(received.turns[2]?.text, "Three books with covers")
      assert.equal(received.turns[2]?.media?.length, 1)
      const media = received.turns[2]!.media![0]!
      const url = app.url + "/media/" + media
      assert.equal((await fetch(url, { headers: { cookie: "ichor=reader" } })).status, 404)
      assert.equal(await (await fetch(url, { headers: { cookie: "ichor=owner" } })).text(), "Three covers")
      assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0)
      await shot("retry")
      await close()
      await tap(page, "[data-plan-shortcuts=chat] [data-plan-continue]", "Retry needed")
      await wait(page, `location.search === "?plan=${received.id}" && ${body}?.includes("Try again")`)
      await tap(page, ".brainstorm textarea")
      await page.type("Keep this private correction")
      await tap(page, ".brainstorm [role=alert] button", "Try again")
      const retried = await waitUntil(async () => {
        const row = app.ts.privateRows<PlanDraft & Record<string, unknown>>("planning").find(p => p.id === received.id)
        return row && row.version > received.version && row.error ? row : undefined
      }, { label: "retry completed without a provider" })
      await wait(page, `${body}?.includes("Try again") && ${field}?.value === "Keep this private correction"`)
      assert.deepEqual(retried.turns, received.turns)
      assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0)
      await close()
      console.log(`${width}px · Retry reopened the exact draft, reused its turn and file, and kept the correction unsent.`)
      await page.setCookie({ name: "ichor", value: member.id, url: app.url })
      await page.reload()
      await open()
      await choose("My separate reading list")
      assert.equal(await page.eval(`${field}.value`), "")
      assert.equal(await page.eval('!!document.querySelector(".brainstorm input[type=file]")'), false)
      assert.equal(await page.eval('!!document.querySelector(".brainstorm .gask-suggestion")'), false)
      assert.ok(!(await page.eval<string>(body)).includes("Three books with covers"))
      await close()
      await open()
      await choose("My shelf title")
      assert.equal(await page.eval('!!document.querySelector(".brainstorm .gask-suggestion")'), false)
      console.log(width + "px · edited recommendation, upload + reload, keyboard, scroll, review guard, private send once, member 404 and zero chat messages or quests")
    } finally { await page.close() }
  }
  if (!before) await resumeChangedPlan()
} finally {
  await browser.close()
  await app.close()
}
