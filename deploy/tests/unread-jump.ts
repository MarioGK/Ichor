/** bun deploy/tests/unread-jump.ts — run unchanged against both versions of the production chat. */
import assert from "node:assert/strict"
import { homedir } from "node:os"
import { join } from "node:path"
import { bundleWeb } from "../../src/bundle.ts"
import { CHAT_PAGE } from "../../src/chat-history.ts"
import type { Message, User } from "../../src/types.ts"
import { LOOK_THROTTLE_MS } from "../../src/web/seen.ts"
import { project } from "../made-up.ts"
import { findChromium, startBrowser, type BrowserPage } from "../page.ts"

const chromeBin = findChromium()
assert(chromeBin, "Chromium is required for the unread shortcut regression")
const files = await bundleWeb({ fresh: true })
const shots = join(homedir(), "ichor/shots/unread-jump")
const at = (n: number) => Date.UTC(2026, 11, 27, 10) + n * 1000
const main = project.id
const other = "harbor"
const projects = [project, { ...project, id: other, name: "Harbor" }].map(p => ({ ...p, members: ["member"] }))
const id = (p: string, n: number) => p + "-" + n
const last = 350
const tail = last - CHAT_PAGE + 1
const route = (p: string) => "#w/" + p + "/chat"

function history(p: string): Message[] {
  return Array.from({ length: last }, (_, i): Message => {
    const n = i + 1
    const row: Message = { id: id(p, n), project: p, from: "god", at: at(n), text: "Report entry " + n }
    if (n === 11) return { ...row, from: "you", by: "owner", note: "done" }
    if (n === 12) return { ...row, todos: [{ what: "added", text: "Private reminder" }] }
    if (n === 21) return { ...row, ownerOnly: true, text: "Private report" }
    return row
  })
}

type OlderRequest = { project: string; before: number; since?: number }
type Look = { project: string; at: number }
function fixture(member: boolean) {
  const marks: Record<string, number> = { ["w:" + main]: at(member ? 20 : 10), ["w:" + other]: at(30) }
  const me: User = {
    id: member ? "member" : "owner", role: member ? "member" : "owner",
    name: "Reader", email: "reader@example.invalid", at: at(0), looked: marks,
  }
  // As on the wire, a member never receives the owner's private rows.
  const rows = projects.map(p => history(p.id).filter(m => !member || !(m.todos || m.ownerOnly)))
  const initial = rows.flatMap(group => group.slice(-CHAT_PAGE))
  if (!member) initial.push({
    id: "hidden", project: main, questChat: "other-thread", from: "god", at: at(10) + 1, text: "Separate quest chat",
  })
  const requests: OlderRequest[] = []
  const returned: Message[] = []
  const looks: Look[] = []
  let publish: (doc: Message) => void = () => { throw new Error("No socket") }
  let connections = 0
  let disconnect: () => void = () => { throw new Error("No socket") }
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, server) {
      const path = new URL(req.url).pathname
      if (path === "/live" && server.upgrade(req, { data: undefined })) return
      const file = files.get(path)
      return file ? new Response(file.body, { headers: { "Content-Type": file.type || file.body.type } })
        : new Response(null, { status: 404 })
    },
    websocket: {
      open(socket) {
        connections++
        disconnect = () => socket.close()
        publish = doc => { socket.send(JSON.stringify({ kind: "message", doc })) }
        socket.send(JSON.stringify({
          hello: "fixture", me, more: connections > 1,
          docs: { project: projects, user: [me], message: initial },
        }))
      },
      message(socket, raw) {
        if (String(raw) === "?") return void socket.send("{}")
        const req = JSON.parse(String(raw))
        if (req.order === "look") {
          looks.push(req)
          console.log("look", me.id, connections, JSON.stringify(req))
          const key = "w:" + req.project
          marks[key] = Math.max(marks[key] ?? 0, req.at)
          socket.send(JSON.stringify({ kind: "user", doc: me }))
        }
        if (req.order !== "older") return
        requests.push(req)
        console.log("older", me.id, JSON.stringify(req))
        // Lose the first history reply and leave the socket open through the timeout.
        if (member && requests.length === 1) return
        const group = rows.find(group => group[0]?.project === req.project) ?? []
        const hit = group.findIndex(m => m.at > req.since)
        const older = req.since === undefined ? group.filter(m => m.at < req.before).slice(-CHAT_PAGE)
          : hit < 0 ? [] : group.slice(Math.max(0, hit - 20)).filter(m => m.at <= req.before)
        returned.push(...older)
        console.log("returned", older[0]?.id, older.at(-1)?.id, older.length)
        socket.send(JSON.stringify({ older }))
      },
    },
  })
  return {
    url: "http://127.0.0.1:" + server.port + "/" + route(main), initial, requests, returned, looks, marks,
    arrive(n: number, own = false) {
      const row: Message = { id: id(main, n), project: main, from: "god", at: at(n), text: "Report entry " + n }
      publish(own ? { ...row, from: "you", by: me.id, note: "done" } : row)
    },
    disconnect: () => disconnect(), connections: () => connections, close: () => server.stop(true),
  }
}

