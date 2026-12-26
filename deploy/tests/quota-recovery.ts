import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { QuotaFrame, quotaOrigin, type QuotaOrigin } from "../../src/quota-frame.tsx"
import type { MemberQuota, OwnerLine } from "../../src/quota-member.ts"
import { QuotaLeft, QuotaRecovery } from "../../src/web/game/quota.tsx"

function frameHtml(origin: QuotaOrigin) {
  return renderToStaticMarkup(createElement(QuotaFrame, { origin, here: true, onLoad() {} }))
}

for (const base of ["https://quota.example", "http://127.0.0.1:4101"]) {
  const origin = quotaOrigin(base + "/")
  assert.ok(origin)
  assert.equal(origin, base)
  const html = frameHtml(origin)
  assert.ok(html.includes(`src="${base}/"`))
  assert.match(html, /title="Quota"/)
  assert.match(html, /referrerPolicy="no-referrer"/i)
  assert.match(html, /sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"/)
}
for (const url of [
  "https://", "//quota.example", "javascript:alert(1)", "data:text/html,hello", "ftp://quota.example/",
  "https://user@quota.example/", "https://quota.example/?next=other", "https://quota.example/#other",
  "/logo/project/id", "https://quota.example/logo/project/id", "https://quota.example/login/..",
]) {
  assert.equal(quotaOrigin(url), undefined, url)
  assert.equal(frameHtml(url as QuotaOrigin), "", url)
}

const now = Date.UTC(2026, 11, 26, 12)
const last: MemberQuota = {
  at: now - 83 * 60_000,
  models: [
    { id: "codex", name: "Codex", now: { left: 0 }, week: { left: 63 } },
    { id: "claude", name: "Claude", week: { left: 42 } },
  ],
}
const refused: OwnerLine = { reads: false, spent: [], last }
const spent = [{ name: "Codex", until: now + 60_000 }]
const wrong = "Wrong password."

function render(line: OwnerLine, open = false, error = "", time = now) {
  return renderToStaticMarkup(createElement(QuotaRecovery, {
    line, now: time, open, busy: false, wrong: error, send() {}, toggle() {},
  }))
}

function retained(html: string) {
  const text = html.replace(/<[^>]+>/g, " ")
  for (const part of ["Stale readings", "1 hr 23 min ago", "Codex", "Short term 0% left", "Week 63% left", "Claude", "Week 42% left", "Sign Ichor in"]) {
    assert.ok(text.includes(part), `Missing ${part} in ${text}`)
  }
}

const closed = render(refused)
retained(closed)
assert.doesNotMatch(closed, /<form|members do not see/)
const expanded = render(refused, true)
retained(expanded)
assert.match(expanded, /name="user"/)
assert.match(expanded, /type="password"/)
assert.match(expanded, /type="submit"/)

const failed = render({ ...refused, spent }, true, wrong)
retained(failed)
assert.match(failed, /has reached its limit/)
assert.match(failed, /role="alert">Wrong password\./)
assert.match(failed, /type="password"/)
const out = render({ ...refused, out: { name: "Claude", at: now, more: now + 60_000 } })
retained(out)
assert.match(out, /Nothing is left of Claude/)

assert.match(render(refused, false, "", now + 60_000), /1 hr 24 min ago/)
assert.match(render({ ...refused, last: { ...last, at: now - 403 * 86_400_000 - 7_200_000 } }), /403 days 2 hr ago/)
for (const at of [undefined, NaN, now + 60_000]) {
  const unknown = render({ ...refused, last: { ...last, at } })
  assert.match(unknown, /age unknown/)
  assert.match(unknown, /63% left/)
}
for (const last of [undefined, { models: [] }]) {
  const empty = render({ ...refused, last }, true)
  assert.match(empty, /No previous readings/)
  assert.match(empty, /Sign Ichor in/)
  assert.doesNotMatch(empty, /Stale|% left|ago/)
}

// A live update can arrive with the form still open and an earlier error in state.
assert.equal(render({ ...refused, reads: true }, true, wrong), "")
const recovered = render({ reads: true, spent }, true, wrong)
assert.match(recovered, /has reached its limit/)
assert.doesNotMatch(recovered, /Stale|% left|Sign Ichor in|Wrong password|<form/)
const memberHtml = renderToStaticMarkup(createElement(QuotaLeft, { quota: last, now }))
assert.match(memberHtml, /Codex/)
assert.doesNotMatch(memberHtml, /iframe|Sign Ichor in|<form|Wrong password/)
console.log("Quota keeps dated readings beside sign-in, limits and errors, and clears recovery when reads resume.")
/** Exercise Quota through the menu route, with a real Ichor and a local frame.
 * Held browser answers deliberately ignore abort so stale replies can still arrive. */
import { mkdtempSync, rmSync } from "node:fs"
import { ChromiumBrowser, findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import { findChromium } from "../page-kit.ts"
import { startLive } from "../live-kit.ts"

const need = (yes: unknown, what: string) => { if (!yes) throw new Error(what) }
const retry = `[...document.querySelectorAll(".qf-page button")].find(b => b.textContent.trim() === "Try again")`
const loaded = `document.querySelector(".qf-box iframe[data-here]") && window.frameReady`
const reading = (left: number) => `document.querySelector('.qf-left [aria-valuenow="${left}"]')?.getBoundingClientRect().height > 0`
const member = (left: number) => ({ models: [{ id: "codex", name: "Codex", now: { left } }] })
const line = (name: string) => ({ reads: true, spent: [{ name, until: Date.now() + 600_000 }] })

function localFrame() {
  let stall = false, requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(r) {
      // The server checks /login. Only a browser navigation to / can hang.
      if (new URL(r.url).pathname !== "/") return new Response("ok")
      requests++
      if (stall) await Bun.sleep(12_000)
      return new Response('<script>parent.postMessage("ready", "*")</script>', {
        headers: { "content-type": "text/html", "cache-control": "no-store" },
      })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, requests: () => requests, hold: (value: boolean) => { stall = value }, stop: () => server.stop(true) }
}
type Frame = ReturnType<typeof localFrame>

async function prepare(p: PageHandle, base: string, role: "owner" | "mem", frame: Frame) {
  await p.setCookie("ichor", role, base)
  await p.setViewport(360, 740, "dark")
  await p.navigate(base + "/#menu")
  await p.waitFor(`document.querySelector(".app .mn-phonebar")`, "signed in")
  await p.eval(`(() => {
    const real = window.fetch.bind(window)
    window.calls = []
    if (${role === "mem"}) real("/quota").then(r => r.json()).then(q => window.actual = q)
    window.fetch = async (url, init) => {
      if (url !== "/quota") return real(url, init)
      const call = { signal: init?.signal, start: performance.now() }
      calls.push(call)
      if (mode === "error") throw new TypeError("offline")
      if (mode === "frame") {
        const response = await real(url, init)
        if (calls.length === 1) await new Promise(resolve => setTimeout(resolve, 1600))
        return response
      }
      if (mode === "body") return { ok: true, json: () => new Promise(resolve => call.body = resolve) }
      return new Promise(resolve => call.answer = data => resolve(new Response(JSON.stringify(data))))
    }
    addEventListener("message", e => {
      if (e.origin === ${JSON.stringify(frame.url)} && e.source === document.querySelector("iframe")?.contentWindow && e.data === "ready") window.frameReady = true
    })
    // The online event makes the live connection send a ping.
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function(data) { window.socket = this; return send.call(this, data) }
    window.live = data => socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }))
  })()`)
  if (role === "mem") {
    await p.waitFor("window.actual && Array.isArray(actual.models)", "member response", 3000)
    need(await p.eval(`!JSON.stringify(actual).includes(${JSON.stringify(frame.url)}) && !("url" in actual) && !("line" in actual)`), "owner fields in member response")
  }
}

async function open(p: PageHandle, mode: string) {
  await p.eval(`window.mode = ${JSON.stringify(mode)}; calls.length = 0; window.frameReady = false; location.hash = "quota"`)
  await p.waitFor("calls.length === 1", mode + " request", 8000)
}
async function leave(p: PageHandle) {
  await p.eval(`document.querySelector(".qf-menu").click()`)
  await p.waitFor(`!document.querySelector(".qf-page")`, "left Quota", 3000)
}
async function slow(p: PageHandle) {
  await p.waitFor(retry, "Try again after five seconds", 6000)
  const elapsed = await p.eval<number>("performance.now() - calls[0].start")
  need(elapsed >= 4800 && elapsed < 5900, `retry took ${elapsed} ms`)
  need(await p.eval(`(() => {
    const b = ${retry}, r = b.getBoundingClientRect()
    return document.querySelector(".qf-page [role=alert]")?.textContent.includes("too long") &&
      r.height >= 44 && r.top >= 0 && r.bottom <= innerHeight && r.right <= innerWidth &&
      b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) &&
      !document.querySelector(".qf-page iframe")
  })()`), "missing explanation, unreachable retry or stalled frame still mounted")
}
async function again(p: PageHandle, mode: string) {
  await p.eval(`window.mode = ${JSON.stringify(mode)}; (${retry}).click()`)
  await p.waitFor("calls.length === 2", "fresh GET after retry", 2000)
}
async function privateView(p: PageHandle, frame: Frame) {
  need(await p.eval(`!document.querySelector("iframe, .qf-tab, .qf-own, .qf-line, input[type=password]") &&
    !document.documentElement.outerHTML.includes(${JSON.stringify(frame.url)}) && !document.body.innerText.includes("Sign Ichor in")`), "member sees owner controls or URL")
}

async function stalledRead(p: PageHandle, frame: Frame, owner: boolean) {
  const answer = (fresh: boolean) => JSON.stringify(owner
    ? { url: frame.url + "/", line: line(fresh ? "Fresh" : "Old") }
    : member(fresh ? 73 : 12))
  const fresh = owner ? `${loaded} && document.querySelector(".qf-line")?.textContent.includes("Fresh")` : reading(73)
  await open(p, "get")
  await slow(p)
  need(await p.eval("calls[0].signal?.aborted"), "timeout did not abort GET")
  if (!owner) await privateView(p, frame)
  await again(p, "get")
  await p.eval(`calls[1].answer(${answer(true)})`)
  await p.waitFor(fresh, "fresh result", 4000)
  await p.eval(`calls[0].answer(${answer(false)})`)
  await Bun.sleep(200)
  need(await p.eval(fresh), "late GET replaced retry")
  if (!owner) await privateView(p, frame)
  await leave(p)
  await open(p, "get")
  await leave(p)
  await p.waitFor("calls[0].signal?.aborted", "abort on leaving", 1500)
}

async function liveRace(p: PageHandle, frame: Frame, owner: boolean) {
  await p.waitFor(`(dispatchEvent(new Event("online")), !!window.socket)`, "live socket", 3000)
  await open(p, "body")
  await p.waitFor("calls[0].body", "pending body", 2000)
  if (owner) {
    await p.eval(`live(${JSON.stringify({ quota: line("Live") })}); calls[0].body(${JSON.stringify({ url: frame.url + "/", line: line("Old") })})`)
    await p.waitFor(`${loaded} && document.querySelector(".qf-line")?.textContent.includes("Live")`, "live owner line and current frame", 4000)
  } else {
    await p.eval(`live(${JSON.stringify({ left: member(84) })})`)
    await p.waitFor(`calls[0].signal?.aborted && ${reading(84)}`, "live member reading cancels GET", 2000)
    await p.eval(`calls[0].body(${JSON.stringify(member(12))})`)
    await Bun.sleep(5200)
    need(await p.eval(`${reading(84)} && !document.querySelector(".qf-page [role=alert]")`), "old body or deadline replaced live reading")
    await privateView(p, frame)
  }
}

async function stalledFrame(p: PageHandle, frame: Frame) {
  const before = frame.requests()
  frame.hold(true)
  await open(p, "frame")
  await p.waitFor(`document.querySelector(".qf-box iframe")`, "frame after login probe", 4000)
  await p.eval(`window.oldFrame = document.querySelector(".qf-box iframe"); 1`)
  await slow(p)
  need(frame.requests() > before && await p.eval(`document.querySelector(".qf-tab")?.href === "${frame.url}/"`), "frame never requested or fallback missing")
  frame.hold(false)
  await again(p, "get")
  await p.eval(`oldFrame.dispatchEvent(new Event("load"))`)
  need(await p.eval(`!!document.querySelector(".qf-over[role=status]") && !document.querySelector("iframe")`), "obsolete frame ended retry early")
  await p.eval(`calls[1].answer(${JSON.stringify({ url: frame.url + "/", line: line("Recovered") })})`)
  await p.waitFor(`${loaded} && document.querySelector("iframe") !== oldFrame`, "fresh frame after retry", 4000)
}

async function stalledBody(p: PageHandle) {
  await open(p, "body")
  await slow(p)
  need(await p.eval("calls[0].signal?.aborted"), "body timeout did not abort")
  await again(p, "error")
  await p.waitFor(`document.querySelector(".qf-page [role=alert]")?.textContent.includes("not reachable") && ${retry}`, "immediate network error", 1500)
}

async function browser(name: string, launch: () => Promise<ChromiumBrowser | WebKitBrowser>) {
  const frame = localFrame()
  const ichor = await startLive({}, false, { QUOTA_URL: frame.url })
  if (!ichor) { frame.stop(); console.log(`No python3 here: ${name} recovery skipped.`); return true }
  let b: ChromiumBrowser | WebKitBrowser | undefined, ok = true
  try {
    b = await launch()
    for (const [what, owner, run] of [
      ["owner GET", true, stalledRead], ["member GET", false, stalledRead],
      ["owner frame", true, stalledFrame], ["member body", false, stalledBody],
      ["owner live", true, liveRace], ["member live", false, liveRace],
    ] as const) {
      const p = await b.newPage()
      try {
        await prepare(p, ichor.url, owner ? "owner" : "mem", frame)
        await run(p, frame, owner)
        console.log(`ok   ${name} ${what}`)
      } catch (e) {
        ok = false
        console.error(`FAIL ${name} ${what}`, e)
      } finally { frame.hold(false); await p.close() }
    }
  } finally { await b?.close(); await ichor.close(); frame.stop() }
  return ok
}

const chrome = findChromium(), webkit = findWebKit().bin
const dir = mkdtempSync("/tmp/ichor-quota-recovery-")
try {
  if (!chrome) console.log("Chromium is not here: Chromium recovery skipped.")
  if (!webkit) console.log("WebKit is not here: WebKit recovery skipped.")
  const results = await Promise.all([
    ...(chrome ? [browser("chromium", () => ChromiumBrowser.launch(chrome, dir))] : []),
    ...(webkit ? [browser("webkit", () => WebKitBrowser.launch(webkit))] : []),
  ])
  if (!results.every(Boolean)) process.exitCode = 1
} finally { rmSync(dir, { recursive: true, force: true }) }
