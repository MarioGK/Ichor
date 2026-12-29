/** bun deploy/tests/chat-follow.ts — production chat against a private, replayable live feed. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { bundleWeb } from "../../src/bundle.ts"
import type { Message, Quest, User } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { ChromiumBrowser, findChromium, findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import { checkChatAnswer } from "./chat-answer.ts"
import { checkChatKeyboard } from "./chat-keyboard.ts"
import { checkUnreadVisible } from "./chat-unread-visible.ts"

const chrome = findChromium()
const webkit = findWebKit()
assert(chrome, "Chromium is required")
const files = await bundleWeb({ fresh: true })
const route = "#w/" + project.id + "/chat"
const at = (n: number) => Date.UTC(2026, 0, 10, 15) + n * 1000
const mark = at(150)
const owner: User = {
  id: "owner", role: "owner", name: "Reader", email: "reader@example.invalid", at: at(0),
  looked: { ["w:" + project.id]: mark },
}
const quest: Quest = {
  id: "report", project: project.id, n: 1, title: "Publish report", goal: "Prepare a report",
  state: "working", round: 1, at: at(50),
  questions: [{
    id: "title", n: 1, who: "leader", thread: "thread", server: "local", at: at(319),
    parts: [{ text: "What title should I use?", choices: [] }], kind: "asked", about: "other", state: "open",
  }],
}
function row(n: number, text = "Report entry " + n): Message {
  return { id: "m" + n, project: project.id, from: "god", at: at(n) - (n < 20 ? 86_400_000 : 0), text }
}

function fixture(opts?: { markAt?: number; plainTail?: boolean }) {
  const markAt = opts?.markAt ?? mark
  const viewer: User = markAt === mark ? owner : {
    ...owner,
    looked: { ["w:" + project.id]: markAt },
  }
  const history = Array.from({ length: 319 }, (_, i) => row(i))
  history[100]!.re = { message: "m10", project: project.id, from: "god", text: row(10).text }
  const messages: Message[] = [
    ...history.slice(20),
    opts?.plainTail ? row(319, "The report is ready.") : {
      ...row(319, "What title should I use?"),
      asks: true,
      question: "title",
      quest: quest.id,
    },
  ]
  const looks: number[] = []
  let connections = 0
  let quoteRequests = 0
  let send: (data: object) => void = () => { throw new Error("No live connection") }
  let disconnect: () => void = () => { throw new Error("No live connection") }
  function append(doc: Message) {
    messages.push(doc)
    send({ kind: "message", doc })
  }
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, server) {
      const path = new URL(req.url).pathname
      if (path === "/live") {
        if (server.upgrade(req, { data: undefined })) return
        return new Response(null, { status: 204 })
      }
      const file = files.get(path)
      if (!file) return new Response(null, { status: 404 })
      return new Response(file.body, { headers: { "Content-Type": file.type || file.body.type } })
    },
    websocket: {
      open(socket) {
        connections++
        send = data => { socket.send(JSON.stringify(data)) }
        disconnect = () => socket.close()
        send({ hello: "fixture", me: viewer, docs: { project: [project], user: [viewer], quest: opts?.plainTail ? [] : [quest], message: messages.slice(-300) } })
      },
      message(socket, raw) {
        if (String(raw) === "?") return void socket.send("{}")
        const req = JSON.parse(String(raw))
        if (req.order === "look") looks.push(req.at)
        if (req.order === "older") {
          if (req.to === "m10" && ++quoteRequests === 1) {
            // Interrupt a real pending quote. The new snapshot also includes
            // a send from the same account on a different device.
            messages.push({ ...row(320.5), id: "remote", from: "you", by: owner.id, text: "Other device" })
            disconnect()
            return
          }
          const older = history.filter(m => m.at < req.before)
          send({ older })
        }
        if (req.order === "say") {
          append({ ...row(321), id: req.id, text: req.text, from: "you", by: owner.id })
          send({ got: req.id })
        }
      },
    },
  })
  return {
    url: "http://127.0.0.1:" + server.port + "/" + route,
    append, looks, row, at, mark: markAt, ownerId: owner.id,
    send: (data: object) => send(data), replay: (doc: Message) => { messages.push(doc); disconnect() },
    connections: () => connections, quoteRequests: () => quoteRequests, close: () => server.stop(true),
  }
}

const box = 'document.querySelector(".gchat .chat")'
const unread = 'document.querySelector(".new-line")?.nextElementSibling?.dataset.msg === "m151"'
const readyFor = (firstUnread: string) =>
  `${box}?.querySelectorAll("[data-msg]").length >= 300 && ` +
  `document.querySelector(".new-line")?.nextElementSibling?.dataset.msg === "${firstUnread}" && ` +
  `document.querySelector(".gchat .say textarea:not(:disabled)")`
const ready = readyFor("m151") + ` && ${box}.querySelector(".gask textarea:not(:disabled)")`

// WebKit's PageHandle evaluates synchronously. Wait for observer delivery and its queued frame in both engines.
async function settle(page: PageHandle) {
  await page.eval("window.framesLeft = 4; requestAnimationFrame(function tick(){ if (--window.framesLeft) requestAnimationFrame(tick) }); void 0")
  await page.waitFor("window.framesLeft === 0", "chat layout frames")
}

async function measure(page: PageHandle, label: string, target?: string) {
  await settle(page)
  const m = await page.eval(`(() => {
    const b = ${box}, view = b.getBoundingClientRect()
    const rows = b.querySelectorAll(".gchat-stream > .gchat-item")
    const last = rows[rows.length - 1]
    const row = ${target ? `b.querySelector('[data-msg="${target}"]')` : "last"}
    const r = row.getBoundingClientRect(), vv = window.visualViewport
    return {
      rows: rows.length, id: row.dataset.msg || (row.matches(".gchat-speaking") ? "stream" : ""),
      height: r.height, top: r.top - view.top, bottom: r.bottom - view.top, viewport: b.clientHeight,
      visibleBottom: Math.min(view.bottom, vv.offsetTop + vv.height, document.querySelector(".gchat .say").getBoundingClientRect().top) - view.top,
      gap: b.scrollHeight - b.clientHeight - b.scrollTop, scrollHeight: b.scrollHeight,
      overflow: Math.max(document.documentElement.scrollWidth - innerWidth, b.scrollWidth - b.clientWidth),
      unread: ${unread}
    }
  })()`)
  const info = label + " " + JSON.stringify(m)
  assert(m.rows >= 300 && m.viewport > 0 && m.height > 0 && m.overflow <= 1 && m.unread, info)
  if (target) {
    assert(m.gap > m.viewport && m.bottom > 0 && m.top < m.visibleBottom, info)
  } else {
    assert(Math.abs(m.gap) <= 2 && m.bottom > 0 && m.bottom <= m.visibleBottom + 2, info)
  }
  console.log(page.engine, await page.eval("innerWidth"), label, JSON.stringify(m))
  return m
}

async function browse(page: PageHandle, id: string, backlog = true) {
  await page.eval(`(() => {
    const b = ${box}, row = b.querySelector('[data-msg="${id}"]')
    b.dispatchEvent(innerWidth < 600 ? Object.assign(new Event("touchmove", { bubbles: true }), { touches: [{ clientX: 100, clientY: 240 }] }) :
      new WheelEvent("wheel", { bubbles: true, deltaY: -500 }))
    b.scrollTop = row.dataset.msg === "m20" ? 0 : b.scrollTop + row.getBoundingClientRect().top - b.getBoundingClientRect().top + 6
  })()`)
  await page.waitFor(backlog ? 'document.querySelector(".gchat .fresh[data-unread]")' : 'document.querySelector(".gchat .fresh")', "browsing")
  return measure(page, "browse", id)
}

const capture = process.argv.find(arg => arg.startsWith("--capture="))?.slice(10)
if (capture) assert(["before", "after"].includes(capture))
const unreadOnly = process.argv.includes("--unread-only")
const drift: string[] = []

async function reading(page: PageHandle, feed: ReturnType<typeof fixture>) {
  const width = await page.eval<number>("innerWidth")
  const field = 'document.querySelector(".gchat .say textarea")'
  const draft = "Keep my report draft"
  const shot = async (stage: string) => {
    if (!capture || !page.screenshot) return
    const dir = join(homedir(), "ichor/shots/chat-follow", capture)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, width + "-" + stage + ".png"), await page.screenshot())
  }
  const setDraft = async () => {
    await page.eval(`(() => {
      const t = ${field}
      t.focus({ preventScroll: true })
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(t, "${draft}")
      t.dispatchEvent(new Event("input", { bubbles: true }))
      t.setSelectionRange(5, 14, "backward")
    })()`)
    await settle(page)
  }
  const rowShown = (n: number) => `${box}.querySelector('[data-msg="m${n}"]')`
  const check = async (stage: string, id: string, top: number, count: number) => {
    await settle(page)
    const state = await page.eval(`(() => {
      const b = ${box}, t = ${field}, r = b.querySelector('[data-msg="${id}"]')
      const ids = [...b.querySelectorAll("[data-msg]")].map(el => el.dataset.msg)
      return {
        id: r?.dataset.msg, top: r && r.getBoundingClientRect().top - b.getBoundingClientRect().top,
        gap: b.scrollHeight - b.clientHeight - b.scrollTop, rows: ids.length, unique: new Set(ids).size,
        count: document.querySelector(".fresh-count")?.textContent, divider: ${unread},
        draft: t.value, selection: [t.selectionStart, t.selectionEnd, t.selectionDirection]
      }
    })()`)
    const info = JSON.stringify({ width, stage, top, count, actual: state, connections: feed.connections(), mark, looks: feed.looks })
    console.log(page.engine, info)
    await shot(stage)
    assert.equal(state.rows, state.unique, info)
    assert.equal(state.draft, draft, info)
    assert.deepEqual(state.selection, [5, 14, "backward"], info)
    assert(state.divider && feed.looks.every(n => n <= mark), info)
    // Collect each old-code failure so the same run can show all three widths.
    if (state.id !== id || Math.abs(state.top - top) > 2 || state.gap <= 2 || state.count !== count + " new") drift.push(info)
  }

  await setDraft()
  const plain = await browse(page, "m100")
  await check("browsing", "m100", plain.top, 169)
  feed.append(row(320))
  await page.waitFor(rowShown(320), "incoming message")
  await check("incoming", "m100", plain.top, 170)
  if (!await page.eval('Boolean(document.querySelector(".fresh"))')) await browse(page, "m100")
  const openQuote = `${rowShown(100)}.querySelector(".reply-quote-btn").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))`
  await page.eval(openQuote)
  await page.waitFor(`${box}.querySelector('[data-msg="remote"]') && !document.querySelector('.jump-notice[data-kind="loading"]')`, "pending quote replay")
  await settle(page)
  console.log(page.engine, width, "pending quote", { connections: feed.connections(), requests: feed.quoteRequests() })
  if (feed.quoteRequests() !== 2 || !await page.eval(`Boolean(${rowShown(10)})`)) {
    drift.push(width + " pending quote lost on reconnect")
    // Reopen a lost quote to collect the remaining before pictures.
    await page.eval(openQuote)
  }
  await page.waitFor(`${rowShown(10)}?.hasAttribute("data-flash")`, "quote reached older history")
  const jump = await measure(page, "quoted original", "m10")
  assert(jump.top >= 0 && jump.bottom <= jump.visibleBottom, "quoted message outside view")
  await check("quote", "m10", jump.top, 170)
  await page.eval(`${rowShown(6)}.style.paddingBottom = "140px"`)
  await check("expanded", "m10", jump.top, 170)
  feed.append({ ...row(321), from: "you", by: "colleague", text: "Please include the appendix." })
  await page.waitFor(rowShown(321), "another person's message")
  await check("reply", "m10", jump.top, 171)

  const key = "appendix"
  const start = "Here is the appendix."
  const chunk = " More information.".repeat(100) + " Last detail."
  feed.send({ saying: { key, at: at(322), project: project.id, text: start } })
  await page.waitFor('document.querySelector(".gchat-speaking")', "first chunk")
  await check("first-chunk", "m10", jump.top, 171)
  feed.send({ saying: { key, from: start.length, text: chunk } })
  await page.waitFor('document.querySelector(".gchat-speaking")?.textContent.includes("Last detail.")', "growth")
  await check("growth", "m10", jump.top, 171)
  feed.append({ ...row(323), turn: at(322), text: start + chunk })
  feed.send({ saying: { key, end: true } })
  await page.waitFor(`${rowShown(323)} && !document.querySelector(".gchat-speaking")`, "saved reply")
  await check("saved", "m10", jump.top, 172)

  const connections = feed.connections()
  await page.eval(`window.original = ${rowShown(10)}; void 0`)
  feed.replay(row(324))
  await page.waitFor(`${rowShown(324)} && ${ready}`, "new socket replayed unseen reply")
  assert(feed.connections() > connections, "no new socket")
  if (await page.eval('Boolean(document.querySelector(".fresh"))')) {
    await page.waitFor(`${rowShown(10)} && !window.original.isConnected`, "older row restored by identity")
  }
  await check("replay", "m10", jump.top, 173)

  // Only after recording skipped marks do we explicitly acknowledge the backlog.
  if (!await page.eval('Boolean(document.querySelector(".fresh"))')) await browse(page, "m100")
  await page.eval('document.querySelector(".fresh").click()')
  assert.equal((await measure(page, "button return")).id, "m324")
  await shot("return")
  const acknowledged = async (n: number) => {
    const deadline = Date.now() + 4000
    while (!feed.looks.includes(at(n)) && Date.now() < deadline) await Bun.sleep(30)
    console.log(page.engine, width, "after deliberate return", n, feed.looks)
    assert(feed.looks.includes(at(n)), "return did not acknowledge m" + n)
  }
  await acknowledged(324)

  for (const n of [325, 328]) {
    if (n === 328) {
      await browse(page, "m100", false)
      feed.append(row(327))
      await page.waitFor(rowShown(327), "later arrival")
      await settle(page)
      if (await page.eval('Boolean(document.querySelector(".fresh"))')) {
        assert.equal(await page.eval('document.querySelector(".fresh-count")?.textContent'), "1 new")
        assert(feed.looks.every(n => n < at(327)), "later arrival acknowledged before scrolling")
        await page.eval(`(() => {
          const b = ${box}
          b.dispatchEvent(innerWidth < 600 ? Object.assign(new Event("touchmove", { bubbles: true }), { touches: [{ clientX: 100, clientY: 100 }] }) :
            new WheelEvent("wheel", { bubbles: true, deltaY: 500 }))
          b.scrollTop = b.scrollHeight
        })()`)
        await acknowledged(327)
      } else drift.push(width + " later arrival forced the end")
      await page.waitFor('!document.querySelector(".fresh")', "manual return")
      assert.equal((await measure(page, "scroll return")).id, "m327")
    }
    const key = "live-" + n
    feed.send({ saying: { key, at: at(n), project: project.id, text: start } })
    await page.waitFor('document.querySelector(".gchat-speaking")', "following again")
    const first = await measure(page, "live start " + n)
    feed.send({ saying: { key, from: start.length, text: chunk } })
    await page.waitFor('document.querySelector(".gchat-speaking")?.textContent.includes("Last detail.")', "live growth")
    const grown = await measure(page, "live growth " + n)
    assert(grown.height > first.height + 50)
    await shot(key)
    feed.append({ ...row(n + 1), turn: at(n), text: start + chunk })
    feed.send({ saying: { key, end: true } })
    await page.waitFor(`${rowShown(n + 1)} && !document.querySelector(".gchat-speaking")`, "live completion")
    await measure(page, "live saved " + n)
  }
}

async function follow(page: PageHandle, feed: ReturnType<typeof fixture>) {
  const end = async (label: string, id: string) => {
    const m = await measure(page, label)
    assert.equal(m.id, id, label)
    return m
  }
  await browse(page, "m90")
  await page.eval('location.hash = "#inbox"')
  await page.waitFor(`!${box}?.clientHeight`, "left chat")
  await page.eval(`location.hash = "${route}"`)
  await page.waitFor(ready, "reopened chat")
  await end("reopen", "m319")

  const before = await browse(page, "m20")
  await page.eval(`${box}.querySelector(".older").click()`)
  await page.waitFor(`${box}.querySelector('[data-msg="m0"]')`, "prepended history")
  const older = await measure(page, "older", "m20")
  assert(older.rows > before.rows && Math.abs(older.top - before.top) <= 2, "prepend moved the reading line")

  const reading = await browse(page, "m100")
  await page.eval(`${box}.querySelector('[data-msg="m80"]').style.paddingBottom = "175px"`)
  const resized = await measure(page, "expanded above reader", "m100")
  assert(resized.scrollHeight > reading.scrollHeight + 150 && Math.abs(resized.top - reading.top) <= 2, "lost reading anchor")

  await browse(page, "m95")
  await page.eval(`(() => {
    const field = document.querySelector(".gchat .say textarea")
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Send report")
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })()`)
  await page.waitFor('document.querySelector(".gchat .say .send:not(:disabled)")', "composer ready")
  await page.eval('document.querySelector(".gchat .say .send").click()')
  await page.waitFor(`${box}.querySelector(".gchat-item-me")?.textContent.includes("Send report")`, "sent message")
  const sent = await measure(page, "send while browsing")
  assert.equal(sent.id, await page.eval(`${box}.querySelector(".gchat-item-me").dataset.msg`))

  const key = "writing"
  let text = "Starting report."
  feed.send({ saying: { key, at: at(322), project: project.id, text } })
  await page.waitFor('document.querySelector(".gchat-speaking")', "stream started")
  let previous = await end("stream start", "stream")
  for (const suffix of ["first section", "last section"]) {
    const chunk = "\n\n" + "Report details for this section. ".repeat(60) + suffix
    feed.send({ saying: { key, from: text.length, text: chunk } })
    text += chunk
    await page.waitFor(`document.querySelector(".gchat-speaking")?.textContent.includes("${suffix}")`, suffix)
    const growth = await end(suffix, "stream")
    assert(growth.height > previous.height + 50, "stream did not grow")
    previous = growth
  }
  feed.append({ ...row(323), turn: at(322), text: text + "\n\nReport complete." })
  feed.send({ saying: { key, end: true } })
  await page.waitFor(`!${box}.querySelector(".gchat-speaking") && ${box}.querySelector('[data-msg="m323"]')`, "stream saved")
  const saved = await end("completion", "m323")
  const toggle = `${box}.querySelector('[data-msg="m323"] .gchat-fold-btn')`
  await page.eval(`${toggle}.click()`)
  await page.waitFor(`${toggle}.getAttribute("aria-expanded") === "false"`, "fold saved reply")
  const folded = await end("folded", "m323")
  assert(folded.height < saved.height - 150, "fold did not reduce the reply")
  await page.eval(`setTimeout(() => ${toggle}.click(), 80)`)
  await page.waitFor(`${box}.scrollHeight > ${folded.scrollHeight + 150}`, "delayed content expansion")
  const expanded = await end("delayed expansion", "m323")
  assert(Math.abs(expanded.height - saved.height) <= 2, "reply did not regain its full height")

  assert(feed.looks.every(n => n <= mark), "skipped unread messages acknowledged: " + feed.looks)
  console.log("unread m151 preserved, look orders", feed.looks)
}

const widths = [360, 390, 1440] as const

async function runUnreadWidth(browser: ChromiumBrowser | WebKitBrowser, width: number) {
  const page = await browser.newPage({ ignoreHttpErrors: true })
  const feed = fixture({ markAt: at(317), plainTail: true })
  try {
    console.log(page.engine, width, "checkUnreadVisible")
    const height = width === 360 ? 640 : width === 390 ? 844 : 900
    // The unread check combines mouse and touch at every width. Changing
    // WebKit's fixed-layout mode mid-gesture can collapse 100dvh to zero.
    await page.setViewport(width, height, "dark", false, true)
    await page.navigate(feed.url)
    await page.waitFor(readyFor("m318"), "long chat with two unread entries and composer", 60_000)
    assert.equal(await page.eval("innerWidth"), width)
    await checkUnreadVisible(page, feed, { capture })
    assert.deepEqual(await page.takeErrors(), [])
  } finally {
    await page.close()
    await feed.close()
  }
  console.log("PASS", browser instanceof ChromiumBrowser ? "chromium" : "webkit", width, "unread-visible")
}

async function runWidth(browser: ChromiumBrowser | WebKitBrowser, width: number) {
  if (unreadOnly) return runUnreadWidth(browser, width)
  // Fresh contexts restore the identical question, composer, history and viewport before each helper.
  for (const check of [reading, follow, checkChatKeyboard, checkChatAnswer]) {
    const page = await browser.newPage({ ignoreHttpErrors: true })
    const feed = fixture()
    try {
      console.log(page.engine, width, check.name)
      const height = width === 360 ? 640 : width === 390 ? 844 : 900
      const mobile = width < 600
      await page.setViewport(width, height, "dark", false, mobile)
      await page.navigate(feed.url)
      await page.waitFor(ready, "long chat with inline answer and composer", 60_000)
      assert.equal(await page.eval("innerWidth"), width)
      const open = await measure(page, "open")
      assert.equal(open.id, "m319")
      assert(open.scrollHeight > 10 * open.viewport)
      await check(page, feed)
      assert.deepEqual(await page.takeErrors(), [])
    } finally {
      await page.close()
      await feed.close()
    }
  }
  await runUnreadWidth(browser, width)
  console.log("PASS", browser instanceof ChromiumBrowser ? "chromium" : "webkit", width)
}

async function run(browser: ChromiumBrowser | WebKitBrowser) {
  for (const width of widths) await runWidth(browser, width)
}

const tmp = mkdtempSync(join(tmpdir(), "chat-follow-"))
try {
  const chromium = await ChromiumBrowser.launch(chrome, tmp)
  try { await run(chromium) } finally { await chromium.close() }
  if (webkit.bin) {
    const bin = webkit.bin
    // WPE can stop making usable pages after several contexts in one browser process.
    for (const width of widths) {
      const safari = await WebKitBrowser.launch(bin)
      try { await runWidth(safari, width) } finally { await safari.close() }
    }
  } else if (unreadOnly || process.argv.includes("--require-webkit")) {
    throw new Error(webkit.why)
  } else {
    console.log(`WebKit absent; skipping WebKit checks in chat-follow.ts (${webkit.why}).`)
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

assert.deepEqual(drift, [], "passive updates changed reading position or count: " + drift.join("\n"))