type Feed = ReturnType<typeof fixture>
const chat = 'document.querySelector(".gchat .chat")'
const count = 'document.querySelector("button.fresh-count:enabled")'
const end = 'document.querySelector("button.fresh:enabled")'
const divider = 'document.querySelector(".new-line")?.nextElementSibling?.dataset.msg'
const bottom = `(() => {
  const b = ${chat}
  return b?.clientHeight && b.scrollHeight > 10 * b.clientHeight &&
    Math.abs(b.scrollHeight - b.scrollTop - b.clientHeight) <= 2 && !${end}
})()`
const draft = `document.querySelector(".say textarea")?.value === "Still writing" &&
  document.querySelector(".composer-reply")?.textContent.includes("Report entry 350")`
const settle = () => Bun.sleep(LOOK_THROTTLE_MS + 300)

async function activate(page: BrowserPage, button: string, how: "touch" | "click" | "Enter" | " ") {
  const point = await page.eval(`(() => {
    const b = ${button}, r = b.getBoundingClientRect()
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    return { x, y, height: r.height, name: b.getAttribute("aria-label") || b.textContent,
      reachable: b.tabIndex >= 0 && b.contains(document.elementFromPoint(x, y)) &&
        r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight }
  })()`)
  assert(point.reachable && point.height >= 44 && point.name.trim(), JSON.stringify(point))
  if (button === count) assert.match(point.name, /first unread/i)
  console.log("activate", how === " " ? "Space" : how, point.name)
  if (how === "click") return page.mouseClick(point.x, point.y)
  if (how === "touch") return page.touchTap(point.x, point.y)
  await page.eval(`${button}.focus()`)
  assert(await page.eval(`document.activeElement === ${button}`))
  await page.key(how)
}

async function destination(page: BrowserPage, feed: Feed, target: string) {
  await page.waitFor(`(() => {
    const b = ${chat}, row = b.querySelector('[data-msg="${target}"]')
    if (!row || !${end} || ${divider} !== "${target}") return false
    const r = row.getBoundingClientRect(), v = b.getBoundingClientRect()
    return r.height > 0 && r.top >= v.top - 1 && r.bottom <= v.bottom + 1 &&
      b.scrollHeight - b.scrollTop - b.clientHeight > b.clientHeight
  })()`, "first unseen row visible at " + target)
  const remaining = await page.eval('document.querySelector(".fresh-count")?.textContent ?? null')
  console.log("destination", JSON.stringify({ target: await page.eval(divider), count: remaining,
    marks: feed.marks, looks: feed.looks }))
  assert.equal(remaining, null, "unread count still present at visible destination " + target)
}

async function boundary(page: BrowserPage, feed: Feed, p: string, mark: number, first: number) {
  const target = id(p, first)
  const expected = last - first + 1
  const payload = feed.initial.filter(m => m.project === p && !m.questChat)
  assert.equal(payload.length, CHAT_PAGE)
  assert(!payload.some(m => m.id === target))
  await page.waitFor(`${bottom} && ${divider} === "${target}" && !${chat}.hasAttribute("data-placing")`, "bottom with divider at " + target, 30_000)
  const text = await page.eval(`${count}?.textContent`)
  console.log(JSON.stringify({ viewport: await page.eval("[innerWidth,innerHeight]"), initial: [payload[0]!.id, payload.at(-1)!.id],
    absent: target, returned: feed.returned.find(m => m.id === target)?.id, expected, count: text ?? null, mark: at(mark), looks: feed.looks }))
  assert(feed.requests.some(r => r.project === p && r.before === at(tail) && r.since === at(mark)))
  assert(feed.returned.some(m => m.id === target && m.at === at(first)))
  assert.equal(Number(text?.match(/\d+/)?.[0]), expected, "missing or incorrect unread shortcut at the bottom")
  assert.equal(feed.marks["w:" + p], at(mark))
}

