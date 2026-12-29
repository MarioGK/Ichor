/** A recovered tool request can be finished, reloaded and sent by touch in the owner's Inbox. */
import assert from "node:assert/strict"
import { formatAnswerForAgent, parsePendingRequests } from "../../src/ask.ts"
import type { Message, Quest, Question } from "../../src/types.ts"
import { byKey, project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"
import { findWebKit, WebKitBrowser } from "../phone.ts"

const chrome = findChromium()
const wk = findWebKit()
if (!chrome && !wk.bin) {
  console.log("Inbox touch skipped (Chromium and WebKit unavailable).")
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
  if (chrome) await withPage({ viewport: "phone" }, async page => {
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
    const chosen = report + ' [data-option-btn][aria-pressed="true"]'
    const selected = () => page.eval<string[]>(`[...document.querySelectorAll('${chosen}')].map(b => b.dataset.optionBtn)`)
    await page.setViewport({ width: 360, height: 740, mobile: true })
    await app.signIn(page, "inbox")
    await page.waitFor(`!!${el(field)}`)
    assert.ok(await page.eval(`!${el(chosen)}`), "A recommendation must not select itself")
    await tap(report + " button:has(.gask-recommended)")
    await tap(report + " .gask-part:nth-child(2) button:first-child")
    await tap(report + " .gask-part:nth-child(2) button:last-child")
    await page.waitFor(`document.querySelectorAll('${chosen}').length === 3`)
    assert.deepEqual(await selected(), ["Markdown", "Title", "Tags"])
    assert.ok(await page.eval(`${el(send)}.disabled`), "An incomplete request cannot be sent")
    await tap(field)
    await page.keys("Weekly digest")
    await page.waitFor(`!${el(send)}.disabled`)
    await tap(".ib-filters [role=tab]:nth-child(3)")
    await page.waitFor(`!${el(report)} && !!${el(".ib-item[data-decision]")}`)
    await tap(".ib-filters [role=tab]:nth-child(2)")
    await page.waitFor(`!!${el(field)} && !${el(".ib-item[data-decision]")}`)
    assert.equal(await page.eval(`${el(field)}.value`), "Weekly digest")
    assert.deepEqual(await selected(), ["Markdown", "Title", "Tags"])
    await page.reload()
    await page.waitFor(`${el(field)} && !${el(field)}.disabled`)
    assert.equal(await page.eval(`${el(field)}.value`), "Weekly digest")
    assert.deepEqual(await selected(), ["Markdown", "Title", "Tags"])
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

  // Notification-to-answer and uninterrupted typing across 360, 390 and 1440 px (Chromium + WebKit).
  console.log("NOTE: Notification navigation events are SIMULATED in headless engines (NOT actual Web Push device delivery).")
  const WIDTHS = [
    { width: 360, height: 740, mobile: true, label: "360px" },
    { width: 390, height: 844, mobile: true, label: "390px" },
    { width: 1440, height: 900, mobile: false, label: "1440px" },
  ] as const

  type EnginePage = {
    eval<T = unknown>(expr: string): Promise<T>
    waitFor(expr: string, label: string, ms?: number): Promise<void>
    setViewport(w: number, h: number, mobile: boolean): Promise<void>
    gotoHash(origin: string, hash: string): Promise<void>
  }

  async function runNotifyScenario(engine: "chromium" | "webkit", page: EnginePage, origin: string) {
    for (const vp of WIDTHS) {
      const tag = `${engine}-${vp.width}`
      // Reply targets accept letters, digits, underscores, dots and hyphens.
      const targetId = `reply-${tag}-notice`
      const siblingId = `god-sib-${tag}`
      const extraId = `god-extra-${tag}`
      const arrivalId = `god-arr-${tag}`
      const baseAt = Date.now()
      const targetMsg: Message = {
        id: targetId, project: project.id, from: "god", asks: true, at: baseAt - 20_000,
        text: `Which window fits ${tag}?`, answers: ["Morning", "Afternoon"],
      }
      const siblingMsg: Message = {
        id: siblingId, project: project.id, from: "god", asks: true, at: baseAt - 10_000,
        text: `Keep sibling open ${tag}?`, answers: ["Yes", "Later"],
      }
      const extraMsg: Message = {
        id: extraId, project: project.id, from: "god", asks: true, at: baseAt - 5_000,
        text: `Remote settle target ${tag}?`, answers: ["Alpha", "Beta"],
      }
      app.ts.seed("message", targetMsg)
      app.ts.seed("message", siblingMsg)
      app.ts.seed("message", extraMsg)

      await page.setViewport(vp.width, vp.height, vp.mobile)
      await page.gotoHash(origin, "inbox")
      const present = (id: string) => `Array.from(document.querySelectorAll(".ib-item")).some(el => el.dataset.entry === ${JSON.stringify(id)})`
      await page.waitFor(`innerWidth === ${vp.width} && document.querySelector(".ib-filters [role=tab]:nth-child(3)")?.offsetWidth > 0 &&
        ${present(targetId)} && ${present(extraId)} && ${present(siblingId)} &&
        document.querySelector(".app > main")?.getAnimations().length === 0`, `${tag}: all requests and tabs visible`)
      // Filter to Decisions so the God question is hidden before the simulated notification tap.
      await page.eval(`document.querySelector(".ib-filters [role=tab]:nth-child(3)").click()`)
      await page.waitFor(
        `document.querySelector(".ib-filters [role=tab]:nth-child(3)")?.getAttribute("aria-selected") === "true" && !${present(targetId)}`,
        `${tag}: target hidden under Decisions filter`,
      )

      // Exercise URL decoding while keeping a valid reply target.
      await page.gotoHash(origin, `inbox/${targetId.replaceAll("-", "%2D")}`)
      await page.waitFor(
        `document.querySelector(".ib-item")?.dataset.entry === ${JSON.stringify(targetId)} && document.querySelector(".ib-item")?.dataset.focused === "true"`,
        `${tag}: encoded target focused at index 0`,
      )
      const overflow = await page.eval<number>("document.documentElement.scrollWidth - innerWidth")
      assert.ok(overflow <= 0, `${tag}: horizontal overflow (${overflow}px)`)
      await page.waitFor(`${present(extraId)} && ${present(siblingId)}`, `${tag}: other requests visible before editing`)
      const entries = () => page.eval<string[]>('[...document.querySelectorAll(".ib-item")].map(el => el.dataset.entry)')
      const initial = await entries()
      const count = initial.length

      // Begin typing in the exact target textarea and hold a mid-text selection.
      const draft = `Keep typing ${tag}`
      await page.eval(`(() => {
        const item = Array.from(document.querySelectorAll(".ib-item")).find(el => el.dataset.entry === ${JSON.stringify(targetId)});
        const ta = item?.querySelector("textarea");
        if (!ta) throw new Error("Missing target textarea");
        ta.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(ta, ${JSON.stringify(draft)});
        ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ${JSON.stringify(draft)} }));
        ta.setSelectionRange(5, 11, "forward");
        const scroller = document.querySelector(".ib-page");
        window.__ntSnap = {
          node: ta,
          active: document.activeElement,
          scrollTop: scroller ? scroller.scrollTop : 0,
        };
      })()`)

      // The title follows live counts. Keep the editor and the order of remaining
      // requests steady, without leaving a remotely settled sibling actionable.
      app.ts.seed("message", {
        id: arrivalId, project: project.id, from: "god", asks: true, at: Date.now(),
        text: `Incoming unrelated ${tag}?`, answers: ["One", "Two"],
      })
      await page.waitFor(`document.title === "(${count + 1}) Ichor"`, `${tag}: passive arrival reached the background`)
      app.ts.seed("message", {
        id: `reply-extra-${tag}`, project: project.id, from: "you", by: "owner", at: Date.now() + 1,
        text: "Settled elsewhere", re: { message: extraId },
      })
      await page.waitFor(`document.title === "(${count}) Ichor"`, `${tag}: unrelated request settled in the background`)
      await page.waitFor(`!${present(extraId)}`, `${tag}: settled sibling no longer actionable`)
      assert.deepEqual(await entries(), initial.filter(id => id !== extraId), `${tag}: requests moved or arrived while typing`)

      const after = await page.eval<{
        sameNode: boolean
        sameActive: boolean
        value: string
        selStart: number | null
        selEnd: number | null
        selDir: string | null
        scrollTop: number
        prevScrollTop: number
      }>(`(() => {
        const item = Array.from(document.querySelectorAll(".ib-item")).find(el => el.dataset.entry === ${JSON.stringify(targetId)});
        const ta = item?.querySelector("textarea");
        const scroller = document.querySelector(".ib-page");
        return {
          sameNode: !!ta && ta === window.__ntSnap.node,
          sameActive: !!ta && document.activeElement === ta && window.__ntSnap.active === ta,
          value: ta?.value ?? "",
          selStart: ta?.selectionStart ?? null,
          selEnd: ta?.selectionEnd ?? null,
          selDir: ta?.selectionDirection ?? null,
          scrollTop: scroller ? scroller.scrollTop : 0,
          prevScrollTop: window.__ntSnap.scrollTop,
        };
      })()`)
      assert.equal(after.sameNode, true, `${tag}: editor node replaced during passive arrival/settlement`)
      assert.equal(after.sameActive, true, `${tag}: focus stolen during passive arrival/settlement`)
      assert.equal(after.value, draft, `${tag}: draft text changed`)
      assert.equal(after.selStart, 5, `${tag}: selectionStart changed`)
      assert.equal(after.selEnd, 11, `${tag}: selectionEnd changed`)
      assert.equal(after.selDir, "forward", `${tag}: selectionDirection changed`)
      assert.ok(Math.abs(after.scrollTop - after.prevScrollTop) <= 2, `${tag}: scrollTop jumped (${after.prevScrollTop} -> ${after.scrollTop})`)

      // Submit the targeted reply and verify only the exact target message settled.
      await page.eval(`(() => {
        const item = Array.from(document.querySelectorAll(".ib-item")).find(el => el.dataset.entry === ${JSON.stringify(targetId)});
        const btn = item?.querySelector('button[type="submit"]');
        if (!btn || btn.disabled) throw new Error("Submit button unavailable");
        btn.click();
      })()`)
      await page.waitFor(
        `!${present(targetId)} && ${present(arrivalId)} && !${present(extraId)}`,
        `${tag}: target settled and deferred requests caught up after submit`,
      )
      let replyMsg: Message | undefined
      for (let i = 0; i < 100 && !replyMsg; i++) {
        replyMsg = app.ts.docs<Message>("message").find(m => m.from === "you" && m.re?.message === targetId)
        if (!replyMsg) await Bun.sleep(40)
      }
      assert.ok(replyMsg, `${tag}: targeted reply not stored`)
      assert.equal(replyMsg!.text, draft)
      const siblingStillOpen = await page.eval<boolean>(
        `Array.from(document.querySelectorAll(".ib-item")).some(el => el.dataset.entry === ${JSON.stringify(siblingId)})`,
      )
      assert.equal(siblingStillOpen, true, `${tag}: sibling request must remain open`)

      // Stale target shows explicit status without redirecting to another question.
      await page.gotoHash(origin, `inbox/${encodeURIComponent("stale/" + tag + "?v=1")}`)
      await page.waitFor(
        `document.body.innerText.includes("That question is already answered.") && !document.querySelector('.ib-item[data-focused="true"]')`,
        `${tag}: stale target did not redirect`,
      )

      // Clean up seeded messages before the next width so the Inbox stays small.
      app.ts.seed("message", { id: `reply-sib-${tag}`, project: project.id, from: "you", by: "owner", at: Date.now() + 2, text: "Done", re: { message: siblingId } })
      app.ts.seed("message", { id: `reply-arr-${tag}`, project: project.id, from: "you", by: "owner", at: Date.now() + 3, text: "Done", re: { message: arrivalId } })
      console.log(`${engine} ${vp.label}: simulated notification-to-answer, uninterrupted typing, targeted reply, and stale target passed.`)
    }
  }

  if (chrome) {
    await withPage({ viewport: "phone" }, async (rawPage: Page) => {
      await app.signIn(rawPage, "inbox")
      const { origin } = new URL(app.url)
      await runNotifyScenario("chromium", {
        eval: <T>(expr: string) => rawPage.eval<T>(expr),
        waitFor: (expr, label, ms) => rawPage.waitFor(expr, { label, timeout: ms }).then(() => undefined),
        setViewport: (width, height, mobile) => rawPage.setViewport({ width, height, mobile, touch: mobile }),
        gotoHash: async (orig, hash) => {
          await rawPage.eval(`location.hash = ${JSON.stringify(hash)};`)
          await Bun.sleep(100)
          if (!(await rawPage.eval<boolean>(`location.origin === ${JSON.stringify(orig)}`))) {
            await rawPage.goto(`${orig}/#${hash}`)
          }
        },
      }, origin)
    })
  } else {
    console.log("info [chromium] skipped (unavailable)")
  }

  if (!wk.bin) {
    console.log(`info [webkit] skipped (unavailable: ${wk.why})`)
  } else {
    const browser = await WebKitBrowser.launch(wk.bin)
    try {
      const rawWk = await browser.newPage()
      const login = await fetch(`${app.url}/open/${app.key}`, { redirect: "manual" })
      const cookie = login.headers.getSetCookie().find(c => c.startsWith("ichor="))
      if (!cookie) throw new Error(`WebKit sign-in failed (HTTP ${login.status})`)
      const { origin } = new URL(app.url)
      await rawWk.setCookie("ichor", cookie.slice("ichor=".length).split(";")[0]!, origin)
      await runNotifyScenario("webkit", {
        eval: <T>(expr: string) => rawWk.eval<T>(expr),
        waitFor: (expr, label, ms) => rawWk.waitFor(expr, label, ms),
        setViewport: async (width, height, mobile) => {
          // WebKit can retain the previous fixed-layout width across a hash change.
          await rawWk.setViewport(width, height, "dark", false, mobile)
          await rawWk.navigate(`${origin}/#inbox`)
          // Navigation restores fixed layout. Switch back for the desktop run.
          if (!mobile) await rawWk.setViewport(width, height, "dark", false, mobile)
          await rawWk.waitFor(`document.querySelector(".ib-item[data-decision]")?.offsetWidth > 0 &&
            !document.querySelector(".app[data-pending]")`, "WebKit Inbox ready")
        },
        gotoHash: async (_orig, hash) => {
          await rawWk.eval(`location.hash = ${JSON.stringify(hash)};`)
          await Bun.sleep(100)
        },
      }, origin)
      await rawWk.close()
    } finally {
      await browser.close()
    }
  }
} finally {
  await app.close()
}
