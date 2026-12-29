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
const baselineReview: PlanReply = {
  phase: "review",
  text: "Baseline plan for reconnects across Ichor and TerraScale.",
  briefs: [
    { project: "ichor", title: "Measure reconnect delays", goal: "Capture baseline reconnect timing on a phone.", proof: "Repeat one disconnect and log timings.", after: [], reviewOnly: true },
    { project: "terra", title: "Expose catch-up completion", goal: "Emit a completion event when replay ends.", proof: "Unit test shows event fires after replay.", after: [] },
    { project: "ichor", title: "Remove stale draft banners", goal: "Clear outdated banners after reconnect.", proof: "Banner clears once state catches up.", after: [0] },
  ],
  proof: "A phone shows current quests after a brief disconnect.",
}
const skippedReview: PlanReply = {
  phase: "review",
  text: "Intermediate draft skipped before opening the latest review.",
  briefs: [
    { project: "ichor", title: "Measure reconnect delays", goal: "Capture baseline reconnect timing on Wi-Fi and LTE.", proof: "Repeat one disconnect and log timings.", after: [], reviewOnly: true },
    { project: "terra", title: "Expose catch-up completion", goal: "Emit a completion event when replay ends.", proof: "Unit test shows event fires after replay.", after: [] },
  ],
  proof: "A phone shows current quests on both Wi-Fi and LTE.",
}
const revisedReview: PlanReply = {
  phase: "review",
  text: "Revised plan: drop banner cleanup, add reload guard, tighten timing and proof.",
  briefs: [
    { project: "ichor", title: "Measure reconnect delays", goal: "Capture reconnect timing on a phone after a 15-second drop.", proof: "Repeat one disconnect and log timings.", after: [], reviewOnly: true },
    { project: "terra", title: "Expose catch-up completion", goal: "Emit a completion event when replay ends.", proof: "Prove a missed deletion is detected on reconnect.", after: [] },
    { project: "ichor", title: "Avoid unnecessary reloads", goal: "Adopt the catch-up signal before reloading state.", proof: "Verify a missed deletion on a phone without full reload.", after: [0, 1] },
  ],
  proof: "A phone shows the right quests after a 15-second disconnect with no missed deletions.",
}
const staleUpdateReview: PlanReply = {
  phase: "review",
  text: "Newer revision saved in another tab after your review opened.",
  briefs: [
    ...revisedReview.briefs!.slice(0, 2),
    { project: "ichor", title: "Avoid unnecessary reloads", goal: "Adopt the catch-up signal before reloading state and preserve drafts.", proof: "Verify a missed deletion on a phone without full reload.", after: [0, 1] },
  ],
  proof: "A phone shows current quests and keeps unsent drafts after a 15-second disconnect.",
}
const resumeId = "3".padStart(24, "0")
const seed = (n: number, text: string, reply: PlanReply, extraTurns?: PlanDraft["turns"]) => {
  const id = String(n).padStart(24, "0")
  const d: PlanDraft = { id, by: owner.id, updated: Date.now(), version: 10,
    projects: ["ichor", "terra"], turns: extraTurns ?? (reply.phase === "review"
      ? [{ text, reply: question }, { text: "Keep the SDK feature", reply }]
      : [{ text, reply }]) }
  if (d.id === resumeId) {
    d.updated += 1000
    d.turns = [{ text, reply: question }, { text: "Measure first", reply: { ...question,
      phase: "proof", question: "Which outage should we measure?", text: "Try the train tunnel." } }]
  }
  app.ts.seedPrivate("planning", d.id, { ...d, ownerContext: true })
  return d
}
const wait = (page: BrowserPage, exp: string) => page.waitFor(exp, exp, 15_000)
async function waitPrivateChange(id: string, beforeJson: string) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const row = app.ts.privateRows<PlanDraft & Record<string, unknown>>("planning").find(r => r.id === id)
    if (row && JSON.stringify(row) !== beforeJson) return row
    await Bun.sleep(100)
  }
  throw new Error("Timed out waiting for reviewed acknowledgement on draft " + id)
}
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
async function checkResume(page: BrowserPage, width: number) {
  const before = app.ts.privateRows("planning")
  const action = "Continue your plan"
  const open = () => click(page, "[data-plan-resume=ichor]", action)
  const reply = `document.querySelector('.brainstorm textarea[aria-label="Your reply"]')`
  const restored = reply + `?.value === "Keep this unsent" && !!document.querySelector('[aria-label="Remove notes.txt"]')`
  const observe = async () => {
    await wait(page, '!!document.querySelector(".wd-god-row[data-god=ichor]")')
    // The directory also loads on the baseline. Give its private read time to settle, then assert the visible result.
    const preview = 'document.querySelector("[data-plan-resume=ichor]")?.innerText'
    const deadline = Date.now() + 15_000
    while (!await page.eval(preview) && Date.now() < deadline) await Bun.sleep(50)
    assert.ok(await page.eval('!!document.querySelector(".wd-god-row[data-god=ichor]")'), "Ichor left the directory")
    assert.match(await page.eval<string>(preview + ' ?? ""'), /Which outage should we measure\?/, "Ichor must show the latest unanswered question")
    // Observe the real socket and, once, return a different valid draft for a stale selection.
    await page.eval(`(() => {
      window.requests = []
      const send = WebSocket.prototype.send
      WebSocket.prototype.send = function(data) {
        if (typeof data === "string" && data.startsWith("{")) {
          const req = JSON.parse(data)
          if (req.order === "brainstorm") {
            window.requests.push([req.action, req.id])
            window.planSocket = this
            if (req.action === "get" && window.stale) {
              window.stale = false
              data = JSON.stringify({...req, id: "1".padStart(24, "0")})
            }
          }
        }
        return send.call(this, data)
      }
    })()`)
  }
  const reads = async (count: number) => {
    const requests = await page.eval('window.requests.filter(([action]) => action !== "resume" && action !== "list")')
    assert.deepEqual(requests, Array.from({ length: count }, () => ["get", resumeId]))
  }
  await page.setCookie({ name: "ichor", value: "planning", url: app.url })
  await page.goto(app.url + "/#w/ichor/chat")
  await click(page, ".gchat .write textarea")
  await page.type("Separate chat wish")
  await page.eval(`localStorage.setItem("files plan ${resumeId}", JSON.stringify([
    {key:"notes", id:"fixture", name:"notes.txt", type:"text/plain", size:12}
  ]))`)
  await page.eval(`(() => {
    localStorage.removeItem("last")
    for (const id of ["ichor", "terra"]) localStorage.setItem(JSON.stringify(["plan","owner","new " + id]), "9".repeat(24))
  })()`)
  await page.goto(app.url + "/")
  await observe()
  await open()
  await wait(page, reply + '?.value === "" && document.querySelector(".brain-round")?.innerText.includes("Which outage")')
  await click(page, ".brainstorm summary", "Conversation")
  await wait(page, '["Check tunnel recovery", "Where should the fix live?", "Measure first"].every(t => document.querySelector(".brainstorm details[open]")?.innerText.includes(t))')
  await click(page, ".brainstorm textarea")
  await page.type("Keep this unsent")
  await wait(page, restored)
  if (dir) await page.screenshot(dir + "/" + width + "-resumed.png")
  await click(page, ".brainstorm button", "Save for later")
  await open()
  await wait(page, restored)
  await reads(2)
  // Disconnect clears the private selection. Reopen only after the new hello refreshes the directory.
  await page.eval("window.beforeDisconnect = window.requests.length; window.planSocket.close()")
  await wait(page, 'window.requests.slice(window.beforeDisconnect).some(([a]) => a === "resume") && !document.querySelector(".brainstorm")')
  await open()
  await wait(page, restored)
  await reads(3)
  await page.reload()
  await wait(page, 'typeof window.requests === "undefined" && !!document.querySelector("[data-plan-open=grand]")')
  await observe()
  await page.eval("window.stale = true")
  await open()
  await wait(page, 'document.querySelector(".gk-sheet-body [role=alert]")?.innerText.includes("Saved plans")')
  assert.equal(await page.eval('!!document.querySelector(".brainstorm, .gk-sheet-body textarea")'), false)
  await click(page, ".gk-sheet-body button", "Try again")
  await wait(page, restored)
  await reads(2)
  await click(page, ".brainstorm button", "Save for later")
  await page.eval('location.hash="#w/ichor/chat"')
  await wait(page, 'document.querySelector(".gchat .write textarea")?.value === "Separate chat wish"')
  assert.equal(await page.eval(`["ichor", "terra"].every(id =>
    localStorage.getItem(JSON.stringify(["plan","owner","new " + id])) === "9".repeat(24)) &&
    !localStorage.getItem("ichor.reply:" + JSON.stringify(["owner", "plan " + "9".repeat(24)]))`), true)
  assert.deepEqual(app.ts.privateRows("planning"), before)
  assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0)
  console.log(width + "px · exact plan, decisions, reply and file survived close, reconnect and reload. Stale selection refused. Chat and plans unchanged.")
}

