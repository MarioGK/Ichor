/** ICHOR_TEMPLATE_SHOTS=dir bun deploy/tests/quest-template-page.ts [--baseline]
 * Keep the fixture here so the single-file before check runs against the old app. */
import assert from "node:assert/strict"
import { join } from "node:path"
import type { PlanDraft } from "../../src/plan-draft.ts"
import type { Quest, Question } from "../../src/types.ts"
import { NOW, project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage } from "../page.ts"

const brief = "Release SDK 2.3 for TypeScript. Keep existing imports working."
const checks = ["Install 2.3 in a clean project.", "Run the quickstart."]
const original = brief + "\n\nProof required\n- " + checks.join("\n- ")
const copy = brief + "\n\nProof required\n1. " + checks[0] + "\n2. " + checks[1]
const edited = copy.replaceAll("2.3", "2.4").replace("Run the quickstart.", "Run the migration example.\n3. Verify offline retries.")
const excluded = {
  privateReply: "PRIVATE-REPLY-817", answer: "EARLIER-ANSWER-239", execution: "BUILD-OUTPUT-524",
  evidence: "EVIDENCE-PASSED-193", approval: "APPROVED-PUSH-647",
}
const chat = "Keep my unrelated chat draft", planning = "Keep my unrelated plan input"
const owner = { id: "owner", role: "owner", email: "owner@example.com", name: "Owner", at: NOW }
const outsider = { id: "visitor", role: "guest", email: "visitor@example.invalid", name: "Visitor", at: NOW }

export function sdkFixture() {
  const reply = { id: "private-note", project: project.id, from: "you", by: owner.id, ownerOnly: true,
    text: excluded.privateReply, at: NOW + 1000, note: "done" }
  const quest: Quest = {
    id: "release-sdk", n: 23, project: project.id, by: owner.id, title: "TypeScript SDK 2.3",
    wish: original, goal: "Amended after " + excluded.answer, words: [original, reply.text], notes: [reply.id],
    better: [{ at: reply.at, text: "Amended release scope", words: reply.text, notes: [reply.id] }],
    state: "delivered", round: 1, at: NOW, ended: NOW + 5000,
    events: [{ what: "posted", at: NOW }, { what: "go", at: NOW + 1000 }, { what: "delivered", at: NOW + 5000 }],
    built: excluded.execution, evidence: [excluded.evidence],
    proofs: [{ id: "install", state: "ok", what: { run: "bun install", why: "Check install" },
      now: { key: "install", commit: "a".repeat(40), tree: "fixture", code: 0, ms: 10, at: NOW + 3000, server: "fixture", last: excluded.evidence } }],
    questions: [excluded.answer, excluded.approval].map((answer, i): Question => ({
      id: "decision-" + i, n: i + 1, who: "leader", thread: "fixture", server: "fixture", at: NOW + 1000,
      parts: [{ text: i ? "Release this version?" : "Which package?", choices: [] }],
      about: i ? "live" : "other", kind: i ? "approval" : "asked", state: "answered", answer, by: "owner", sent: true,
    })),
  }
  const saved: PlanDraft = {
    id: "a".repeat(24), by: owner.id, version: 2, updated: NOW, projects: [project.id],
    turns: [{ text: "Another saved wish", reply: { phase: "ideas", text: "Keep this conversation." } }],
  }
  return {
    quest, saved,
    docs: [{ kind: "project", doc: { ...project } }, { kind: "quest", doc: quest }, { kind: "message", doc: reply },
      { kind: "project", doc: { ...project, id: "elsewhere", name: "Elsewhere", members: [outsider.id] } },
      ...[owner, outsider].map(doc => ({ kind: "user", doc }))],
    sessions: [owner, outsider].map(u => ({ token: u.id, user: u.id, email: u.email })),
  }
}

const area = ".brainstorm textarea", chatArea = ".gchat .write textarea"
const action = "Use as template"
const quote = JSON.stringify
const el = (selector: string) => `document.querySelector(${quote(selector)})`
const wait = (p: BrowserPage, expr: string) => p.waitFor(expr, expr, 12_000)
async function tap(p: BrowserPage, selector: string, label = "") {
  const find = `[...document.querySelectorAll(${quote(selector)})].find(e =>
    !e.disabled && e.getClientRects().length && e.textContent.includes(${quote(label)}))`
  await wait(p, "!!" + find)
  const { x, y } = await p.eval<{x:number;y:number}>(`(async () => {
    const e = ${find}
    e.scrollIntoView({block:"center", behavior:"instant"})
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
    const r = e.getBoundingClientRect(), x = r.left+r.width/2, y = r.top+r.height/2
    if (!e.contains(document.elementFromPoint(x,y))) throw Error("Covered: " + e.textContent)
    return {x,y}
  })()`)
  await p.touchTap(x, y)
}
async function write(p: BrowserPage, selector: string, value: string) {
  await tap(p, selector)
  await p.eval(`${el(selector)}.select()`)
  await p.type(value)
  await wait(p, `${el(selector)}?.value === ${quote(value)}`)
}
async function closePlan(p: BrowserPage) {
  await tap(p, ".gk-sheet-close")
  await wait(p, `!${el(".brainstorm")}`)
}

