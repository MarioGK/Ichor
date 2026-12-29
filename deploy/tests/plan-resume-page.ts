/** Browser check for private "Continue your plan" shortcuts in All Gods across accounts, reconnects, and viewports. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage } from "../page.ts"

const captureBefore = process.argv.includes("--capture=before") || process.env.ICHOR_RESUME_CAPTURE === "before"
const chromeBin = findChromium()
if (!chromeBin) {
  if (process.env.ICHOR_TEST !== "1") throw new Error("Plan resume proof needs Chrome.")
  console.log("Plan resume browser checks skipped because Chrome is unavailable.")
  process.exit(0)
}

const dir = process.env.ICHOR_RESUME_SHOTS
if (dir) mkdirSync(dir, { recursive: true })

const owner = { id: "owner", role: "owner" as const, email: "owner@example.com", name: "Owner", at: 1 }
const memberA = { id: "member-a", role: "guest" as const, email: "membera@example.com", name: "Member A", at: 2 }
const memberB = { id: "member-b", role: "guest" as const, email: "memberb@example.com", name: "Member B", at: 3 }

const ichorProject = { ...project, id: "ichor", name: "Ichor", members: [memberA.id] }
const terraProject = { ...project, id: "terra", name: "TerraScale", push: "alone", members: [memberA.id, memberB.id] }
// Keep both members in All Gods after revocation. A single workspace opens chat directly.
const atlasProject = { ...project, id: "atlas", name: "Atlas", members: [memberA.id, memberB.id] }
const archivedProject = { ...project, id: "old", name: "Archived God", archived: 100, members: [memberA.id] }
const projects = [ichorProject, terraProject, atlasProject, archivedProject]

const OWNER_MULTI_Q = "Should the shared reconnect token live inside TerraScale or Ichor first when handling superlongunbrokenidentifierwithoutanyspaces across phones?"
const OWNER_OLDER_Q = "Older owner question that must not win over the newer multi-project plan?"
const OWNER_ARCHIVED_Q = "Archived project plan question that must stay hidden?"
const MEMBER_A_ICHOR_Q = "Member A private ichor question that must never leak to owner or member B?"
const MEMBER_A_TERRA_Q = "Member A private terra question for second workspace?"
const MEMBER_A_MULTI_Q = "Unauthorized member multi-project question that must stay hidden?"

const baseTime = Date.now() - 60_000

const app = await startIchor({
  docs: [
    { kind: "user", doc: owner },
    { kind: "user", doc: memberA },
    { kind: "user", doc: memberB },
    ...projects.map(doc => ({ kind: "project", doc })),
  ],
  sessions: [
    { token: "owner-sess", user: owner.id, email: owner.email },
    { token: "member-a-sess", user: memberA.id, email: memberA.email },
    { token: "member-b-sess", user: memberB.id, email: memberB.email },
  ],
})

const browser = await startBrowser({ chromeBin })

function seedDraft(n: number, opts: {
  by: string
  ownerContext: boolean
  projects: string[]
  updated: number
  text: string
  reply?: PlanReply
  busy?: boolean
}) {
  const d: PlanDraft = {
    id: String(n).padStart(24, "0"),
    by: opts.by,
    version: 3,
    updated: opts.updated,
    projects: opts.projects,
    ...(opts.busy && { busy: true }),
    turns: [{ text: opts.text, reply: opts.reply }],
  }
  app.ts.seedPrivate("planning", d.id, { ...d, ownerContext: opts.ownerContext })
  return d
}

const askReply = (question: string): PlanReply => ({
  phase: "doubts",
  text: "Let's clarify one decision before planning quests.",
  question,
  choices: [
    { label: "Keep it small", detail: "Start with the narrowest path.", recommended: true },
    { label: "Do both", detail: "Handle both workspaces together." },
  ],
})

const reviewReply: PlanReply = {
  phase: "review",
  text: "Ready to review.",
  briefs: [{ project: "atlas", title: "Tidy atlas docs", goal: "Clarify README.", proof: "Read updated file.", after: [] }],
  proof: "README matches behavior.",
}

const ownerMultiDraft = seedDraft(1, {
  by: owner.id,
  ownerContext: true,
  projects: ["ichor", "terra"],
  updated: baseTime + 500,
  text: "Coordinate reconnects across Ichor and TerraScale",
  reply: askReply(OWNER_MULTI_Q),
})
const ownerOlder = seedDraft(2, {
  by: owner.id,
  ownerContext: true,
  projects: ["ichor"],
  updated: baseTime + 300,
  text: "Older local plan",
  reply: askReply(OWNER_OLDER_Q),
})
const ownerReview = seedDraft(3, {
  by: owner.id,
  ownerContext: true,
  projects: ["atlas"],
  updated: baseTime + 400,
  text: "Atlas review plan",
  reply: reviewReply,
})
seedDraft(4, {
  by: owner.id,
  ownerContext: true,
  projects: ["ichor", "old"],
  updated: baseTime + 600,
  text: "Includes archived project",
  reply: askReply(OWNER_ARCHIVED_Q),
})
const memberAIchorDraft = seedDraft(5, {
  by: memberA.id,
  ownerContext: false,
  projects: ["ichor"],
  updated: baseTime + 450,
  text: "Member A ichor plan",
  reply: askReply(MEMBER_A_ICHOR_Q),
})
seedDraft(6, {
  by: memberA.id,
  ownerContext: false,
  projects: ["terra"],
  updated: baseTime + 420,
  text: "Member A terra plan",
  reply: askReply(MEMBER_A_TERRA_Q),
})
seedDraft(7, {
  by: memberA.id,
  ownerContext: false,
  projects: ["ichor", "terra"],
  updated: baseTime + 700,
  text: "Member A multi-project plan",
  reply: askReply(MEMBER_A_MULTI_Q),
})
const ownerRetry = seedDraft(8, {
  by: owner.id,
  ownerContext: true,
  projects: ["atlas"],
  updated: baseTime + 350,
  text: "Retry import for averylongworkspaceidentifierwithoutanyseparators",
  busy: true,
})

await app.restart()

const probeScript = `(() => {
  const RealWS = window.WebSocket
  const state = window.__resumeProbe = {
    requests: [],
    responses: [],
    holdNext: false,
    held: [],
    active: null,
    hellos: 0,
    closeActive() {
      if (state.active) {
        try { state.active.close(4000, "test") } catch {}
      }
    },
    releaseHeld() {
      const pending = state.held.splice(0)
      for (const fn of pending) fn()
      return pending.length
    },
    reset() {
      state.requests.length = 0
      state.responses.length = 0
      state.held.length = 0
      state.holdNext = false
    },
  }
  class ProbeWS extends RealWS {
    constructor(url, protocols) {
      super(url, protocols)
      state.active = this
      this._handler = null
      super.addEventListener("message", event => {
        let msg = null
        try { msg = JSON.parse(event.data) } catch {}
        if (msg && msg.hello) {
          state.hellos++
          state.account = msg.me?.id
        }
        if (msg && msg.brainstorm && state.requests.some(r => r.ticket === msg.brainstorm.ticket)) {
          let parsed = null
          try { parsed = JSON.parse(msg.brainstorm.output) } catch {}
          state.responses.push({ ticket: msg.brainstorm.ticket, output: parsed })
          if (state.thinking) {
            const row = parsed.find(d => d.id === state.thinking)
            state.thinking = null
            row.status = "busy"
            msg.brainstorm.output = JSON.stringify(parsed)
            event = new MessageEvent("message", { data: JSON.stringify(msg) })
          }
          if (state.failNext) {
            state.failNext = false
            msg.brainstorm.output = "Internal provider error"
            event = new MessageEvent("message", { data: JSON.stringify(msg) })
          }
          if (state.holdNext) {
            state.holdNext = false
            const handler = this._handler
            state.held.push(() => { if (handler) handler.call(this, event) })
            return
          }
        }
        if (this._handler) this._handler.call(this, event)
      })
    }
    set onmessage(fn) { this._handler = typeof fn === "function" ? fn : null }
    get onmessage() { return this._handler }
    send(data) {
      try {
        const msg = JSON.parse(data)
        if (msg && msg.order === "brainstorm" && msg.action === "resume") {
          state.requests.push({ ticket: msg.ticket, at: Date.now(), include: msg.include })
        }
      } catch {}
      return super.send(data)
    }
  }
  window.WebSocket = ProbeWS
})()`

const wait = (page: BrowserPage, expr: string, timeoutMs = 15_000) => page.waitFor(expr, expr, timeoutMs)

async function tap(page: BrowserPage, selector: string, label = "") {
  const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el => !el.disabled && ${label ? `el.textContent?.includes(${JSON.stringify(label)})` : "true"})`
  await wait(page, `!!(${find})`)
  const point = await page.eval<{ x: number; y: number }>(`(async () => {
    const el = ${find}
    el.scrollIntoView({ block: "center", behavior: "instant" })
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
    const r = el.getBoundingClientRect()
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    if (!el.contains(document.elementFromPoint(x, y))) throw new Error((el.textContent || el.className) + " is covered")
    return { x, y }
  })()`)
  await page.touchTap(point.x, point.y)
}

async function checkLayout(page: BrowserPage, label: string, expectShortcut: boolean) {
  await Bun.sleep(200)
  const problems = await page.eval<string[]>(`(() => {
    const issues = []
    if (document.documentElement.scrollWidth > innerWidth + 1) {
      issues.push("document horizontal overflow: " + document.documentElement.scrollWidth + " > " + innerWidth)
    }
    const world = document.querySelector(".wd-page")
    if (world && world.scrollWidth > world.clientWidth + 1) {
      issues.push("world horizontal overflow: " + world.scrollWidth + " > " + world.clientWidth)
    }
    for (const el of document.querySelectorAll(".wd-god-row, .wd-search-input, [data-plan-index], [data-plan-entry]${expectShortcut ? ", .wd-god-resume" : ""}")) {
      const r = el.getBoundingClientRect()
      if (!r.height) continue
      if (r.x < -1 || r.right > innerWidth + 1) issues.push(el.className + " clipped horizontally")
      if (r.height < 43.9) issues.push(el.className + " tap target too short: " + r.height)
      if (el.scrollWidth > el.clientWidth + 1) issues.push(el.className + " inner overflow: " + el.scrollWidth + " > " + el.clientWidth)
      if (el.matches("input, textarea") && parseFloat(getComputedStyle(el).fontSize) < 16) {
        issues.push(el.className + " font-size < 16px")
      }
    }
    return issues
  })()`)
  assert.deepEqual(problems, [], `${label}: ${JSON.stringify(problems)}`)
}

async function assertNoLeaks(page: BrowserPage, snippets: string[], label: string) {
  const leaks = await page.eval<string[]>(`(() => {
    const targets = ${JSON.stringify(snippets)}
    const found = []
    const check = (where, value) => {
      for (const s of targets) if (s && value.includes(s)) found.push(where + ":" + s.slice(0, 24))
    }
    check("url", location.href)
    check("title", document.title)
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k) check("localStorage:" + k, String(localStorage.getItem(k) || ""))
    }
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i)
      if (k) check("sessionStorage:" + k, String(sessionStorage.getItem(k) || ""))
    }
    return found
  })()`)
  assert.deepEqual(leaks, [], `${label}: leaked snippets ${JSON.stringify(leaks)}`)
}

try {
  for (const width of [360, 390, 1440]) {
    const page = await browser.newPage({
      width,
      height: width === 360 ? 740 : 844,
      mobile: width < 1000,
      isolated: true,
    })
    try {
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: probeScript })
      await page.setCookie({ name: "ichor", value: "owner-sess", url: app.url })
      await page.goto(app.url + "/")
      await wait(page, '!!document.querySelector(".wd-god-row[data-god=ichor]") && !!document.querySelector(".wd-god-row[data-god=terra]")')

      if (captureBefore) {
        await checkLayout(page, `${width}px before`, false)
        if (dir) await page.screenshot(`${dir}/${width}-before.png`)
        console.log(`${width}px baseline captured without asserting the new shortcut.`)
        continue
      }

      // The old directory loads both Gods but never requests their private plans.
      const requested = "window.__resumeProbe.requests.length > 0"
      const deadline = Date.now() + 15_000
      while (!await page.eval<boolean>(requested) && Date.now() < deadline) await Bun.sleep(50)
      assert.ok(await page.eval<boolean>(requested), "All Gods must request private plans for Continue your plan")

      await wait(page, '!!document.querySelector("[data-plan-resume=ichor]") && !!document.querySelector("[data-plan-resume=terra]")')
      const state = await page.eval<{
        reqCount: number
        respCount: number
        ichorLabel: string
        terraLabel: string
        ichorDraft: string
        terraDraft: string
        nestedCount: number
        hasDataGodOnResume: boolean
        atlasHasResume: boolean
        bodyText: string
        resumeHeight: number
      }>(`(() => {
        const ichor = document.querySelector("[data-plan-resume=ichor]")
        const terra = document.querySelector("[data-plan-resume=terra]")
        return {
          reqCount: window.__resumeProbe.requests.length,
          respCount: window.__resumeProbe.responses.length,
          ichorLabel: ichor?.getAttribute("aria-label") || "",
          terraLabel: terra?.getAttribute("aria-label") || "",
          ichorDraft: ichor?.getAttribute("data-plan-draft") || "",
          terraDraft: terra?.getAttribute("data-plan-draft") || "",
          nestedCount: document.querySelectorAll(".wd-god-row [data-plan-resume], [data-god] [data-plan-resume]").length,
          hasDataGodOnResume: [...document.querySelectorAll("[data-plan-resume]")].some(el => el.hasAttribute("data-god")),
          atlasHasResume: !!document.querySelector("[data-plan-resume=atlas]"),
          bodyText: document.body.innerText,
          resumeHeight: ichor ? ichor.getBoundingClientRect().height : 0,
        }
      })()`)

      assert.equal(state.nestedCount, 0, "Continue your plan button must never be nested inside God button")
      assert.equal(state.hasDataGodOnResume, false, "Continue your plan button must not carry data-god")
      assert.equal(state.atlasHasResume, false, "Review-only plan must not show a resume shortcut")
      assert.ok(state.reqCount >= 1 && state.respCount >= 1, "Expected real brainstorm resume socket exchange")
      assert.equal(state.ichorDraft, ownerMultiDraft.id)
      assert.equal(state.terraDraft, ownerMultiDraft.id)
      assert.ok(state.ichorLabel.includes("Continue your plan") && state.ichorLabel.includes(OWNER_MULTI_Q))
      assert.ok(state.terraLabel.includes("Continue your plan") && state.terraLabel.includes(OWNER_MULTI_Q))
      assert.ok(!state.bodyText.includes(OWNER_OLDER_Q), "Older draft must not beat newer draft")
      assert.ok(!state.bodyText.includes(OWNER_ARCHIVED_Q), "Plan with archived project must not render")
      assert.ok(!state.bodyText.includes(MEMBER_A_ICHOR_Q), "Other account draft must never appear")
      assert.ok(state.resumeHeight > 44, "Long question should wrap onto multiple lines instead of clipping")

      await checkLayout(page, `${width}px after`, true)
      await assertNoLeaks(page, [OWNER_MULTI_Q, OWNER_OLDER_Q, MEMBER_A_ICHOR_Q], `${width}px storage/url`)
      if (dir) await page.screenshot(`${dir}/${width}-after.png`)

      // One request lists every unfinished plan, including an interrupted turn and an older question in the same project.
      const count = () => page.eval<number>("window.__resumeProbe.requests.length")
      assert.equal(await count(), 1)
      assert.equal(await page.eval("window.__resumeProbe.requests[0].include"), "unfinished")
      await tap(page, "[data-plan-index]", "Your plans (4)")
      await wait(page, 'document.querySelectorAll("[data-plan-entry]").length === 4')
      const entries = await page.eval<{ id: string; text: string }[]>(`[...document.querySelectorAll("[data-plan-entry]")]
        .map(el => ({ id: el.dataset.planEntry, text: el.innerText }))`)
      assert.deepEqual(entries.map(e => e.id), [ownerMultiDraft.id, ownerReview.id, ownerRetry.id, ownerOlder.id])
      assert.match(entries[0]!.text, /Waiting for you.*Ichor, TerraScale.*ago/)
      assert.match(entries[1]!.text, /Ready to review.*Atlas/)
      assert.match(entries[2]!.text, /Retry.*Atlas/)
      assert.match(entries[3]!.text, /Older local plan/)
      await checkLayout(page, `${width}px plan list`, true)
      assert.equal(await count(), 1, "Opening the disclosure must use the existing private result")
      await assertNoLeaks(page, ["Older local plan", "Atlas review plan", ownerRetry.turns[0]!.text], "private plan titles")
      if (dir) await page.screenshot(`${dir}/${width}-index.png`)
      for (const [d, snippet] of [[ownerReview, "Tidy atlas docs"], [ownerRetry, "Try again"], [ownerOlder, OWNER_OLDER_Q]] as const) {
        const before = await count()
        await tap(page, `[data-plan-entry="${d.id}"]`)
        await wait(page, `document.querySelector(".brainstorm")?.innerText.includes(${JSON.stringify(snippet)})`)
        if (dir && d === ownerReview) {
          await wait(page, '!document.querySelector(".gk-sheet-backdrop")?.getAnimations().some(a => a.playState === "running")')
          await page.screenshot(`${dir}/${width}-review.png`)
        }
        await tap(page, ".gk-sheet-close")
        await wait(page, `document.activeElement?.dataset.planEntry === "${d.id}"`)
        assert.equal(await count(), before + 1, "Exactly one refresh on editor close")
      }
      await tap(page, "[data-plan-index]")
      await wait(page, '!document.querySelector("[data-plan-entry]")')
      if (width === 1440) {
        // A harmless project update must not cause a new query. Returning to a tab must.
        const before = await count()
        app.ts.seed("project", { ...atlasProject, name: "East Atlas" })
        await wait(page, 'document.querySelector("[data-god=atlas]")?.textContent.includes("East Atlas")')
        app.ts.seed("project", atlasProject)
        await wait(page, '!document.querySelector("[data-god=atlas]")?.textContent.includes("East Atlas")')
        await Bun.sleep(150)
        assert.equal(await count(), before)
        await page.eval('window.__resumeProbe.failNext = true; document.dispatchEvent(new Event("visibilitychange"))')
        await wait(page, 'document.body.innerText.includes("Couldn’t load your plans.")')
        assert.equal(await count(), before + 1)
        assert(!await page.eval('document.body.innerText.includes("Internal provider error")'))
        await tap(page, ".wd-sec-head button", "Retry")
        await wait(page, '!!document.querySelector("[data-plan-index]")')
        assert.equal(await count(), before + 2)
        // Simulate closing while the turn is running. The next real read sees the interruption.
        await page.eval(`window.__resumeProbe.thinking = "${ownerRetry.id}"; document.dispatchEvent(new Event("visibilitychange"))`)
        await wait(page, '!!document.querySelector("[data-plan-index]")')
        await tap(page, "[data-plan-index]")
        const status = `document.querySelector('[data-plan-entry="${ownerRetry.id}"] .wd-plan-detail')?.textContent`
        await wait(page, `${status}?.includes("Thinking")`)
        await wait(page, `${status}?.includes("Retry")`)
        assert.equal(await count(), before + 4)
        await tap(page, "[data-plan-index]")
        console.log("Thinking → Retry without navigation or resubmission")
      }
      console.log(`${width}px · one private query, four ordered plans, review/retry/older draft reopened, one refresh and focus restored per close.`)

      // 2. Search must not match private resume snippets
      await page.eval(`(() => {
        const input = document.querySelector(".wd-search-input")
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set
        setter.call(input, "superlongunbrokenidentifierwithoutanyspaces")
        input.dispatchEvent(new Event("input", { bubbles: true }))
      })()`)
      await wait(page, 'document.body.innerText.includes("No matching Gods.")')
      await tap(page, ".wd-empty-search button", "Show all")
      await wait(page, '!!document.querySelector(".wd-god-row[data-god=ichor]")')

      // 3. Arrow key navigation stays on God rows, Tab reaches sibling shortcut, Enter opens lazy planner
      await page.eval('document.querySelector(".wd-god-row[data-god=ichor]").focus()')
      await page.key("ArrowDown", { code: "ArrowDown", keyCode: 40 })
      const afterArrow = await page.eval<string>('document.activeElement?.getAttribute("data-god") || ""')
      assert.ok(afterArrow && afterArrow !== "ichor", "ArrowDown must move focus to next God row")
      await page.key("ArrowUp", { code: "ArrowUp", keyCode: 38 })
      assert.equal(await page.eval<string>('document.activeElement?.getAttribute("data-god") || ""'), "ichor")

      await page.key("Tab", { code: "Tab", keyCode: 9 })
      assert.equal(await page.eval<string>('document.activeElement?.getAttribute("data-plan-resume") || ""'), "ichor")
      await page.key("Enter", { code: "Enter", keyCode: 13 })
      await wait(page, '!!document.querySelector(".brainstorm") && document.querySelector(".brainstorm").innerText.includes("Should the shared reconnect token")')
      if (dir) {
        await wait(page, '!document.querySelector(".gk-sheet-backdrop")?.getAnimations().some(a => a.playState === "running")')
        await page.screenshot(`${dir}/${width}-after-open.png`)
      }

      // Close returns focus safely
      await tap(page, ".gk-sheet-close")
      await wait(page, '!document.querySelector(".brainstorm")')
      await wait(page, 'document.activeElement?.getAttribute("data-plan-resume") === "ichor" || document.activeElement?.getAttribute("data-god") === "ichor"')

      // 4. Ordinary God row navigation stays unchanged
      await tap(page, ".wd-god-row[data-god=atlas]")
      await wait(page, 'location.pathname === "/atlas/chat" && !!document.querySelector(".gchat .write textarea")')
      await page.eval("history.back()")
      await wait(page, '!!document.querySelector("[data-plan-resume=ichor]")')

      if (width === 1440) {
        // 5. Preserve owner unsent input across same-profile account switch without clearing storage
        await tap(page, "[data-plan-resume=ichor]")
        await wait(page, '!!document.querySelector(".brainstorm textarea")')
        await page.eval(`(() => {
          const el = document.querySelector(".brainstorm textarea")
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set
          setter.call(el, "Owner unsent private draft note")
          el.dispatchEvent(new Event("input", { bubbles: true }))
        })()`)
        await wait(page, 'document.querySelector(".brainstorm textarea")?.value === "Owner unsent private draft note"')

        // Switch to Member A while the planner sheet is OPEN (no storage clearing!)
        const hellosBeforeSwitch = await page.eval<number>("window.__resumeProbe.hellos")
        await page.setCookie({ name: "ichor", value: "member-a-sess", url: app.url })
        await page.eval("window.__resumeProbe.closeActive()")
        await wait(page, `window.__resumeProbe.hellos > ${hellosBeforeSwitch}`)
        await wait(page, '!document.querySelector(".brainstorm")')
        await wait(page, '!!document.querySelector("[data-plan-resume=ichor]") && document.querySelector("[data-plan-resume=ichor]").getAttribute("data-plan-draft") === ' + JSON.stringify(memberAIchorDraft.id))
        const memberAText = await page.eval<string>("document.body.innerText")
        assert.ok(memberAText.includes(MEMBER_A_ICHOR_Q), "Member A should see their own ichor question")
        assert.ok(memberAText.includes(MEMBER_A_TERRA_Q), "Member A should see their own terra question")
        assert.ok(!memberAText.includes(OWNER_MULTI_Q), "Owner question must disappear after account switch")
        assert.ok(!memberAText.includes(MEMBER_A_MULTI_Q), "Non-owner must never see multi-project plan")
        await tap(page, "[data-plan-index]", "Your plans (2)")
        await wait(page, 'document.querySelectorAll("[data-plan-entry]").length === 2')
        assert(!await page.eval('document.body.innerText.includes("Atlas review plan")'))

        // Verify Member A's planner textarea does NOT inherit Owner's unsent text
        await tap(page, "[data-plan-resume=ichor]")
        await wait(page, '!!document.querySelector(".brainstorm textarea")')
        assert.equal(await page.eval<string>('document.querySelector(".brainstorm textarea").value'), "")
        await tap(page, ".gk-sheet-close")
        await wait(page, '!document.querySelector(".brainstorm")')

        // 6. Revoke Member A's membership in ichor live -> shortcut and row vanish while terra stays
        app.ts.seed("project", { ...ichorProject, members: [] })
        await wait(page, '!document.querySelector(".wd-god-row[data-god=ichor]") && !document.querySelector("[data-plan-resume=ichor]")')
        await wait(page, `document.querySelector("[data-plan-resume=terra]")?.textContent.includes(${JSON.stringify(MEMBER_A_TERRA_Q)})`)
        await wait(page, 'document.querySelector("[data-plan-index]")?.textContent.includes("Your plans (1)")')
        assert(!await page.eval('document.body.innerText.includes("Member A ichor plan")'))

        // 7. Disconnect hides cached results immediately; reconnect refreshes
        await page.setOffline(true)
        await page.eval("window.__resumeProbe.closeActive()")
        await wait(page, '!document.querySelector("[data-plan-resume=terra]")')
        const hellosOffline = await page.eval<number>("window.__resumeProbe.hellos")
        await page.setOffline(false)
        await wait(page, `window.__resumeProbe.hellos > ${hellosOffline}`)
        await wait(page, '!!document.querySelector("[data-plan-resume=terra]")')

        // 8. Pending response from previous account is discarded when switching to Member B
        await tap(page, ".wd-god-row[data-god=terra]")
        await wait(page, 'location.pathname === "/terrascale/chat" && !!document.querySelector(".gchat .write textarea")')
        await page.eval("window.__resumeProbe.holdNext = true")
        const reqsBeforeHold = await page.eval<number>("window.__resumeProbe.requests.length")
        await page.eval("history.back()")
        await wait(page, `window.__resumeProbe.requests.length > ${reqsBeforeHold} && window.__resumeProbe.held.length === 1`)

        const responsesBeforeB = await page.eval<number>("window.__resumeProbe.responses.length")
        const hellosBeforeB = await page.eval<number>("window.__resumeProbe.hellos")
        await page.setCookie({ name: "ichor", value: "member-b-sess", url: app.url })
        await page.eval("window.__resumeProbe.closeActive()")
        await wait(page, `window.__resumeProbe.hellos > ${hellosBeforeB} && window.__resumeProbe.account === "${memberB.id}"`)
        await wait(page, `window.__resumeProbe.responses.length > ${responsesBeforeB} && !!document.querySelector(".wd-god-row[data-god=terra]")`)
        assert.ok(await page.eval<boolean>('!document.querySelector("[data-plan-resume=terra]")'), "Member B has no plan")
        assert.equal(await page.eval<number>("window.__resumeProbe.releaseHeld()"), 1)
        await Bun.sleep(150)
        assert.ok(!(await page.eval<string>("document.body.innerText")).includes(MEMBER_A_TERRA_Q), "Late response from previous account must be discarded")
        assert(!await page.eval('!!document.querySelector("[data-plan-index]")'), "A late response must not revive a private plan list")

        // 9. Switch back to Owner -> owner draft and unsent input are restored
        app.ts.seed("project", ichorProject)
        const hellosBeforeOwnerBack = await page.eval<number>("window.__resumeProbe.hellos")
        await page.setCookie({ name: "ichor", value: "owner-sess", url: app.url })
        await page.eval("window.__resumeProbe.closeActive()")
        await wait(page, `window.__resumeProbe.hellos > ${hellosBeforeOwnerBack}`)
        await wait(page, '!!document.querySelector("[data-plan-resume=ichor]") && document.querySelector("[data-plan-resume=ichor]").getAttribute("data-plan-draft") === ' + JSON.stringify(ownerMultiDraft.id))
        await tap(page, "[data-plan-resume=ichor]")
        await wait(page, 'document.querySelector(".brainstorm textarea")?.value === "Owner unsent private draft note"')
        await assertNoLeaks(page, [OWNER_MULTI_Q, MEMBER_A_ICHOR_Q, MEMBER_A_TERRA_Q], "after switch back")
      }

      console.log(`${width}px · resume shortcut, wrapping, keyboard, touch, isolation and recovery passed.`)
    } finally {
      await page.close()
    }
  }
} finally {
  await browser.close()
  await app.close()
}
