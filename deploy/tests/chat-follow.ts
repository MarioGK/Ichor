/** bun deploy/tests/chat-follow.ts — production chat against a private, replayable live feed. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bundleWeb } from "../../src/bundle.ts"
import type { Message, Quest, User } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { ChromiumBrowser, findChromium, findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import { checkChatAnswer } from "./chat-answer.ts"
import { checkChatKeyboard } from "./chat-keyboard.ts"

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
function row(n: number): Message {
  return { id: "m" + n, project: project.id, from: "god", at: at(n) - (n < 20 ? 86_400_000 : 0), text: "Report entry " + n }
}

function fixture() {
  const history = Array.from({ length: 319 }, (_, i) => row(i))
  const messages: Message[] = [
    ...history.slice(20),
    { ...row(319), asks: true, question: "title", quest: quest.id, text: "What title should I use?" },
  ]
  const looks: number[] = []
  let connections = 0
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
        send({ hello: "fixture", me: owner, docs: { project: [project], user: [owner], quest: [quest], message: messages } })
      },
      message(socket, raw) {
        if (String(raw) === "?") return void socket.send("{}")
        const req = JSON.parse(String(raw))
        if (req.order === "look") looks.push(req.at)
        if (req.order === "older") {
          const older = history.filter(m => m.at < req.before)
          messages.unshift(...older)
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
    append, looks, send: (data: object) => send(data), disconnect: () => disconnect(),
    connections: () => connections, close: () => server.stop(true),
  }
}

const box = 'document.querySelector(".gchat .chat")'
const unread = 'document.querySelector(".new-line")?.nextElementSibling?.dataset.msg === "m151"'
const ready = `${box}?.querySelectorAll("[data-msg]").length >= 300 && ${unread} &&
  ${box}.querySelector(".gask textarea:not(:disabled)") && document.querySelector(".gchat .say textarea:not(:disabled)")`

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

async function browse(page: PageHandle, id: string) {
  await page.eval(`(() => {
    const b = ${box}, row = b.querySelector('[data-msg="${id}"]')
    b.dispatchEvent(innerWidth < 600 ? Object.assign(new Event("touchmove", { bubbles: true }), { touches: [{ clientX: 100, clientY: 240 }] }) :
      new WheelEvent("wheel", { bubbles: true, deltaY: -500 }))
    b.scrollTop = row.dataset.msg === "m20" ? 0 : b.scrollTop + row.getBoundingClientRect().top - b.getBoundingClientRect().top + 6
  })()`)
  await page.waitFor('document.querySelector(".gchat .fresh[data-unread]")', "browsing with unread backlog")
  return measure(page, "browse", id)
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

  feed.append({ ...row(320), re: { message: "m70", project: project.id, from: "god", text: row(70).text } })
  await page.waitFor(`${box}.querySelector('[data-msg="m320"] .reply-quote-btn')`, "incoming quote")
  await end("incoming while browsing", "m320")
  await page.eval(`${box}.querySelector(".reply-quote-btn").click()`)
  await page.waitFor(`${box}.querySelector('[data-msg="m70"][data-flash]')`, "quote reached original")
  const jump = await measure(page, "quoted original", "m70")
  assert(jump.top >= 0 && jump.bottom <= jump.visibleBottom, "quoted message outside view")
  await page.eval(`${box}.querySelector('[data-msg="m60"]').style.paddingBottom = "140px"`)
  const anchored = await measure(page, "quoted original after expansion", "m70")
  assert(Math.abs(anchored.top - jump.top) <= 2, "jump drifted")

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

  await browse(page, "m90")
  const connections = feed.connections()
  feed.disconnect()
  await page.waitFor(`!${box}.closest(".scroller").querySelector(".fresh") && ${ready}`, "reconnect replay")
  assert(feed.connections() > connections, "no new socket")
  await end("reconnected", "m323")
  assert.equal(await page.eval(`${box}.querySelectorAll('[data-msg="m323"]').length`), 1)
  assert(feed.looks.every(n => n <= mark), "skipped unread messages acknowledged: " + feed.looks)
  console.log("unread m151 preserved, look orders", feed.looks)
}

const widths = [360, 390, 1440] as const

async function runWidth(browser: ChromiumBrowser | WebKitBrowser, width: number) {
  // Fresh contexts restore the identical question, composer, history and viewport before each helper.
  for (const check of [follow, checkChatKeyboard, checkChatAnswer]) {
    const page = await browser.newPage({ ignoreHttpErrors: true })
    const feed = fixture()
    try {
      console.log(page.engine, width, check.name)
      const height = width === 360 ? 640 : width === 390 ? 844 : 900
      const mobile = width < 600
      await page.setViewport(width, height, "dark", false, mobile)
      await page.navigate(feed.url)
      // WebKit's navigate restores fixedLayout: true. Reapply the desktop
      // viewport after load so its visible size stays at the requested width.
      if (page.engine === "webkit" && !mobile) await page.setViewport(width, height, "dark", false, mobile)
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
  } else if (process.argv.includes("--require-webkit")) {
    throw new Error(webkit.why)
  } else {
    console.log(`WebKit absent; skipping WebKit checks in chat-follow.ts (${webkit.why}).`)
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