// Observe every real order, including refused attempts and requests before reload.
const observe = `(() => {
  const send = WebSocket.prototype.send
  const observed = new WeakSet()
  function receive(event) {
    if (typeof event.data !== "string" || !event.data.startsWith("{")) return
    const { brainstorm } = JSON.parse(event.data)
    if (brainstorm && sessionStorage.templateTicket === brainstorm.ticket) {
      sessionStorage.templates = JSON.stringify([...JSON.parse(sessionStorage.templates || "[]"), JSON.parse(brainstorm.output)])
      delete sessionStorage.templateTicket
    }
  }
  WebSocket.prototype.send = function(data) {
    if (typeof data === "string" && data.startsWith("{")) {
      const frame = JSON.parse(data)
      if (frame.order === "brainstorm" && frame.action === "template") {
        if (!observed.has(this)) { this.addEventListener("message", receive); observed.add(this) }
        sessionStorage.templateTicket = frame.ticket
      }
      if (frame.order) sessionStorage.orders = JSON.stringify([...JSON.parse(sessionStorage.orders || "[]"), frame])
    }
    return send.call(this, data)
  }
})()`
type Order = { order: string; action?: string; quest?: string; project?: string }
async function denied(url: string, request: Order) {
  const ws = new WebSocket(url.replace("http:", "ws:") + "/live?since=",
    { headers: { origin: url, cookie: "ichor=" + outsider.id } } as never)
  try {
    const result = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Missing denial")), 8000)
      ws.onmessage = event => {
        const frame = JSON.parse(String(event.data))
        if (frame.docs) ws.send(quote({ ...request, ack: "denied", ticket: "denied" }))
        if (frame.brainstorm) reject(Error("Private copy returned to another workspace"))
        if (frame.ack === "denied") { clearTimeout(timer); resolve(frame.wrong) }
      }
    })
    assert.equal(result, "This quest is unavailable as a template.")
    console.log("Other workspace refused:", result)
  } finally { ws.close() }
}

