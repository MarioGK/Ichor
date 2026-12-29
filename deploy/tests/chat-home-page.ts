/** Run both --capture=before and --capture=after from the joined checkout.
 * Both use the same production bundle harness, data, framing and filenames. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { fakeLive, god, part, quest } from "../fake-live.ts"
import { ChromiumBrowser, findChromium, findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"

/** Shared by the browser run and its fast, browser-independent contract check. */
export const frames = [[360, 740], [390, 844], [1440, 900]] as const
export const scenes = ["entry", "directory", "navigation", "planning", "pending", "priorities", "release", "proof"] as const
export const bookmarks = [
  "/#w/harbor", "/harbor", "/#w/harbor/city/old", "/harbor/city/old",
  "/#w/harbor/citadel", "/harbor/citadel", "/#w/harbor/map", "/harbor/atlas",
  "/harbor/city/old/missing", "/#w/harbor/city/old/foreign",
]
export const retiredMarkup = [
  "atlas-world", "atlas-stage", "atlas-svg", "atlas-city", "atlas-journey",
  "atlas-citadel", "wd-map", "wd-citadels", "gchat-map",
].map(name => "." + name).join(",")
export const retiredCode = /atlas-(?:world|stage|svg|city-frame|journey|citadel|terrain)|wd-(?:citadels|map-ground)|(?:realm|weather|party|companions)-v\d+\.(?:png|webp)/
export function retiredResource(url: string) {
  const path = new URL(url, "http://localhost").pathname
  return /\/(?:party(?:-journey)?|companions|weather|realm)(?:-v\d+)?\.(?:png|webp)$|\/(?:atlas|map|city|citadel|terrain|journey|world-map|pixel-terrain|party-journey)(?:[-./][^/]*)?\.(?:js|css|png|webp|svg)$|\/atlas\//i.test(path)
}

const capture = process.argv.find(arg => arg.startsWith("--capture="))?.slice(10)
if (capture !== undefined) assert.ok(capture === "before" || capture === "after")
const before = capture === "before"
const out = join(process.env.ICHOR_CHAT_HOME_SHOTS || join(homedir(), "ichor/shots/chat-home"), capture || "check")