async function journey(page: BrowserPage, feed: Feed, width: number, member: boolean) {
  const first = member ? 22 : 13
  const target = id(main, first)
  await page.goto(feed.url)
  await page.waitFor(`${chat}?.querySelector('[data-msg="${id(main, last)}"]') && document.querySelector(".say textarea:enabled")`, "initial chat", 30_000)
  assert.equal(await page.eval("innerWidth"), width)
  if (member) {
    const retry = 'document.querySelector("button.fresh-retry:enabled")'
    await page.waitFor(retry, "lost history offers retry", 25_000)
    assert.equal(feed.requests.length, 1)
    assert(!await page.eval('document.querySelector(".fresh-count, .new-line")'))
    assert.equal(feed.looks.length, 0)
    await activate(page, retry, "touch")
  }
  await page.waitFor(`${bottom} && ${divider} === "${target}"`, "opened at latest with exact visit divider", 30_000)
  if (!member) {
    const version = await page.eval(count + " != null") ? "after" : "before"
    const path = join(shots, version + "-" + width + ".png")
    await page.screenshot(path)
    console.log(path)
  }
  await boundary(page, feed, main, member ? 20 : 10, first)
  if (member) {
    assert(feed.requests.length >= 2)
    assert(!feed.returned.some(m => m.todos || m.ownerOnly))
    assert(!await page.eval('/Private reminder|Private report/.test(document.body.innerText)'))
  }
  assert(await page.eval(`!document.querySelector('[data-msg="hidden"]')`))
  assert.equal(feed.looks.length, 0)
  await page.eval(`document.querySelector('[data-msg="${id(main, last)}"]').focus()`)
  await page.key("r")
  await page.waitFor('document.querySelector(".composer-reply") && document.activeElement === document.querySelector(".say textarea")', "reply started")
  await page.type("Still writing")
  await page.waitFor(`${draft} && ${bottom}`, "draft at bottom")
  await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
  if (width === 1440) await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 })
  await activate(page, count, "touch")
  await destination(page, feed, target)
  await settle()
  assert(await page.eval(draft))
  assert.equal(feed.looks.length, 0, "jump or delayed flush advanced the mark")
  if (!member) {
    const path = join(shots, "destination-" + width + ".png")
    await page.screenshot(path)
    console.log(path)
  }

  const connections = feed.connections()
  const beforeReplay = await page.eval<number>(chat + ".scrollTop")
  feed.disconnect()
  const deadline = Date.now() + 30_000
  while (feed.connections() === connections && Date.now() < deadline) await Bun.sleep(50)
  assert(feed.connections() > connections)
  await page.waitFor(`${divider} === "${target}" && !${chat}.hasAttribute("data-placing")`, "divider after reconnect", 30_000)
  await settle()
  await destination(page, feed, target)
  const afterReplay = await page.eval<number>(chat + ".scrollTop")
  assert(Math.abs(afterReplay - beforeReplay) <= 2, `reconnect moved reading position ${beforeReplay} to ${afterReplay}`)
  assert.equal(feed.looks.length, 0, "reconnect acknowledged skipped entries")
  assert(await page.eval(draft))
  // Recreate bottom placement without a reader gesture before the keyboard jump.
  await page.eval(`${chat}.scrollTop = ${chat}.scrollHeight`)
  await boundary(page, feed, main, member ? 20 : 10, first)
  await activate(page, count, width === 390 ? " " : "Enter")
  await destination(page, feed, target)
  await page.waitFor(`document.activeElement?.dataset.msg === "${target}"`, "keyboard focus on first unread")
  assert.equal(feed.looks.length, 0)

  let newest = last
  if (!member) {
    const position = await page.eval<number>(chat + ".scrollTop")
    feed.arrive(++newest, true)
    await page.waitFor(`document.querySelector('[data-msg="${id(main, newest)}"]')`, "own message rendered")
    assert(!await page.eval(count + " != null"), "own message reopened the shortcut")
    feed.arrive(++newest)
    feed.arrive(++newest)
    const expected = last - first + 1 + 2
    await page.waitFor(`${count}?.textContent === "${expected} new"`, "both arrivals counted once")
    console.log("arrivals", target, await page.eval(count + ".textContent"), JSON.stringify(feed.marks))
    assert.equal(await page.eval(chat + ".scrollTop"), position)
    await page.eval(`${chat}.onscroll = () => { ${chat}.dataset.moved = "yes" }; true`)
    await activate(page, count, "click")
    await destination(page, feed, target)
    await settle()
    assert.equal(await page.eval(chat + ".scrollTop"), position)
    assert(!await page.eval(chat + ".dataset.moved"), "already centered jump scrolled")
    await page.eval(chat + ".onscroll = null")
    assert.equal(feed.looks.length, 0)
    assert.equal(feed.marks["w:" + main], at(10))
    assert(await page.eval(draft))
  }

  // Move by less than one viewport at a time and bound the mark by the rows actually exposed.
  const visible = new Set<string>()
  for (let i = 0; i < 5; i++) {
    const ids = await page.eval<string[]>(`(() => {
      const b = ${chat}, v = b.getBoundingClientRect()
      return [...b.querySelectorAll("[data-msg]")].filter(row => {
        const r = row.getBoundingClientRect()
        return r.bottom > v.top && r.top < v.bottom
      }).map(row => row.dataset.msg)
    })()`)
    for (const key of ids) visible.add(key)
    if (i < 4) {
      await page.eval(`(() => {
        const b = ${chat}
        b.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 }))
        b.scrollTop += Math.floor(b.clientHeight / 3)
      })()`)
      await Bun.sleep(150)
    }
  }
  await settle()
  let through = first - 1
  while (visible.has(id(main, through + 1))) through++
  console.log("ordered", target, id(main, through), JSON.stringify(feed.looks))
  assert(feed.looks.some(l => l.at > at(first)))
  assert(feed.looks.every(l => l.project === main && l.at >= at(first) && l.at <= at(through) && l.at < at(last)))
  await activate(page, end, width < 600 ? "touch" : "Enter")
  await page.waitFor(`${bottom} && !document.querySelector(".fresh-count")`, "zero unread at end")
  await settle()
  assert.equal(feed.marks["w:" + main], at(newest))
  assert.equal(feed.looks.at(-1)?.at, at(newest))
  assert(feed.looks.every(l => l.project === main))
  assert.equal(await page.eval(divider), target)
  assert(await page.eval(draft))
  console.log("deliberate end", width, id(main, newest), JSON.stringify(feed.looks))
  if (!member) return

  await page.eval(`location.hash = "${route(other)}"`)
  await boundary(page, feed, other, 30, 31)
  assert(!await page.eval('document.querySelector(".composer-reply") || document.querySelector(".say textarea").value'))
  await activate(page, count, "touch")
  await destination(page, feed, id(other, 31))
  await settle()
  assert(feed.looks.every(l => l.project === main))
  await page.eval(`location.hash = "${route(main)}"`)
  await page.waitFor(`${bottom} && ${draft} && !document.querySelector(".fresh-count, .new-line")`, "read workspace reopened with draft and no shortcut")
  assert.equal(feed.marks["w:" + other], at(30))
}

const browser = await startBrowser({ chromeBin })
const failures: string[] = []
try {
  for (const [width, member] of [[360, false], [390, false], [1440, false], [390, true]] as const) {
    if (member && failures.some(f => f.includes("missing or incorrect unread shortcut"))) break
    const page = await browser.newPage({ width, height: width === 360 ? 640 : width === 390 ? 844 : 900,
      mobile: width < 600, theme: "dark", isolated: true })
    const feed = fixture(member)
    try {
      await journey(page, feed, width, member)
      console.log("PASS", width, member ? "member" : "owner")
    } catch (err) {
      console.error(width, err)
      failures.push(width + " " + String(err))
    } finally {
      await page.close()
      await feed.close()
    }
  }
} finally {
  await browser.close()
}
assert.deepEqual(failures, [])
