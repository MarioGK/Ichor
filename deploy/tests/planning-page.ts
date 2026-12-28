/** Production page, sockets and private storage. Seed finished God replies so no live provider or real workspace is needed. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage } from "../page.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.env.ICHOR_TEST !== "1") throw new Error("Planning proof needs Chrome.")
  console.log("Planning browser checks skipped because Chrome is unavailable.")
  process.exit(0)
}
const projects = [{ ...project, id: "ichor", name: "Ichor" }, { ...project, id: "terra", name: "TerraScale", push: "alone" }]
const owner = { id: "owner", role: "owner", email: "owner@example.com", name: "Owner", at: 1 }
const app = await startIchor({
  docs: [{ kind: "user", doc: owner }, ...projects.map(doc => ({ kind: "project", doc }))],
  sessions: [{ token: "planning", user: owner.id, email: owner.email }],
})
const browser = await startBrowser({ chromeBin })
const dir = process.env.ICHOR_PLAN_SHOTS
if (dir) mkdirSync(dir, { recursive: true })
const captureBefore = process.env.ICHOR_PLAN_CAPTURE === "before" || process.argv.includes("--capture-before")
const question: PlanReply = {
  phase: "research", text: "I’d measure first. The SDK already supports replay, and we haven’t measured the delay.",
  question: "Where should the fix live?", choices: [
    { label: "Measure first", detail: "Compare reconnect times before changing the product.", recommended: true },
    { label: "Keep the SDK feature", detail: "Let other clients use it too." },
  ],
}
const longTradeoff = "Client cache shows stale quests up to 12 s after reconnect, while server replay adds one extra resume request."
const longTail = "Last paragraph: keep manual refresh available until reconnect timing is verified on cellular networks."
const longResearch: PlanReply = {
  phase: "research",
  tradeoff: longTradeoff,
  text: [
    "We checked three disconnect traces across desktop and mobile sessions. Most brief drops recover inside two seconds, but backgrounded phone tabs often wake up with missed deletions and out-of-order status badges.",
    "The local live client already tracks a cursor per workspace after each hello reset. Replaying from that cursor avoids full list reloads, yet it requires one additional resume request before the card list settles.",
    "An optimistic client cache reconciliation renders immediately when the screen wakes up. However, when a quest was deleted or moved while offline, the user briefly sees stale cards for up to twelve seconds before the diff arrives.",
    "Both options stay compatible with the existing private planning protocol and keep every quest record untouched until Start is pressed. No new permissions or server-side secrets are required to test either approach.",
    longTail,
  ].join("\n\n"),
  question: "Which reconnect strategy should we build first?",
  choices: [
    { label: "Server replay cursor", detail: "Guarantees exact deletions after outages at the cost of one resume request.", recommended: true },
    { label: "Client cache reconcile", detail: "Faster initial paint, but brief stale cards can linger after offline edits." },
    { label: "Measure cellular delay first", detail: "Collect real phone timings before changing either storage path." },
  ],
  sources: [
    { title: "Ichor src/web/live.ts", finding: "Local evidence: reconnect replays missed rows after a hello reset without reloading the page." },
    { title: "MDN Page Visibility API", url: "https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API", finding: "Browsers throttle background timers, so resume checks should run on visibilitychange." },
  ],
}
const legacyTail = "Legacy tail: confirm the alert wording still matches the phone status bar."
const legacyLong: PlanReply = {
  phase: "research",
  text: [
    "Older saved plans do not carry a planner-supplied trade-off summary. Opening them must still show the question and choice consequences immediately without inventing or mislabelling a summary.",
    "During the previous outage review, three users missed the reconnect banner because it appeared beneath a long explanation. Others wanted the full technical context available before committing to a change.",
    "Keeping the existing choice details up front lets owners compare consequences in one glance. The full explanation remains reachable inside Reasoning so no research evidence is dropped.",
    legacyTail,
  ].join("\n\n"),
  question: "How should we handle legacy reconnect alerts?",
  choices: [
    { label: "Show short banner first", detail: "Clearer on phones, may hide diagnostic detail until tapped.", recommended: true },
    { label: "Keep inline detail", detail: "All context stays visible, pushing actions further down." },
  ],
  sources: [
    { title: "Ichor deploy/tests/planning-page.ts", finding: "Local legacy fixture: verifies replies without a tradeoff field keep complete text reachable." },
  ],
}
const review: PlanReply = {
  phase: "review", text: "Keep the SDK feature and verify recovery in Ichor.",
  briefs: [
    { project: "ichor", title: "Measure reconnect delays", goal: "Run the baseline.", proof: "Repeat the same outage.", after: [], reviewOnly: true },
    { project: "terra", title: "Expose when catch-up finishes", goal: "Support a completion signal.", proof: "Prove missing history is detected.", after: [] },
    { project: "ichor", title: "Avoid unnecessary reloads", goal: "Adopt the signal.", proof: "Verify a missed deletion on a phone.", after: [0, 1] },
  ],
  proof: "A phone shows the right quests after a disconnect.",
}
const seed = (n: number, text: string, reply: PlanReply) => {
  const d: PlanDraft = { id: String(n).padStart(24, "0"), by: owner.id, updated: Date.now(), version: 10,
    projects: ["ichor", "terra"], turns: reply.phase === "review"
      ? [{ text, reply: question }, { text: "Keep the SDK feature", reply }]
      : [{ text, reply }] }
  app.ts.seedPrivate("planning", d.id, { ...d, ownerContext: true })
}
const wait = (page: BrowserPage, exp: string) => page.waitFor(exp, exp, 15_000)
async function click(page: BrowserPage, selector: string, label = "") {
  const find = '[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(x=>x.textContent.includes(' + JSON.stringify(label) + ') && !x.disabled)'
  await wait(page, '!!' + find)
  const point = await page.eval<{x:number;y:number}>(`(async()=>{
    const el=${find}
    el.scrollIntoView({block:"center",behavior:"instant"})
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))
    const r=el.getBoundingClientRect()
    const x=r.left+r.width/2, y=r.top+r.height/2
    if(!el.contains(document.elementFromPoint(x,y))) throw new Error(el.textContent+" is covered")
    return {x,y}
  })()`)
  await page.touchTap(point.x, point.y)
}
try {
  seed(1, "Make Ichor faster", question)
  seed(2, "Better reconnects", review)
  seed(3, "Plan offline replay", longResearch)
  seed(4, "Legacy long research", legacyLong)
  await app.restart()
  for (const width of [360, 390, 1440]) {
    const page = await browser.newPage({ width, height: width === 360 ? 740 : 844, mobile: true, isolated: true })
    const shot = async (step: string) => {
      await Bun.sleep(250)
      const sizes = await page.eval(`[...document.querySelectorAll(".brainstorm, .brainstorm textarea, .brainstorm button, .brain-start button, .brainstorm summary")].filter(el => el.getBoundingClientRect().height).filter(el => {
        const r=el.getBoundingClientRect()
        return r.x < -1 || r.right > innerWidth+1 || r.height < 43.9 || el.scrollWidth > el.clientWidth + 1 || (el.matches('textarea') && parseFloat(getComputedStyle(el).fontSize)<16)
      }).map(el=>[el.tagName,el.className,el.clientWidth,el.scrollWidth,el.getBoundingClientRect().height])`)
      if (dir) await page.screenshot(dir + "/" + step + ".png")
      if (!captureBefore) assert.deepEqual(sizes, [], width+" "+step+" "+JSON.stringify(sizes))
    }
    const enter = async () => {
      await page.goto(app.url + "/")
      await click(page, "[data-plan-open=grand]")
      await wait(page, '!!document.querySelector(".brainstorm [data-plan-project]")')
    }
    try {
      await page.setCookie({ name: "ichor", value: "planning", url: app.url })
      await enter()
      await click(page, "[data-plan-project=ichor]")
      await click(page, "[data-plan-project=terra]")
      await shot(width + "-projects")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Plan offline replay")
      await wait(page, 'document.querySelector(".brain-round h3")?.textContent.includes(' + JSON.stringify(longResearch.question!) + ')')
      await Bun.sleep(250)
      const opening = await page.eval<{
        scrollTop: number
        sheetBottom: number
        order: string[]
        question: { top: number; bottom: number; seen: boolean } | null
        tradeoff: { text: string; top: number; bottom: number; seen: boolean } | null
        choice: { text: string; top: number; bottom: number; seen: boolean } | null
        reasoningOpen: boolean | null
        sourcesOpen: boolean | null
      }>(`(() => {
        const sheet = document.querySelector(".gk-sheet-body")
        const round = document.querySelector(".brain-round")
        const sr = sheet.getBoundingClientRect()
        const box = (el) => {
          if (!el) return null
          const r = el.getBoundingClientRect()
          const x = Math.max(1, Math.min(innerWidth - 1, r.left + r.width / 2))
          const y = Math.max(1, Math.min(innerHeight - 1, r.top + r.height / 2))
          const hit = document.elementFromPoint(x, y)
          return { top: Math.round(r.top), bottom: Math.round(r.bottom), seen: r.top >= sr.top - 1 && r.bottom <= Math.min(sr.bottom, innerHeight) + 1 && !!hit && el.contains(hit) }
        }
        const q = round.querySelector("h3")
        const t = round.querySelector(".brain-tradeoff")
        const c = round.querySelector(".brain-row")
        const rd = [...round.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent.includes("Reasoning"))
        const sd = [...round.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent.includes("Sources"))
        const items = [...round.children].map(el => el.matches("h3") ? "question" : el.matches(".brain-tradeoff") ? "tradeoff" : el.matches(".brain-row") ? "choice" : el.matches("details") ? (el.querySelector("summary")?.textContent.trim() || "details") : el.tagName.toLowerCase())
        return {
          scrollTop: sheet.scrollTop,
          sheetBottom: Math.round(Math.min(sr.bottom, innerHeight)),
          order: items,
          question: box(q),
          tradeoff: t ? { text: t.textContent.trim(), ...box(t) } : null,
          choice: c ? { text: c.querySelector("strong")?.textContent.trim() || "", ...box(c) } : null,
          reasoningOpen: rd ? rd.open : null,
          sourcesOpen: sd ? sd.open : null,
        }
      })()`)
      if (captureBefore) {
        if (dir) await page.screenshot(dir + "/before-" + width + "-research-open.png")
        console.log("BEFORE " + width + "px " + JSON.stringify(opening))
        const hasReasoning = await page.eval<boolean>('!![...document.querySelectorAll(".brain-round details summary")].find(s => s.textContent.includes("Reasoning"))')
        if (hasReasoning) await click(page, ".brain-round summary", "Reasoning")
        const hasSources = await page.eval<boolean>('!![...document.querySelectorAll(".brain-round details summary")].find(s => s.textContent.includes("Sources"))')
        if (hasSources) await click(page, ".brain-round summary", "Sources")
        else await page.eval('document.querySelector(".brain-round .brain-row")?.scrollIntoView({block:"center",behavior:"instant"})')
        await Bun.sleep(250)
        if (dir) await page.screenshot(dir + "/before-" + width + "-research-expanded.png")
        console.log("BEFORE " + width + "px captured baseline shots.")
        continue
      }
      await shot(width + "-research-open")
      assert.equal(opening.scrollTop, 0, width + " opening view should start at scrollTop 0")
      assert.ok(opening.question?.seen, width + " question not fully visible unobscured: " + JSON.stringify(opening))
      assert.equal(opening.tradeoff?.text, longTradeoff, width + " tradeoff text mismatch")
      assert.ok(opening.tradeoff?.seen, width + " tradeoff not fully visible unobscured: " + JSON.stringify(opening))
      assert.equal(opening.choice?.text, "Server replay cursor", width + " first choice mismatch")
      assert.ok(opening.choice?.seen, width + " first choice not fully visible unobscured: " + JSON.stringify(opening))
      assert.ok(opening.question.bottom <= opening.tradeoff.top + 1, width + " question should appear above tradeoff")
      assert.ok(opening.tradeoff.bottom <= opening.choice.top + 1, width + " tradeoff should appear above first choice")
      assert.deepEqual(opening.order.slice(1, 6), ["question", "tradeoff", "choice", "choice", "choice"], width + " wrong decision order: " + JSON.stringify(opening.order))
      assert.equal(opening.order.at(-2), "Reasoning", width + " Reasoning should precede Sources: " + JSON.stringify(opening.order))
      assert.match(opening.order.at(-1) ?? "", /^Sources \(2\)$/, width + " Sources should be last: " + JSON.stringify(opening.order))
      assert.equal(opening.reasoningOpen, false, width + " Reasoning should start collapsed")
      assert.equal(opening.sourcesOpen, false, width + " Sources should start collapsed")
      const unsent = "Keep draft safe at " + width + "px"
      await click(page, ".brainstorm textarea")
      await page.type(unsent)
      await page.eval('void (window.__planArea = document.querySelector(".brainstorm textarea"))')
      await click(page, ".brain-round summary", "Reasoning")
      await wait(page, 'document.querySelector(".brain-round .brain-reasoning")?.open')
      assert.ok(await page.eval<boolean>('document.querySelector(".brain-round .brain-reasoning").innerText.includes(' + JSON.stringify(longTail) + ')'), width + " Reasoning missing last paragraph")
      await click(page, ".brain-round summary", "Sources")
      await wait(page, '[...document.querySelectorAll(".brain-round details")].find(d => d.querySelector("summary")?.textContent.includes("Sources"))?.open')
      const sourcesOk = await page.eval<{ localNoLink: boolean; localFinding: boolean; httpsOk: boolean; httpsFinding: boolean }>(`(() => {
        const sd = [...document.querySelectorAll(".brain-round details")].find(d => d.querySelector("summary")?.textContent.includes("Sources"))
        const rows = [...sd.querySelectorAll(".brain-reading")]
        const local = rows.find(r => r.textContent.includes("Ichor src/web/live.ts"))
        const web = rows.find(r => r.textContent.includes("MDN Page Visibility API"))
        const link = web?.querySelector("a")
        return {
          localNoLink: !!local && !local.querySelector("a"),
          localFinding: !!local && local.textContent.includes("Local evidence: reconnect replays missed rows"),
          httpsOk: !!link && link.getAttribute("href") === "https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API" && link.getAttribute("rel") === "noopener noreferrer" && link.getAttribute("target") === "_blank",
          httpsFinding: !!web && web.textContent.includes("Browsers throttle background timers"),
        }
      })()`)
      assert.deepEqual(sourcesOk, { localNoLink: true, localFinding: true, httpsOk: true, httpsFinding: true }, width + " sources check failed")
      await shot(width + "-research-expanded")
      // Toggle Reasoning and Sources with unsent text and verify composer identity is preserved.
      await click(page, ".brain-round summary", "Reasoning")
      await click(page, ".brain-round summary", "Sources")
      await click(page, ".brain-round summary", "Reasoning")
      await click(page, ".brain-round summary", "Sources")
      const keptDraft = await page.eval<{ value: string; sameNode: boolean; choicesDisabled: boolean }>(`({
        value: document.querySelector(".brainstorm textarea").value,
        sameNode: window.__planArea === document.querySelector(".brainstorm textarea"),
        choicesDisabled: [...document.querySelectorAll(".brain-round .brain-row")].every(b => b.disabled),
      })`)
      assert.deepEqual(keptDraft, { value: unsent, sameNode: true, choicesDisabled: true }, width + " composer state changed while toggling disclosures")
      // Reopen the saved draft after reload and verify input, history, and unchanged decisions.
      await page.reload()
      await click(page, "[data-plan-open=grand]")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Plan offline replay")
      await wait(page, 'document.querySelector(".brain-round h3")?.textContent.includes(' + JSON.stringify(longResearch.question!) + ')')
      const reopened = await page.eval<{ value: string; tradeoff: string; labels: string[]; recommended: string[]; choicesDisabled: boolean }>(`({
        value: document.querySelector(".brainstorm textarea").value,
        tradeoff: document.querySelector(".brain-round .brain-tradeoff")?.textContent.trim() || "",
        labels: [...document.querySelectorAll(".brain-round .brain-row strong")].map(el => el.textContent.trim()),
        recommended: [...document.querySelectorAll(".brain-round .brain-row[data-recommend] strong")].map(el => el.textContent.trim()),
        choicesDisabled: [...document.querySelectorAll(".brain-round .brain-row")].every(b => b.disabled),
      })`)
      assert.deepEqual(reopened, {
        value: unsent,
        tradeoff: longTradeoff,
        labels: ["Server replay cursor", "Client cache reconcile", "Measure cellular delay first"],
        recommended: ["Server replay cursor"],
        choicesDisabled: true,
      }, width + " reopened draft did not preserve input or decisions")
      await click(page, ".brainstorm summary", "Conversation")
      await wait(page, 'document.querySelector(".brainstorm").innerText.includes("Plan offline replay")')
      await page.eval(`(() => {
        const el = document.querySelector(".brainstorm textarea")
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, "")
        el.dispatchEvent(new Event("input", { bubbles: true }))
      })()`)
      // Legacy research reply without tradeoff: no invented summary, consequences up front, full text reachable.
      await page.reload()
      await click(page, "[data-plan-open=grand]")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Legacy long research")
      await wait(page, 'document.querySelector(".brain-round h3")?.textContent.includes(' + JSON.stringify(legacyLong.question!) + ')')
      const legacyState = await page.eval<{ hasTradeoff: boolean; consequences: string[]; reasoningClosed: boolean }>(`(() => {
        const rd = document.querySelector(".brain-round .brain-reasoning")
        return {
          hasTradeoff: !!document.querySelector(".brain-round .brain-tradeoff"),
          consequences: [...document.querySelectorAll(".brain-round .brain-row small")].map(el => el.textContent.trim()),
          reasoningClosed: !!rd && !rd.open,
        }
      })()`)
      assert.deepEqual(legacyState, {
        hasTradeoff: false,
        consequences: ["Clearer on phones, may hide diagnostic detail until tapped.", "All context stays visible, pushing actions further down."],
        reasoningClosed: true,
      }, width + " legacy research reply state mismatch")
      await click(page, ".brain-round summary", "Reasoning")
      await wait(page, 'document.querySelector(".brain-round .brain-reasoning")?.open')
      assert.ok(await page.eval<boolean>('document.querySelector(".brain-round .brain-reasoning").innerText.includes(' + JSON.stringify(legacyTail) + ')'), width + " legacy Reasoning missing full tail")
      await click(page, ".brain-round summary", "Sources")
      await wait(page, 'document.querySelector(".brain-round").innerText.includes("Local legacy fixture")')
      await page.reload()
      await click(page, "[data-plan-open=grand]")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Make Ichor faster")
      await wait(page, '!!document.querySelector(".brain-round [data-recommend]")')
      await shot(width + "-challenge")
      await page.reload()
      await click(page, "[data-plan-open=grand]")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Better reconnects")
      await wait(page, '!!document.querySelector(".brain-start button")')
      await shot(width + "-review")
      if (width === 360) {
        await click(page, ".brainstorm summary", "Revisit choices")
        await click(page, ".brainstorm button", "Compare with Measure first")
        await wait(page, 'document.querySelector(".brainstorm textarea").value.includes("Measure first") && document.querySelector(".brain-start button").disabled')
        await click(page, ".gk-sheet-close")
        await page.eval('location.hash="#w/ichor/chat"')
        await click(page, ".gchat .write textarea")
        await page.type("start my private wish")
        await click(page, ".gchat [data-plan-open=ichor]")
        await wait(page, 'document.querySelector(".brainstorm textarea")?.value === "start my private wish"')
        await click(page, ".brainstorm button", "Brainstorm")
        // There is no God server here. The draft must still survive and be safe to retry.
        await wait(page, 'document.querySelector(".brainstorm")?.innerText.includes("Try again")')
        await click(page, ".brainstorm summary", "Conversation")
        await wait(page, 'document.querySelector(".brainstorm")?.innerText.includes("start my private wish")')
        await click(page, ".brainstorm button", "Save for later")
        await wait(page, 'document.querySelector(".gchat .write textarea")?.value === ""')
        assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0)
        assert.equal(app.ts.privateRows("planning").length, 5)
        console.log("Plan first saved the typed wish when the God was unavailable. Chat cleared and typing start created no work.")
      }
      if (width === 1440) {
        assert.equal(app.ts.docs("quest").length, 0)
        await click(page, ".brain-start button", "Start 3 quests")
        await wait(page, 'document.querySelector(".brainstorm")?.innerText.includes("Q1")')
        await shot(width + "-started")
        const progress = await page.eval<string>('document.querySelector(".brain-round").innerText')
        assert.ok(!progress.includes(review.text), "Pre-start review is still shown as live progress")
        assert.match(progress, /0 of 3 delivered/)
        await click(page, ".brainstorm summary", "Conversation")
        await wait(page, 'document.querySelector(".brainstorm").innerText.includes(' + JSON.stringify(review.text) + ')')
        assert.equal(app.ts.docs("quest").length, 3)
        assert.equal(app.ts.docs("message").length, 0)
        console.log("Start 3 quests created three records across two workspaces with no chat messages.")
        await click(page, ".gk-sheet-close")
        await page.eval('location.hash="#w/terra/chat"')
        await click(page, ".gchat .write textarea")
        await page.type("Send this directly")
        await click(page, ".gchat-plan")
        await wait(page, 'document.querySelector(".brainstorm textarea")?.value === "Send this directly"')
        await click(page, ".gk-sheet-close")
        await click(page, ".gchat .write .send")
        await wait(page, 'document.querySelector(".gchat .write textarea")?.value === ""')
        await click(page, ".gchat .write textarea")
        await page.type("Plan this instead")
        await click(page, ".gchat-plan")
        await wait(page, '!!document.querySelector(".brainstorm textarea")')
        assert.equal(await page.eval('document.querySelector(".brainstorm textarea").value'), "Plan this instead")
        await click(page, ".brainstorm textarea")
        await page.key("End")
        await page.type(" privately")
        await page.reload()
        await wait(page, 'document.querySelector(".gchat .write textarea")?.value === "Plan this instead"')
        await click(page, ".gchat-plan")
        await wait(page, 'document.querySelector(".brainstorm textarea")?.value === "Plan this instead privately"')
        console.log("Plan first picked up the next wish after direct Send and kept separate planner edits across reload.")
      }
      console.log(width + "px · selected projects, opened a challenge and resumed the review after reload.")
    } catch (error) {
      console.error((await page.eval<string>("document.body.innerText")).slice(-900))
      throw error
    } finally { await page.close() }
  }
} finally {
  await browser.close()
  await app.close()
}