try {
  seed(1, "Make Ichor faster", question)
  seed(2, "Better reconnects", review)
  seed(3, "Check tunnel recovery", question)
  seed(5, "Plan offline replay", longResearch)
  seed(6, "Legacy long research", legacyLong)
  seed(4, "Reconnects revision", revisedReview, [
    { text: "Reconnects revision", reply: question },
    { text: "Keep the SDK feature", reply: baselineReview },
    { text: "Try dropping the last quest", reply: skippedReview },
    { text: "Drop banner cleanup and add reload guard", reply: revisedReview },
  ])
  await app.restart()
  const widths = [360, 390, 1440] as const
  const makeShot = (page: BrowserPage, width: number) => async (step: string) => {
    await Bun.sleep(250)
    const sizes = await page.eval(`[...document.querySelectorAll(".brainstorm, .brainstorm textarea, .brainstorm button, .brain-start button, .brainstorm summary, .brain-diff, .brain-diff-item, .brain-history-review")].filter(el => el.getBoundingClientRect().height).filter(el => {
      const r=el.getBoundingClientRect()
      const checkHeight = el.matches('.brainstorm, textarea, button, summary')
      return r.x < -1 || r.right > innerWidth+1 || (checkHeight && r.height < 43.9) || el.scrollWidth > el.clientWidth + 1 || (el.matches('textarea') && parseFloat(getComputedStyle(el).fontSize)<16)
    }).map(el=>[el.tagName,el.className,el.clientWidth,el.scrollWidth,el.getBoundingClientRect().height])`)
    const docOverflow = await page.eval<boolean>('document.documentElement.scrollWidth > innerWidth + 1')
    if (dir) await page.screenshot(dir + "/" + width + "-" + step + ".png")
    if (captureBefore) return
    assert.deepEqual(sizes, [], width+" "+step+" "+JSON.stringify(sizes))
    assert.equal(docOverflow, false, width+" "+step+" document overflowed horizontally")
  }
  const enterPlanner = async (page: BrowserPage) => {
    await page.goto(app.url + "/")
    await click(page, "[data-plan-open=grand]")
    await wait(page, '!!document.querySelector(".brainstorm [data-plan-project]")')
  }
  const openSaved = async (page: BrowserPage, title: string) => {
    await page.reload()
    await click(page, "[data-plan-open=grand]")
    await click(page, ".brainstorm summary", "Saved plans")
    await click(page, ".brainstorm button", title)
  }

  // Phase 1: Capture matching seeded review screens using only pre-existing selectors
  // so old-code runs save all three widths before any new-selector assertion.
  for (const width of widths) {
    const page = await browser.newPage({ width, height: width === 360 ? 740 : 844, mobile: true, isolated: true })
    const shot = makeShot(page, width)
    try {
      await page.setCookie({ name: "ichor", value: "planning", url: app.url })
      await enterPlanner(page)
      await click(page, "[data-plan-project=ichor]")
      await click(page, "[data-plan-project=terra]")
      await shot("projects")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Plan offline replay")
      await wait(page, 'document.querySelector(".brain-round :is(.brain-question, h3)")?.textContent.includes(' + JSON.stringify(longResearch.question!) + ')')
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
        const q = round.querySelector(".brain-question, h3")
        const t = round.querySelector(".brain-tradeoff")
        const c = round.querySelector("[data-option-btn], .brain-row")
        const rd = [...round.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent.includes("Reasoning"))
        const sd = [...round.querySelectorAll("details")].find(d => d.querySelector("summary")?.textContent.includes("Sources"))
        const rows = [...round.children].flatMap(el => el.matches("[data-question-options]") ? [...el.querySelectorAll("[data-option-btn]")] : [el])
        const items = rows.map(el => el.matches(".brain-question, h3") ? "question" : el.matches(".brain-tradeoff") ? "tradeoff" : el.matches("[data-option-btn], .brain-row") ? "choice" : el.matches("details") ? (el.querySelector("summary")?.textContent.trim() || "details") : el.tagName.toLowerCase())
        return {
          scrollTop: sheet.scrollTop,
          sheetBottom: Math.round(Math.min(sr.bottom, innerHeight)),
          order: items,
          question: box(q),
          tradeoff: t ? { text: t.textContent.trim(), ...box(t) } : null,
          choice: c ? { text: c.querySelector(".gk-btn-label, strong")?.textContent.replace(/^Recommended/, "").trim() || "", ...box(c) } : null,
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
        else await page.eval('document.querySelector(".brain-round :is([data-option-btn], .brain-row)")?.scrollIntoView({block:"center",behavior:"instant"})')
        await Bun.sleep(250)
        if (dir) await page.screenshot(dir + "/before-" + width + "-research-expanded.png")
        console.log("BEFORE " + width + "px captured baseline shots.")
        continue
      }
      await shot("research-open")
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
      await shot("research-expanded")
      // Toggle Reasoning and Sources with unsent text and verify composer identity is preserved.
      await click(page, ".brain-round summary", "Reasoning")
      await click(page, ".brain-round summary", "Sources")
      await click(page, ".brain-round summary", "Reasoning")
      await click(page, ".brain-round summary", "Sources")
      const keptDraft = await page.eval<{ value: string; sameNode: boolean; choicesDisabled: boolean }>(`({
        value: document.querySelector(".brainstorm textarea").value,
        sameNode: window.__planArea === document.querySelector(".brainstorm textarea"),
        choicesDisabled: document.querySelectorAll(".brain-round [data-option-btn]:disabled").length === 3,
      })`)
      assert.deepEqual(keptDraft, { value: unsent, sameNode: true, choicesDisabled: true }, width + " composer state changed while toggling disclosures")
      // Reopen the saved draft after reload and verify input, history, and unchanged decisions.
      await openSaved(page, "Plan offline replay")
      await wait(page, 'document.querySelector(".brain-round :is(.brain-question, h3)")?.textContent.includes(' + JSON.stringify(longResearch.question!) + ')')
      const reopened = await page.eval<{ value: string; tradeoff: string; labels: string[]; recommended: string[]; choicesDisabled: boolean }>(`({
        value: document.querySelector(".brainstorm textarea").value,
        tradeoff: document.querySelector(".brain-round .brain-tradeoff")?.textContent.trim() || "",
        labels: [...document.querySelectorAll(".brain-round [data-option-btn] .gk-btn-label")].map(el => el.textContent.replace(/^Recommended/, "").trim()),
        recommended: [...document.querySelectorAll(".brain-round [data-option-btn][data-recommended] .gk-btn-label")].map(el => el.textContent.replace(/^Recommended/, "").trim()),
        choicesDisabled: document.querySelectorAll(".brain-round [data-option-btn]:disabled").length === 3,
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
      await openSaved(page, "Legacy long research")
      await wait(page, 'document.querySelector(".brain-round :is(.brain-question, h3)")?.textContent.includes(' + JSON.stringify(legacyLong.question!) + ')')
      const legacyState = await page.eval<{ hasTradeoff: boolean; consequences: string[]; reasoningClosed: boolean }>(`(() => {
        const rd = document.querySelector(".brain-round .brain-reasoning")
        return {
          hasTradeoff: !!document.querySelector(".brain-round .brain-tradeoff"),
          consequences: [...document.querySelectorAll(".brain-round [data-option-btn] .gqopt-detail")].map(el => el.textContent.trim()),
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
      await openSaved(page, "Make Ichor faster")
      await wait(page, `(() => {
        const marked = [...document.querySelectorAll(".brain-round button")]
          .filter(button => button.getClientRects().length && /Recommended|Suggested/i.test(button.innerText))
        return marked.length === 1 && marked[0].matches("[data-recommended]") && /Measure first/i.test(marked[0].innerText)
      })()`)
      await shot("challenge")
      await openSaved(page, "Better reconnects")
      await wait(page, '!!document.querySelector(".brain-start button")')
      await shot("review")
      await openSaved(page, "Reconnects revision")
      await wait(page, '!!document.querySelector(".brain-start button") && document.querySelector(".brainstorm")?.innerText.includes(' + JSON.stringify(revisedReview.text) + ')')
      await shot("revised-review")
      console.log(width + "px · captured projects, challenge, first review and seeded revision review.")
    } catch (error) {
      console.error((await page.eval<string>("document.body.innerText")).slice(-900))
      throw error
    } finally { await page.close() }
  }

  for (const width of widths) {
    const page = await browser.newPage({ width, height: width === 360 ? 740 : 844, mobile: true, isolated: true })
    try { await checkResume(page, width) } finally { await page.close() }
  }

  // Phase 2: Verify acknowledgement, labelled changes, persistent comparison, history,
  // unchanged vs no baseline, stale Start recovery, Retry Start and draft recovery.
  for (const [idx, width] of widths.entries()) {
    if (captureBefore) break
    const page = await browser.newPage({ width, height: width === 360 ? 740 : 844, mobile: true, isolated: true })
    const shot = makeShot(page, width)
    const draftTitle = "Plan review " + width
    const baseline = seed(10 + idx, draftTitle, baselineReview)
    await Bun.sleep(200)
    const initialJson = JSON.stringify(app.ts.privateRows("planning").find(r => r.id === baseline.id))
    try {
      await page.setCookie({ name: "ichor", value: "planning", url: app.url })
      await enterPlanner(page)
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", draftTitle)
      await wait(page, '!!document.querySelector(".brain-start button") && document.querySelector(".brainstorm")?.innerText.includes(' + JSON.stringify(baselineReview.text) + ')')
      assert.ok(await page.eval<boolean>('!!document.querySelector("[data-plan-diff=none]") && !document.querySelector("[data-plan-diff=unchanged]")'),
        width + "px first review must distinguish no earlier review from an unchanged plan")
      const ackedRow = await waitPrivateChange(baseline.id, initialJson)
      await Bun.sleep(300)
      const revisedVersion = Math.max(Number(ackedRow.version ?? 10), 10) + 2
      const revisedTurns: PlanDraft["turns"] = [
        ...ackedRow.turns,
        { text: "Try dropping the last quest", reply: skippedReview },
        { text: "Drop banner cleanup and add reload guard", reply: revisedReview },
      ]
      app.ts.seedPrivate("planning", baseline.id, { ...ackedRow, version: revisedVersion, updated: Date.now(), turns: revisedTurns })
      await Bun.sleep(200)
      const preRevisedJson = JSON.stringify(app.ts.privateRows("planning").find(r => r.id === baseline.id))
      await openSaved(page, draftTitle)
      await wait(page, '!!document.querySelector("[data-plan-diff=changed]") && document.querySelector(".brainstorm")?.innerText.includes(' + JSON.stringify(revisedReview.text) + ')')
      const diffCheck = await page.eval<{ kinds: string[]; text: string }>(`({
        kinds: [...document.querySelectorAll("[data-plan-diff=changed] [data-kind]")].map(el => el.getAttribute("data-kind") || ""),
        text: document.querySelector("[data-plan-diff=changed]")?.innerText || "",
      })`)
      for (const kind of ["added", "revised", "dropped", "check"]) {
        assert.ok(diffCheck.kinds.includes(kind), width + "px missing change kind " + kind + " in " + JSON.stringify(diffCheck))
      }
      assert.match(diffCheck.text, /Before/)
      assert.match(diffCheck.text, /Now/)
      assert.match(diffCheck.text, /1 skipped/)
      assert.match(diffCheck.text, /Avoid unnecessary reloads/)
      assert.match(diffCheck.text, /Measure reconnect delays/)
      assert.match(diffCheck.text, /Remove stale draft banners/)
      assert.match(diffCheck.text, /Expose catch-up completion/)
      await shot("review-changes")

      // Expand full current plan item and combined proof.
      await click(page, ".brain-brief summary", "Avoid unnecessary reloads")
      await click(page, ".brain-round details summary", "How we’ll prove it")
      await wait(page, 'document.querySelector(".brain-round")?.innerText.includes("Adopt the catch-up signal before reloading state.")')
      await shot("review-current-expanded")

      // Wait for acknowledgement of the revised turn, then verify comparison persists after reload.
      const ackedRevised = await waitPrivateChange(baseline.id, preRevisedJson)
      await Bun.sleep(300)
      await openSaved(page, draftTitle)
      await wait(page, '!!document.querySelector("[data-plan-diff=changed]") && document.querySelectorAll("[data-plan-diff=changed] [data-kind]").length >= 4')

      // Expand historical structured reviews in Conversation; ensure no Start or quest status appears inside history.
      await click(page, ".brainstorm summary", "Revisit choices")
      await wait(page, 'document.querySelectorAll("[data-plan-history-review]").length === 3')
      await click(page, '[data-plan-history-review="1"] summary')
      await click(page, '[data-plan-history-review="2"] summary')
      const historyCheck = await page.eval<{ text: string; hasStart: boolean; skippedLabel: boolean; questStatus: boolean }>(`(() => {
        const nodes = [...document.querySelectorAll("[data-plan-history-review]")]
        const text = nodes.map(n => n.innerText).join("\\n")
        return {
          text,
          hasStart: nodes.some(n => [...n.querySelectorAll("button")].some(b => /Start/i.test(b.textContent || ""))),
          skippedLabel: /Skipped/i.test(document.querySelector('[data-plan-history-review="2"]')?.innerText || ""),
          questStatus: /\\bQ\\d+\\b|delivered/i.test(text),
        }
      })()`)
      assert.equal(historyCheck.hasStart, false, width + "px history must never attach Start buttons")
      assert.equal(historyCheck.skippedLabel, true, width + "px skipped review must be labelled")
      assert.equal(historyCheck.questStatus, false, width + "px history must never show live quest status")
      assert.match(historyCheck.text, /Clear outdated banners after reconnect\./)
      assert.match(historyCheck.text, /After Measure reconnect delays/)
      assert.match(historyCheck.text, /Wi-Fi and LTE/)
      await shot("review-history-expanded")

      // Trigger stale Start rejection from an outdated tab while keeping unsent input and no automatic approval.
      const staleVersion = Math.max(Number(ackedRevised.version ?? revisedVersion), revisedVersion) + 1
      app.ts.seedPrivate("planning", baseline.id, {
        ...ackedRevised,
        version: staleVersion,
        updated: Date.now(),
        turns: [...ackedRevised.turns, { text: "Keep unsent drafts on reconnect", reply: staleUpdateReview }],
      })
      await Bun.sleep(250)
      await click(page, ".brain-start button", "Start 3 quests")
      await wait(page, '!!document.querySelector("[data-plan-refresh=stale]") && document.querySelector(".brain-start button").disabled')
      assert.equal(app.ts.docs("quest").length, 0, width + "px stale Start must not launch quests")
      await click(page, ".brainstorm textarea")
      await page.type("Keep my unsent note")
      await shot("stale-start")
      await click(page, "[data-plan-refresh=stale]", "Reopen latest review")
      await wait(page, 'document.querySelector(".brainstorm")?.innerText.includes(' + JSON.stringify(staleUpdateReview.text) + ')')
      assert.equal(await page.eval<string>('document.querySelector(".brainstorm textarea").value'), "Keep my unsent note")
      assert.equal(app.ts.docs("quest").length, 0, width + "px reopening latest review must not auto-start quests")

      if (width === 390) {
        const same = seed(20, "Unchanged check", baselineReview)
        await Bun.sleep(200)
        const sameInitial = JSON.stringify(app.ts.privateRows("planning").find(r => r.id === same.id))
        await openSaved(page, "Unchanged check")
        await wait(page, '!!document.querySelector("[data-plan-diff=none]")')
        const sameAcked = await waitPrivateChange(same.id, sameInitial)
        await Bun.sleep(300)
        app.ts.seedPrivate("planning", same.id, {
          ...sameAcked,
          version: Math.max(Number(sameAcked.version ?? 10), 10) + 1,
          updated: Date.now(),
          turns: [...sameAcked.turns, { text: "Confirm unchanged plan", reply: baselineReview }],
        })
        await Bun.sleep(200)
        await openSaved(page, "Unchanged check")
        await wait(page, '!!document.querySelector("[data-plan-diff=unchanged]") && !document.querySelector("[data-plan-diff=none]")')
        assert.match(await page.eval<string>('document.querySelector("[data-plan-diff=unchanged]").innerText'), /Unchanged/)
        console.log("390px · verified unchanged review is distinct from no baseline.")
      }

      if (width === 360) {
        await openSaved(page, "Better reconnects")
        await wait(page, '!!document.querySelector(".brain-start button")')
        await click(page, ".brainstorm summary", "Revisit choices")
        await click(page, ".brainstorm button", "Compare with Measure first")
        await wait(page, 'document.querySelector(".brainstorm textarea").value.includes("Measure first") && document.querySelector(".brain-start button").disabled')
        await click(page, ".gk-sheet-close")
        const beforeRows = app.ts.privateRows("planning").length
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
        assert.equal(app.ts.privateRows("planning").length, beforeRows + 1)
        console.log("Plan first saved the typed wish when the God was unavailable. Chat cleared and typing start created no work.")
      }

      if (width === 1440) {
        assert.equal(app.ts.docs("quest").length, 0)
        await openSaved(page, "Better reconnects")
        await wait(page, '!!document.querySelector(".brain-start button")')
        await click(page, ".brain-start button", "Start 3 quests")
        await wait(page, 'document.querySelector(".brainstorm")?.innerText.includes("Q1")')
        await shot("started")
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
      console.log(width + "px · verified changes, persistence, history, stale Start recovery and accessible controls.")
    } catch (error) {
      console.error((await page.eval<string>("document.body.innerText")).slice(-900))
      throw error
    } finally { await page.close() }
  }
} finally {
  await browser.close()
  await app.close()
}