const chat = ".gchat .write textarea"
const release = ".gl-moves [data-main-button]:enabled"
const proof = ".qp-proof-overview"
const select = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`

// Ichor runs both commands on the joined commit. Serve the actual pre-retirement
// sources and their asset handler for the first half, with the same browser driver.
async function captureServer(dir: string): Promise<typeof fakeLive> {
  const root = join(import.meta.dir, "../..")
  if (!before || !existsSync(join(root, "src/web/workspace-view.ts"))) return fakeLive
  const revision = "8b781228f1a0e2ba66443fd74a1d05d5557da947607da20ddb4374cf3b37ce9a"
  const base = join(dir, "before")
  mkdirSync(base)
  await Bun.$`git archive ${revision} src deploy/fake-live.ts deploy/side.ts package.json tsconfig.json | tar -x -C ${base}`.cwd(root)
  symlinkSync(join(root, "node_modules"), join(base, "node_modules"), "dir")
  console.log("Before capture source", revision)
  return (await import(join(base, "deploy/fake-live.ts"))).fakeLive
}

async function exercise(page: PageHandle, width: number, height: number, serve: typeof fakeLive) {
  const tag = page.engine + "-" + width
  const requests = new Set<string>(), chunks = new Map<string, Promise<string>>()
  const now = Date.now(), project = "harbor"
  const live = await serve({
    project: [god(project, { name: "Harbor", live: "https://harbor.example.invalid" })],
    quest: [
      quest(1, project, "push?", { title: "Show accurate arrival times" }),
      quest(2, project, "working", { title: "Keep the last search" }),
    ],
    task: [part(2, 1, "done"), part(2, 2, "running")],
    todo: [{ id: "private", project, text: "Review the port schedule", by: "you", state: "open", order: 1, at: now, changed: now }],
    message: [{ id: "welcome", project, from: "god", text: "The arrival times are ready for review.", at: now - 1000 }],
  }, (path, asset) => {
    requests.add(path)
    if (asset && /\.(js|css)$/.test(path) && !chunks.has(path)) chunks.set(path, asset.text())
  })
  const wait = async (expr: string, label = expr) => {
    // A navigation can replace the execution context during the first DOM poll.
    // Only retry the observation, never the click or history operation.
    try { await page.waitFor(expr, tag + " " + label) }
    catch (error) {
      if (!(error instanceof Error) || !error.message.includes("Inspected target navigated or closed")) throw error
      await page.waitFor(expr, tag + " " + label)
    }
  }
  const ready = (selector: string) => wait(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(el => el.getClientRects().length)`, selector)
  const click = async (selector: string, text = "") => {
    const button = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(b => b.getClientRects().length && !b.disabled && b.textContent.includes(${JSON.stringify(text)}))`
    await wait(`!!${button}`, selector + " " + text)
    await page.eval(`${button}.scrollIntoView({block:"nearest",behavior:"instant"})`)
    await wait(`(() => { const b = ${button}, r = b.getBoundingClientRect()
      return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) })()`, selector + " reachable")
    await page.eval(`${button}.click()`)
  }
  const inspect = async () => {
    if (before) return
    const loaded = await page.eval<string[]>(`performance.getEntriesByType("resource").map(r => r.name)`)
    for (const url of [...requests, ...loaded]) assert.ok(!retiredResource(url), tag + " loaded " + url)
    for (const [path, code] of chunks) assert.doesNotMatch(await code, retiredCode, tag + " renderer in " + path)
    assert.equal(await page.eval(`!!${select(retiredMarkup)}`), false, tag + " retired controls")
    assert.ok(await page.eval("document.documentElement.scrollWidth <= innerWidth + 1"), tag + " overflow")
  }
  const shot = async (scene: typeof scenes[number]) => {
    await Bun.sleep(300)
    await inspect()
    assert.deepEqual(await page.eval("[innerWidth, innerHeight]"), [width, height], tag + " " + scene)
    if (capture) {
      const png = page.screenshot ? await page.screenshot() : await page.picture!()
      writeFileSync(join(out, tag + "-" + scene + ".png"), png)
    }
  }
  const open = async (path: string, selector: string) => {
    await page.eval("window.leaving = true")
    await page.navigate(live.url + path)
    await wait("!window.leaving && document.readyState === 'complete'", path)
    await ready(selector)
    await inspect()
  }
  const write = async (value: string) => {
    await page.eval(`(() => { const field = ${select(chat)}
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,${JSON.stringify(value)})
      field.dispatchEvent(new Event("input",{bubbles:true})) })()`)
    await wait(`${select(chat)}?.value === ${JSON.stringify(value)}`)
  }
  const sent = async (text: string) => {
    await write(text)
    await click(".gchat .send")
    for (let i = 0; i < 100; i++) {
      const order = live.orders.find(o => o.order === "say" && o.project === project && o.text === text)
      if (order && typeof order.id === "string") return order.id
      await Bun.sleep(30)
    }
    throw Error(tag + " missing submission " + text)
  }
  try {
    await page.setViewport(width, height, "dark", false, width < 700)
    await open("/", before ? ".write textarea" : chat)
    await Bun.sleep(3000) // loadRest starts after 600ms and schedules each remaining import at idle.
    if (!before) await ready(width < 700 ? '[data-nav="inbox"]' : ".gchat-decisions")
    await shot("entry")
    if (!before) {
      assert.ok(chunks.size && requests.size, "Network observation was not installed")
      assert.ok(await page.eval('document.querySelector(".gchat .chat").clientHeight > 0'), tag + " visible conversation")
      assert.ok(await page.eval(`(() => { const el = ${select(chat)}, r = el.getBoundingClientRect()
        return r.top >= 0 && r.bottom <= innerHeight && el === document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)
          && parseFloat(getComputedStyle(el).fontSize) >= 16 })()`), tag + " composer")
      assert.ok(await page.eval(`(() => {
        const field = ${select(chat)}, style = getComputedStyle(field)
        const ctx = document.createElement("canvas").getContext("2d")
        ctx.font = style.fontSize + " " + style.fontFamily
        // The file picker and microphone leave a 96px field on a 360px phone.
        const width = innerWidth === 360 ? Math.min(96, field.clientWidth) : field.clientWidth
        return field.placeholder && ctx.measureText(field.placeholder).width <=
          width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      })()`), tag + " full message prompt fits on one line")
    }
    live.say("project", god("beacon", { name: "Beacon" }))
    live.say("message", { id: "unread", project: "beacon", from: "god", text: "New beacon report", at: now })
    await open("/", '[data-plan-open="grand"]')
    await ready('main [data-god="harbor"]')
    await shot("directory")
    assert.ok(!live.orders.some(o => o.order === "look" && o.project === "beacon"))
    await click('main [data-god="harbor"]')
    await ready(before ? ".write textarea" : chat)
    if (before) await open("/harbor/chat", chat)
    await click('[data-plan-open="harbor"]')
    await ready(".brainstorm textarea")
    await shot("planning")
    await click(".gk-sheet-close")
    await wait('!document.querySelector(".brainstorm textarea")', "planner closed")
    await page.eval("document.activeElement?.blur()")
    if (width < 700) await click('[data-nav="w/harbor/board"]')
    else await click(".gb-topbar-tabs [role=tab]", "Quests")
    await ready(".gb-row[data-quest=q1]")
    if (!before) await ready(".gb-progress summary")
    await shot("navigation")
    if (!before) {
      await click(".gb-progress summary")
      await ready(".gb-progress-release")
      await click(".gb-progress summary")
      await click(".gb-priority-disclosure summary")
      await ready(".gb-priority-todos [data-todo=private]")
      await ready(".gb-priority-quest-row[data-priority-id=q1]")
    }
    await click(".gb-topbar-tabs [role=tab]", "To-do")
    await ready(".todo-root [data-todo=private]")
    await shot("priorities")
    await click('[data-nav="inbox"]')
    await ready(".ib-item[data-quest=q1] " + release)
    await page.eval(`${select(".ib-item[data-quest=q1] " + release)}.scrollIntoView({block:"center",behavior:"instant"})`)
    await shot("release")
    await click(".ib-item[data-quest=q1] .gask-quest")
    await ready(".gq-page[data-quest=q1]")
    await click('.qp-tabs [data-tab="proof"]')
    await ready(proof)
    await shot("proof")

    const note = { id: "pending", project, from: "you", by: "me", text: "Check the tide table", note: "open", at: now + 1 }
    live.say("message", note)
    live.change("project", project, { reading: [note.id] })
    await open("/harbor", before ? ".write textarea" : chat)
    await ready('[data-message-id="pending"][data-stage="processing"]')
    await shot("pending")
    if (before) return
    live.drop("message", note.id)
    live.change("project", project, { reading: [] })
    await wait(`!${select('[data-message-id="pending"]')}`)

    const text = "Check the ferry times"
    const id = await sent(text)
    const stage = (value: string) => ready(`.gchat-mp-row[data-message-id="${id}"][data-stage="${value}"]`)
    await stage("sending")
    live.say("message", { ...note, id, text, at: Date.now() })
    live.acknowledge(id)
    await stage("waiting")
    live.change("project", project, { reading: [id] })
    await stage("processing")
    live.say("message", { id: "ask", project, from: "god", text: "Which day?", asks: true, at: Date.now() + 1 })
    live.change("message", id, { note: "done", became: { kind: "answer", replyId: "ask" } })
    live.change("project", project, { reading: [] })
    await stage("clarification")
    await click('[data-stage="clarification"] button', "Answer")
    await click(".gchat-ask-reply")
    await ready(".composer-reply")
    const reply = await sent("Friday")
    assert.deepEqual(live.orders.find(o => o.id === reply)?.re, { message: "ask" })
    live.say("message", { ...note, id: reply, text: "Friday", at: Date.now() + 10, note: "done", re: { message: "ask", from: "god", text: "Which day?" } })
    live.acknowledge(reply)
    live.change("message", "ask", { asks: false })
    await wait(`!${select('[data-stage="clarification"], .gchat-ask-reply')} && !${select('[data-stage="processing"], [data-stage="waiting"], [data-stage="sending"]')}`, "completed")
    await wait(`!${select('[data-message-id]')} && ${select('.gchat-item[data-msg="' + reply + '"]')}?.innerText.includes("Friday")`, "reply in chat and no pending messages")

    await write("Keep my draft")
    await page.eval('localStorage.setItem("device", JSON.stringify({start:"map",enter:"line"}))')
    await page.eval("window.leaving = true; location.reload()")
    await wait("!window.leaving && document.readyState === 'complete'", "reload")
    await ready(chat)
    await inspect()
    const draft = `${select(chat)}?.value === "Keep my draft"`
    await wait(draft, "draft after reload with stale preference")
    await page.eval('dispatchEvent(new Event("offline"))')
    await ready(".gt-connection")
    await write("Edited while offline")
    live.quietly("message", "welcome", { text: "Fresh after reconnect" })
    await page.eval('dispatchEvent(new Event("online"))')
    await wait(`!${select(".gt-connection")} && ${select(chat)}?.value === "Edited while offline" && document.body.innerText.includes("Fresh after reconnect")`, "fresh snapshot and draft")
    await inspect()
    live.say("quest", quest(3, "beacon", "working", { id: "foreign", title: "Other workspace" }))
    await open("/harbor/1/proof", proof)
    for (const path of [...bookmarks, "/#w/harbor/city/old/q1", "/harbor/city/old/q1"]) {
      await page.navigate(live.url + path)
      const linked = path.endsWith("/q1")
      const destination = linked ? "/harbor/1" : "/harbor/chat"
      const surface = linked ? '.gq-page[data-quest=q1][data-tab=quest]' : chat
      await wait(`!location.hash && location.pathname === "${destination}" && ${select(surface)} && !${select(proof)}`, path)
      await inspect()
      await page.eval("setTimeout(() => history.back(), 0)")
      await wait(`location.pathname === "/harbor/1/proof" && ${select(proof)}`, path + " one Back")
    }
    await open("/harbor/chat/welcome", ".gchat-item[data-msg=welcome]")
    await ready(chat)
    await wait(`${select(chat)}?.value === "Edited while offline"`)
    assert.ok(!live.orders.some(o => o.order === "look" && o.project === "beacon"))
    await open("/beacon/settings", ".st-side")
    assert.ok(!live.orders.some(o => o.order === "look" && o.project === "beacon"), "settings preserved unread")
    await open("/beacon/chat", ".gchat-item[data-msg=unread]")
    for (let i = 0; i < 100 && !live.orders.some(o => o.order === "look" && o.project === "beacon"); i++) await Bun.sleep(40)
    assert.ok(live.orders.some(o => o.order === "look" && o.project === "beacon" && o.at === now), tag + " marked visible message read")
    assert.equal(await page.eval(`${select(chat)}.value`), "", "draft scoped to workspace")

    await open("/harbor/quests", ".gb-row[data-quest=q1]")
    await wait(`!location.hash && location.pathname === "/harbor/board"`, "owner /harbor/quests canonicalized")
    await open("/harbor/quests/bogus", "main.center")
    await wait(`location.pathname === "/harbor/quests/bogus" && document.body.innerText.includes("That place is not here")`, "owner /harbor/quests/bogus not concealed")

    for (const role of ["projectOwner", "member", "guest"]) {
      const owns = role === "projectOwner"
      live.quietly("user", "me", { role: role === "guest" ? "guest" : "member" })
      live.quietly("project", project, { projectOwner: owns })
      live.quietly("quest", "q1", { may: owns ? ["push"] : [] })
      await open("/harbor/todo", "main.center")
      assert.equal(await page.eval(`!!${select(".todo-root, [data-todo=private], .gchat, .app > aside")}`), false, role + " private list")
      if (role !== "guest") {
        await wait(`location.pathname === "/harbor/todo" && document.body.innerText.includes("That place is not here")`, role + " denied /harbor/todo")
      }
      await open("/harbor/quests", role === "guest" ? "main.center" : ".gb-row[data-quest=q1]")
      if (role === "guest") assert.equal(await page.eval(`!!${select(".gb-row, .gchat")}`), false, "guest /harbor/quests denied")
      else await wait(`!location.hash && location.pathname === "/harbor/board"`, role + " /harbor/quests canonicalized")
      await open("/harbor/1", role === "guest" ? "main.center" : ".gq-page[data-quest=q1]")
      if (owns) await ready(release)
      assert.equal(await page.eval(`!!${select(release)}`), owns, role + " release access")
      assert.equal(await page.eval(`!!${select('[data-nav="inbox"]')}`), owns, role + " Inbox")
      if (owns) {
        await open("/inbox", ".ib-item[data-quest=q1] " + release)
      } else if (role === "member") {
        await open("/inbox", "main.center")
        await wait(`location.pathname === "/inbox" && document.body.innerText.includes("That place is not here")`, "member denied /inbox")
        assert.equal(await page.eval(`!!${select(".ib-item, .gchat")}`), false, "member denied inbox")
        await open("/harbor/1/proof", proof)
        await open("/hidden/city/old", ".gt-inline-wrap, main.center")
        assert.equal(await page.eval(`!!${select(".gq-page,.todo-root,.gchat")}`), false, "denied bookmark")
        await open("/hidden/quests", ".gt-inline-wrap, main.center")
        assert.equal(await page.eval(`!!${select(".gq-page,.todo-root,.gchat,.gb-row")}`), false, "denied /hidden/quests")
      } else assert.equal(await page.eval(`!!${select(".gq-page,.gchat")}`), false)
    }
    await inspect()
  } catch (error) {
    console.error(tag, await page.eval("location.href + ' ' + document.body.innerText.slice(0, 500)"), await page.takeErrors())
    throw error
  } finally { live.close() }
}

if (import.meta.main) {
  if (capture) mkdirSync(out, { recursive: true })
  const chrome = findChromium(), webkit = findWebKit()
  if (!chrome && !webkit.bin && !capture && process.env.ICHOR_TEST === "1") {
    console.log("Chat home browser checks skipped, no browser installed.")
    process.exit(0)
  }
  if (capture) assert.ok(chrome && webkit.bin, "Paired captures require Chromium and WebKit: " + webkit.why)
  assert.ok(chrome || webkit.bin, "No browser installed")
  const dir = mkdtempSync(join(tmpdir(), "ichor-home-"))
  async function run(browser: ChromiumBrowser | WebKitBrowser, serve: typeof fakeLive) {
    try {
      for (const [width, height] of frames) {
        const page = await browser.newPage({ ignoreHttpErrors: true })
        try {
          await exercise(page, width, height, serve)
          console.log(page.engine, width, capture ? out : "chat home passed")
        } finally { await page.close() }
      }
    } finally { await browser.close() }
  }
  try {
    const serve = await captureServer(dir)
    if (chrome) await run(await ChromiumBrowser.launch(chrome, dir), serve)
    if (webkit.bin) await run(await WebKitBrowser.launch(webkit.bin), serve)
    else console.log("WebKit skipped:", webkit.why)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
