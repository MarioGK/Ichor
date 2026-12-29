/** A private brainstorm survives Back, reload, reconnect, another account and revoked membership. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage } from "../page.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.argv.includes("--require-browser")) throw Error("Plan link proof needs Chrome.")
  console.log("Plan link browser checks skipped because Chrome is unavailable.")
  process.exit(0)
}
const shots = process.env.ICHOR_PLAN_LINK_SHOTS
if (shots) mkdirSync(shots, { recursive: true })
const owner = { id: "owner", role: "owner", email: "owner@example.com", name: "Owner", at: 1 }
const reader = { id: "reader", role: "guest", email: "reader@example.com", name: "Reader", at: 2 }
const library = { ...project, id: "library", name: "Library", members: [reader.id] }
const music = { ...project, id: "music", name: "Music", members: [reader.id] }
const title = "Bring readers back to the last chapter"
const ask: PlanReply = { phase: "ideas", text: "Remember the last chapter on each device.", question: "Which books should we sync?" }
const updated = Date.now()
const draft = (key: string, text: string, by: string, reply?: PlanReply) => ({
  id: key.repeat(24), by, ownerContext: by === owner.id, projects: [library.id], updated: updated + Number(key),
  version: 2, turns: [{ text, reply }],
} satisfies PlanDraft & { ownerContext: boolean })
const latest = draft("3", title, owner.id, ask)
const earlier = draft("2", "Organize " + "bookshelves".repeat(12), owner.id)
const personal = draft("1", "My reading list", reader.id, { ...ask, question: "Which shelf should I use?" })
const users = [owner, reader]
const app = await startIchor({
  docs: [
    { kind: "quest", doc: { id: "q-books", project: library.id, n: 17, title: "Keep bookmarks", goal: "Share progress", state: "delivered", round: 1, at: updated - 2, ended: updated - 1 } },
    { kind: "message", doc: { id: "m-books", project: library.id, from: "you", by: owner.id, text: "Keep my place.", note: "done", became: { kind: "quest", quest: "q-books" }, at: updated - 3 } },
    ...users.map(doc => ({ kind: "user", doc })),
    ...[library, music].map(doc => ({ kind: "project", doc })),
    ...[personal, earlier, latest].map(v => ({ kind: "private_kv", doc: { id: "planning__k_" + v.id, ns: "planning", k: v.id, v } })),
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

const probe = `(() => {
  // A parent fading in also fades the dialog and lets chat text show
  // through. Observe insertion so a finished animation cannot hide the bug.
  window.planFrames = []
  new MutationObserver(() => {
    const sheet = document.querySelector(".brainstorm")?.closest(".gk-sheet")
    if (!sheet || window.planSheet === sheet) return
    window.planSheet = sheet
    const sample = () => {
      if (!sheet.isConnected) return
      let opacity = 1
      for (let e = sheet; e; e = e.parentElement) opacity *= Number(getComputedStyle(e).opacity)
      window.planFrames.push(opacity)
    }
    sample()
    requestAnimationFrame(sample)
  }).observe(document, { childList: true, subtree: true })
  window.requests = []
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function(data) {
    if (typeof data === "string" && data.startsWith("{")) {
      const req = JSON.parse(data)
      if (req.order === "brainstorm") { window.requests.push(req); window.planSocket = this }
    }
    return send.call(this, data)
  }
})()`
const field = 'document.querySelector(".brainstorm textarea")'
const body = 'document.querySelector(".brainstorm")?.innerText'
const chat = 'document.querySelector(".gchat .write textarea")'
const menu = '[data-plan-shortcuts=menu]'
const row = '[data-plan-shortcuts=chat]'
const link = "/library/chat?plan=" + latest.id
const query = JSON.stringify("?plan=" + latest.id)
const unsent = "My private reply"
try {
  for (const width of [360, 390, 1440]) {
    const page = await browser.newPage({ width, height: width === 360 ? 740 : 844, mobile: width < 760, isolated: true })
    const shot = async (name: string) => {
      await wait(page, `document.fonts.status === "loaded" && !document.getAnimations().some(a =>
        a.id.startsWith("ichor-view-") || (a.playState === "running" && a.effect?.getTiming().iterations !== Infinity &&
          a.effect?.target?.closest(".gk-sheet-backdrop")))`)
      if (shots) await page.screenshot(`${shots}/${width}-${name}.png`)
      if (width === 1440 && name === "menu") {
        assert(await page.eval(`!!document.querySelector('main [data-plan-resume=library][data-plan-draft="${latest.id}"]')?.getClientRects().length`),
          "The desktop directory must show the same draft as the rail")
      }
      const issues = await page.eval<string[]>(`(() => {
        const list = []
        if (document.documentElement.scrollWidth > innerWidth + 1) list.push("document overflow")
        for (const el of document.querySelectorAll(".plan-shortcuts, .plan-list, :is(.plan-shortcuts,.plan-list,.gk-sheet) button, .fresh-head-btn")) {
          const r = el.getBoundingClientRect()
          if (!r.width) continue
          if (r.x < -1 || r.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1) list.push(el.className + " overflow")
          if (el.matches("button") && (r.height < 44 || r.width < 44)) list.push(el.className + " target")
        }
        return list
      })()`)
      assert.deepEqual(issues, [], name + " " + width + "px " + issues.join(", "))
    }
    try {
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: probe })
      await page.setCookie({ name: "ichor", value: owner.id, url: app.url })
      await page.goto(app.url + "/menu")
      await wait(page, 'document.querySelector(".mn-row[data-god=library]")?.clientWidth')
      await wait(page, `!!${find(menu + " [data-plan-continue]", title)}`)
      // The rail mounts first. Check the shared read only once the lazy directory has mounted too.
      if (width === 1440) await wait(page, `!!${find("main [data-plan-resume=library]")}`)
      await shot("menu")
      assert(await page.eval(`!!${find(menu + " [data-plan-continue]", title)}`), "The Gods menu lost my unfinished brainstorm")
      assert.equal(await page.eval('window.requests.filter(r => r.action === "resume").length'), 1, "The menu and directory share one read")
      await tap(page, menu + " [data-plan-continue]")
      await wait(page, `location.search === ${query} && ${body}?.includes(${JSON.stringify(ask.question)})`)
      assert(await page.eval(`window.requests.some(r => r.action === "get" && r.id === "${latest.id}" && r.project === "library")`))
      const opacity = await page.eval<number[]>("window.planFrames")
      assert.ok(opacity.length && opacity.every(n => n === 1), `${width}px Plan opened over visible chat text: ${opacity.join(", ")}`)
      await tap(page, ".brainstorm textarea")
      assert(await page.eval(`(() => {
        const draft = document.activeElement
        const chat = ${chat}
        chat?.focus({ preventScroll: true })
        return !!chat?.closest("[inert]") && draft === ${field} && draft === document.activeElement
      })()`), "Chat must not take focus from the open Plan")
      await page.type(unsent)
      const restored = `${field}?.value === "${unsent}"`
      await wait(page, restored)
      await page.reload()
      await wait(page, restored)
      await shot("restored")
      await page.eval("history.back()")
      await wait(page, 'location.pathname === "/menu" && !document.querySelector(".brainstorm")')
      await page.eval("history.forward()")
      await wait(page, restored)
      await tap(page, ".brainstorm button", "Save for later")
      await wait(page, `!location.search && !${field} && !!${find(row + " [data-plan-continue]", title)}`)
      await shot("chat")
      const links = await page.eval<number>(`(() => {
        const targets = [...document.querySelectorAll('[data-msg="m-books"] a.gchat-sign')]
        return targets.filter(e => {
          const r = e.getBoundingClientRect()
          return r.width >= 44 && r.height >= 44 && !e.closest("[inert]")
        }).length
      })()`)
      assert.equal(links, 2, "The quest and status links must each be at least 44px after Plan closes")
      await tap(page, ".gchat .write textarea")
      await page.type("Ordinary wish")
      await tap(page, row + " [data-plan-new]")
      await wait(page, `${field}?.value === "Ordinary wish"`)
      await tap(page, ".brainstorm textarea")
      await page.eval(`${field}.setSelectionRange(100, 100)`)
      await page.type(" edited")
      await tap(page, ".gk-sheet-close")
      await wait(page, `!${field} && ${chat}?.value === "Ordinary wish"`)
      await tap(page, row + " [data-plan-more]")
      await wait(page, 'document.querySelectorAll(".plan-list [data-plan-continue]").length === 2')
      await shot("older")
      await tap(page, ".plan-list [data-plan-continue]", "Organize")
      await wait(page, `location.search === "?plan=${earlier.id}" && ${field}?.value === "" && ${body}?.includes("Organize")`)
      await page.eval("history.back()")
      await wait(page, `!location.search && !${field} && ${chat}?.value === "Ordinary wish"`)
      await tap(page, row + " [data-plan-continue]")
      await wait(page, restored)
      await page.setOffline(true)
      await page.eval("window.planSocket.close()")
      await wait(page, `!${field} && !document.querySelector("[data-plan-continue]")`)
      await page.setOffline(false)
      await wait(page, restored)
      await tap(page, ".gk-sheet-close")
      await tap(page, row + " [data-plan-new]")
      await wait(page, `${field}?.value === "Ordinary wish edited"`)
      await tap(page, ".gk-sheet-close")
      assert.equal(await page.eval(`${chat}?.value`), "Ordinary wish")
      console.log(`${width}px · menu, chat, one shared list read, older plan, Back, Forward, reload and reconnect. Three independent drafts restored.`)
      if (width === 1440) {
        await page.goto(app.url + "/music/chat?plan=" + latest.id)
        await wait(page, 'document.querySelector(".gk-sheet [role=alert]")?.innerText.includes("Saved plans")')
        assert(!await page.eval(`!!${field}`))
        await page.goto(app.url + link + "&plan=" + latest.id)
        await wait(page, `!!${chat} && !location.search`)
        assert(!await page.eval('window.requests.some(r => r.action === "get")'))
        await page.goto(app.url + link)
        await wait(page, restored)
        const changed = { ...latest, version: 3, turns: [{ text: title, reply: { ...ask, question: "How should offline reading work?" } }] }
        app.ts.seedPrivate("planning", latest.id, changed)
        await Bun.sleep(350)
        await tap(page, ".brain-send")
        await wait(page, '!!document.querySelector("[data-plan-refresh=stale]") && document.querySelector(".brain-send").disabled')
        await tap(page, "[data-plan-refresh=stale]")
        await wait(page, `${restored} && ${body}?.includes("How should offline reading work?")`)
        // Moving a draft deliberately must leave a reloadable link in the selected workspace.
        await page.goto(app.url + "/library/chat?plan=" + earlier.id)
        await tap(page, ".brain-tools button", "Add projects")
        await tap(page, "[data-plan-project=music]")
        await tap(page, "[data-plan-project=library]")
        await tap(page, ".brainstorm button", "Use selection")
        await tap(page, ".brain-send", "Update plan")
        await wait(page, `location.pathname === "/music/chat" && location.search === "?plan=${earlier.id}" && !!${field}`)
        await page.reload()
        await wait(page, `${body}?.includes("Organize")`)
        console.log("Moving the owner’s plan reopened the same conversation in the selected workspace after reload.")
        await page.goto(app.url + link)
        await wait(page, restored)
        await page.setCookie({ name: "ichor", value: reader.id, url: app.url })
        await page.eval("window.planSocket.close()")
        await wait(page, `!${field} && !!${find(row + " [data-plan-continue]", "My reading list")}`)
        assert(!await page.eval(`document.body.textContent.includes(${JSON.stringify(title)})`))
        await page.goto(app.url + "/library/chat?plan=" + personal.id)
        await wait(page, `${field}?.value === "" && ${body}?.includes("Which shelf should I use?")`)
        app.ts.seed("project", { ...library, members: [] })
        await wait(page, `!${field} && !document.body.textContent.includes("My reading list")`)
        console.log("Wrong workspace, duplicate query, stale reply, account change and live revocation refused without leaking a conversation.")
      }
      assert.deepEqual(app.ts.docs("quest").map(q => q.id), ["q-books"])
      assert.deepEqual(app.ts.docs("message").map(m => m.id), ["m-books"])
    } catch (error) {
      if (shots) await page.screenshot(`${shots}/${width}-failure.png`).catch(() => {})
      throw error
    } finally { await page.close() }
  }
} finally {
  await browser.close()
  await app.close()
}