async function run() {
  const baseline = process.argv.includes("--baseline"), dir = process.env.ICHOR_TEMPLATE_SHOTS
  const chromeBin = findChromium()
  if (!chromeBin) throw Error("Quest template proof needs Chrome.")
  const fixture = sdkFixture()
  const app = await startIchor(fixture)
  try {
    app.ts.seedPrivate("planning", fixture.saved.id, { ...fixture.saved, ownerContext: true })
    await app.restart()
    const history = () => ({
      quests: app.ts.docs("quest"), messages: app.ts.docs("message"), tasks: app.ts.docs("task"),
      launch: app.ts.privateRows("plan_launch"), plans: app.ts.privateRows("planning"),
    })
    const before = structuredClone(history())
    assert.equal(before.quests.length, 1)
    assert.equal(before.plans.length, 1)
    const browser = await startBrowser({ chromeBin })
    try {
      for (const width of [360, 390, 1440]) {
        const p = await browser.newPage({ width, height: width === 360 ? 740 : 844, mobile: true, isolated: true })
        const shot = async (step: string) => {
          await Bun.sleep(250)
          const bad = await p.eval(`[document.documentElement,...document.querySelectorAll(
            ".gq-scroll,.gq-shell,.brainstorm,.brainstorm textarea,.brainstorm button,.brainstorm summary,.gq-page button"
          )].filter(e => {
            const r=e.getBoundingClientRect()
            if (!r.height || e.matches(".gq-page button") && !e.textContent.includes("Use as template")) return false
            return r.left < -1 || r.right > ${width}+1 || e.scrollWidth > e.clientWidth+1 ||
              (e.matches("button,textarea,summary") && r.height < 43.9) ||
              (e.matches("textarea") && parseFloat(getComputedStyle(e).fontSize)<16)
          }).map(e=>[e.tagName,e.className,e.clientWidth,e.scrollWidth,e.getBoundingClientRect().height])`)
          if (dir) await p.screenshot(join(dir, width + "-" + step + ".png"))
          assert.deepEqual(bad, [], width + "px " + step + " overflow or touch size: " + quote(bad))
        }
        const openQuest = async () => {
          await p.eval(`location.hash="#w/lantern/quest/release-sdk"`)
          await wait(p, '!!document.querySelector(".gq-page-live[data-quest=release-sdk]")')
        }
        const check = async (expected: string) => {
          await wait(p, `${el(area)}?.value.length > 0`)
          const value = await p.eval<string>(`${el(area)}.value`)
          assert.equal(value, expected)
          for (const marker of Object.values(excluded)) assert.ok(!value.includes(marker), marker)
          console.log(width + "px exact editable text:", quote(value))
        }
        try {
          await p.cdp("Page.addScriptToEvaluateOnNewDocument", { source: observe })
          await p.setCookie({ name: "ichor", value: owner.id, url: app.url })
          await p.goto(app.url + "/#w/lantern/chat")
          await write(p, chatArea, chat)
          await tap(p, ".gchat [data-plan-open=lantern]")
          await write(p, area, planning)
          await closePlan(p)
          await openQuest()
          await shot(baseline ? "before" : "delivered")
          if (baseline) {
            assert.ok(!(await p.eval<string>("document.body.innerText")).includes(action))
            console.log(width + "px delivered SDK fixture lacks " + action)
            continue
          }
          const buttons = await p.eval<string[]>('[...document.querySelectorAll(".gq-page-live button")].map(b => b.textContent.trim())')
          assert.ok(buttons.some(label => label.includes(action)), width + "px delivered SDK quest is missing " + action)
          await tap(p, ".gq-page button", action)
          await check(copy)
          await shot("copy")
          await write(p, area, edited)
          await closePlan(p)
          await p.eval("window.beforeReload = true")
          await p.reload()
          await wait(p, "!window.beforeReload")
          await wait(p, '!!document.querySelector(".gq-page-live")')
          await tap(p, ".gq-page button", action)
          await check(edited)
          await shot("recovered")
          const recoveryKey = quote(["plan", owner.id, "template", project.id, fixture.quest.id])
          const draftId = () => p.eval<string>(`JSON.parse(localStorage.getItem(${quote(recoveryKey)})).id`)
          const first = await draftId()
          await tap(p, ".brain-template-fresh button", "Use fresh copy")
          await wait(p, `${el(area)}?.value === ${quote(copy)}`)
          await check(copy)
          assert.notEqual(await draftId(), first)
          const firstKey = "ichor.reply:" + quote([owner.id, "plan " + first])
          assert.equal(await p.eval(`JSON.parse(localStorage.getItem(${quote(firstKey)})).text`), edited)
          await closePlan(p)
          await p.eval('location.hash="#w/lantern/chat"')
          await wait(p, `${el(chatArea)}?.value === ${quote(chat)}`)
          await tap(p, ".gchat [data-plan-open=lantern]")
          await check(planning)
          const orders = await p.eval<Order[]>('JSON.parse(sessionStorage.orders || "[]")')
          const forbidden = orders.filter(o => ["say","quest","answer","agent.say"].includes(o.order) ||
            o.order === "brainstorm" && ["send","retry","start"].includes(o.action ?? ""))
          assert.deepEqual(forbidden, [])
          const copies = orders.filter(o => o.order === "brainstorm" && o.action === "template" &&
            o.quest === fixture.quest.id && o.project === project.id)
          assert.equal(copies.length, 2, "Expected one private request per copy")
          const replies = await p.eval('JSON.parse(sessionStorage.templates || "[]")')
          assert.deepEqual(replies, [{ brief, checks }, { brief, checks }])
          console.log("Private socket returned only", quote(replies[0]))
          await denied(app.url, copies[0]!)
          const visitor = await browser.newPage({ width, height: 844, mobile: true, isolated: true })
          try {
            await visitor.setCookie({ name: "ichor", value: outsider.id, url: app.url })
            await visitor.goto(app.url + "/#w/lantern/quest/release-sdk")
            await wait(visitor, 'document.querySelector(".gt-subtitle")?.textContent === "That workspace is not here"')
            const visible = await visitor.eval<string>("document.body.innerText")
            for (const text of [action, brief, fixture.quest.title, ...Object.values(excluded)]) assert.ok(!visible.includes(text), text)
          } finally { await visitor.close() }
          assert.deepEqual(history(), before)
          console.log(width + "px · independent copies, preserved drafts and history, no Send, Start, provider turn, approval or shared work. Excluded:", quote(excluded))
        } catch (error) {
          console.error((await p.eval<string>("document.body.innerText")).slice(-1000))
          throw error
        } finally { await p.close() }
      }
    } finally { await browser.close() }
  } finally { await app.close() }
}
if (import.meta.main) await run()
