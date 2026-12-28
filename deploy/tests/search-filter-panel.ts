/**
 * Focused browser regression for editable natural-language quest filters in Search.
 *
 * Repeatable synthetic fixture:
 * - Users: `owner` (global owner) and `member-maren` (shared member of `harbor` only).
 * - Workspaces: `harbor` (shared) and `vault` (owner-only).
 * - Dates: computed from the device's current local calendar week (`lastMon`, `thisMon`, `nextDay`)
 *   so `"my delivered quests last week with screenshots"` matches deterministic local bounds.
 * - Proof screenshots: attached through `q.shots` (never text-only mentions).
 * - Run: `bun deploy/tests/search-filter-panel.ts`
 * - Copy this test alone to the pre-feature checkout for the before run.
 *   Both runs save $HOME/ichor/shots/search-filter-panel-{before,after}-{360,390,1440}.png.
 *   The old page must show the literal match at every width before the missing filters fail the test.
 */
import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Message, Project, Quest, User } from "../../src/types.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const QUERY = "my delivered quests last week with screenshots"
const OWNER_TOKEN = "owner-search-filter-tok"
const MEMBER_TOKEN = "maren-search-filter-tok"

const pad2 = (n: number) => String(n).padStart(2, "0")
const localDay = (ts: number) => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}
const doc = (kind: string, x: { id: string }) => ({
  kind,
  id: x.id,
  doc: x as unknown as Record<string, unknown>,
})

// Compute local calendar week boundaries matching parseQuestSearch("last week", now).
const nowDate = new Date()
const daysSinceMon = (nowDate.getDay() + 6) % 7
const thisMon = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - daysSinceMon, 0, 0, 0, 0).getTime()
const lastMon = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - daysSinceMon - 7, 0, 0, 0, 0).getTime()
const prevWeekAt = lastMon - 2 * 3_600_000
const lastWeekMid = lastMon + 2 * 86_400_000 + 12 * 3_600_000
const lastWeekEnd = thisMon - 60_000
const thisWeekAt = thisMon + 2 * 3_600_000
const thisMonDate = new Date(thisMon)
const nextMidnightAfterThisMon = new Date(
  thisMonDate.getFullYear(),
  thisMonDate.getMonth(),
  thisMonDate.getDate() + 1,
  0,
  0,
  0,
  0,
).getTime()
const customDay = localDay(thisMon)

const models: Project["models"] = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}

const users: User[] = [
  { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: prevWeekAt - 10_000 },
  { id: "member-maren", name: "Maren Lind", email: "maren@example.invalid", role: "guest", at: prevWeekAt - 9_000 },
]

const projects: Project[] = [
  {
    id: "harbor",
    name: "Harbor",
    url: "https://example.invalid/harbor.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    members: ["member-maren"],
  },
  {
    id: "vault",
    name: "Vault",
    url: "https://example.invalid/vault.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  },
]

const wish = (id: string, project: string, by: string, text: string, at: number): Message => ({
  id,
  project,
  from: "you",
  by,
  text,
  at,
})

const messages: Message[] = [
  wish("m-q1", "harbor", "owner", "Ship harbor beacon screenshot proof", prevWeekAt - 1000),
  wish("m-q2", "harbor", "owner", "Edge bound harbor proof check", prevWeekAt - 900),
  wish("m-q3", "harbor", "member-maren", "Maren delivered dock checklist with shot", prevWeekAt - 800),
  wish("m-q5", "harbor", "owner", "Mention screenshots in text only", prevWeekAt - 700),
  wish("m-q6", "harbor", "owner", "Keep working harbor rigging task", lastWeekMid - 1000),
  wish("m-q7", "harbor", "owner", "Stop harbor tide alarm", lastWeekMid - 900),
  wish("m-q8", "harbor", "owner", "Deliver harbor update this week", prevWeekAt - 600),
  wish("m-q9", "vault", "owner", "Private vault ledger proof", prevWeekAt - 500),
  wish("m-q10", "harbor", "owner", "Next midnight edge delivery", prevWeekAt - 400),
]

const quests: Quest[] = [
  {
    id: "q-hit-owner",
    n: 1,
    project: "harbor",
    title: "Harbor beacon proof",
    goal: "Deliver beacon fix with Proof screenshot.",
    notes: ["m-q1"],
    wished: prevWeekAt - 1000,
    by: "owner",
    state: "delivered",
    round: 1,
    at: prevWeekAt,
    ended: lastWeekMid,
    shots: [{ id: "s1", what: "Beacon screenshot", by: "judge" }],
  },
  {
    id: "q-hit-end-bound",
    n: 2,
    project: "harbor",
    title: "Harbor edge bound proof",
    goal: "Delivered one minute before Monday 00:00.",
    notes: ["m-q2"],
    wished: prevWeekAt - 900,
    by: "owner",
    state: "delivered",
    round: 1,
    at: prevWeekAt,
    ended: lastWeekEnd,
    shots: [{ id: "s2", what: "Boundary screenshot", by: "builder" }],
  },
  {
    id: "q-other-deliv-shot",
    n: 3,
    project: "harbor",
    title: "Maren dock checklist",
    goal: "Delivered for Maren with Proof screenshot.",
    notes: ["m-q3"],
    wished: prevWeekAt - 800,
    by: "member-maren",
    state: "delivered",
    round: 1,
    at: prevWeekAt,
    ended: lastWeekMid,
    shots: [{ id: "s3", what: "Maren screenshot", by: "judge" }],
  },
  {
    id: "q-unknown-deliv-shot",
    n: 4,
    project: "harbor",
    title: "Unknown requester archive",
    goal: "Legacy quest with no original wish link.",
    // Intentionally omit `notes` so requester attribution is unknown despite `by: "owner"`.
    by: "owner",
    state: "delivered",
    round: 1,
    at: prevWeekAt,
    ended: lastWeekMid,
    shots: [{ id: "s4", what: "Legacy screenshot", by: "judge" }],
  },
  {
    id: "q-owner-noshot-mention",
    n: 5,
    project: "harbor",
    title: "Text-only screenshot mention",
    goal: "Mentions my delivered quests last week with screenshots but has no Proof screenshot.",
    notes: ["m-q5"],
    wished: prevWeekAt - 700,
    by: "owner",
    state: "delivered",
    round: 1,
    at: prevWeekAt,
    ended: lastWeekMid,
  },
  {
    id: "q-owner-working-shot",
    n: 6,
    project: "harbor",
    title: "Working rigging quest",
    goal: "Still working, posted last week with screenshot.",
    notes: ["m-q6"],
    wished: lastWeekMid - 1000,
    by: "owner",
    state: "working",
    round: 1,
    at: lastWeekMid,
    shots: [{ id: "s6", what: "WIP screenshot", by: "builder" }],
  },
  {
    id: "q-owner-stopped-shot",
    n: 7,
    project: "harbor",
    title: "Stopped tide alarm",
    goal: "Stopped quest posted last week with screenshot.",
    notes: ["m-q7"],
    wished: lastWeekMid - 900,
    by: "owner",
    state: "stopped",
    round: 1,
    at: lastWeekMid,
    shots: [{ id: "s7", what: "Stopped screenshot", by: "builder" }],
  },
  {
    id: "q-owner-thisweek-shot",
    n: 8,
    project: "harbor",
    title: "This week harbor delivery",
    goal: "Delivered after this Monday 00:00 local.",
    notes: ["m-q8"],
    wished: prevWeekAt - 600,
    by: "owner",
    state: "delivered",
    round: 1,
    at: prevWeekAt,
    ended: thisWeekAt,
    shots: [{ id: "s8", what: "This week screenshot", by: "judge" }],
  },
  {
    id: "q-vault-owner",
    n: 9,
    project: "vault",
    title: "Private vault ledger",
    goal: "Owner-only workspace delivered last week with screenshot.",
    notes: ["m-q9"],
    wished: prevWeekAt - 500,
    by: "owner",
    state: "delivered",
    round: 1,
    at: prevWeekAt,
    ended: lastWeekMid,
    shots: [{ id: "s9", what: "Vault screenshot", by: "judge" }],
  },
  {
    id: "q-edge-next-midnight",
    n: 20, // Keep the q1 substring search unambiguous.
    project: "harbor",
    title: "Next midnight edge delivery",
    goal: "Delivered exactly at the exclusive next midnight bound.",
    notes: ["m-q10"],
    wished: prevWeekAt - 400,
    by: "owner",
    state: "delivered",
    round: 1,
    at: prevWeekAt,
    ended: nextMidnightAfterThisMon,
    shots: [{ id: "s10", what: "Next midnight screenshot", by: "judge" }],
  },
]

const WS_SPY_SCRIPT = `(() => {
  const NativeWS = window.WebSocket
  const spy = { sent: [], sockets: [], inject(msg) {
    for (const ws of this.sockets) {
      if (ws.readyState !== 1) continue
      ws.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(msg) }))
    }
  } }
  window.__srSpy = spy
  window.WebSocket = function(url, protocols) {
    const ws = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url)
    spy.sockets.push(ws)
    const origSend = ws.send.bind(ws)
    ws.send = function(data) {
      try {
        const parsed = JSON.parse(String(data))
        if (parsed && parsed.order === "search") spy.sent.push(parsed)
      } catch {}
      return origSend(data)
    }
    return ws
  }
  window.WebSocket.prototype = NativeWS.prototype
  window.WebSocket.CONNECTING = NativeWS.CONNECTING
  window.WebSocket.OPEN = NativeWS.OPEN
  window.WebSocket.CLOSING = NativeWS.CLOSING
  window.WebSocket.CLOSED = NativeWS.CLOSED
})()`

const sameIds = (actual: string[], expected: string[]) => {
  assert.deepEqual([...actual].sort(), [...expected].sort())
}

async function setInputValue(page: Page, selector: string, value: string) {
  await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
  })()`)
}

async function hitIds(page: Page): Promise<string[]> {
  return page.eval<string[]>(`Array.from(document.querySelectorAll('.sr-hit[data-hit-id]')).map(el => el.getAttribute('data-hit-id'))`)
}

async function waitForHitIds(page: Page, expected: string[], label: string) {
  const sorted = JSON.stringify([...expected].sort())
  await page.waitFor(
    `(() => {
      if (document.querySelector(".sr-updating")) return false
      const ids = Array.from(document.querySelectorAll('.sr-hit[data-hit-id]')).map(el => el.getAttribute('data-hit-id')).sort()
      return JSON.stringify(ids) === ${JSON.stringify(sorted)}
    })()`,
    { label, timeout: 6000 },
  )
  const actual = await hitIds(page)
  console.log(label, "expected", expected, "actual", actual)
  sameIds(actual, expected)
}

async function click(page: Page, selector: string) {
  await page.waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, { label: `click ${selector}` })
  await page.eval(`document.querySelector(${JSON.stringify(selector)}).click()`)
}

async function tap(page: Page, selector: string) {
  const point = await page.eval<[number, number]>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    el.scrollIntoView({ block: "center", behavior: "instant" })
    const r = el.getBoundingClientRect()
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    if (!el.contains(document.elementFromPoint(x, y))) throw new Error("Covered target: " + el.className)
    return [x, y]
  })()`)
  await page.tap(point)
  console.log("touch", selector, point)
}

async function openSearch(page: Page) {
  await page.eval(`location.hash = "#menu"`)
  await page.waitFor(`document.querySelector(".sr-trigger")?.getClientRects().length`, { label: "menu trigger" })
  await tap(page, ".sr-trigger")
  await page.waitFor(`!!document.querySelector(".sr-input")`, { label: "Search dialog" })
}

async function checkLayout(page: Page, width: number, label: string) {
  const report = await page.eval<{
    width: number
    height: number
    overflow: number
    clipped: string[]
    minHeight: number
    inputFont: number
    dateFont: number | null
    smallTargets: string[]
  }>(`(() => {
    const panel = document.querySelector(".sr-panel")
    const body = panel.querySelector(".sr-body")
    const overflow = Math.max(...[document.documentElement, panel, body].map(el => el.scrollWidth - el.clientWidth))
    const bounds = body.getBoundingClientRect()
    const clipped = []
    if (bounds.bottom > innerHeight + 1 || bounds.top < 0) clipped.push("results viewport")
    let minHeight = Infinity
    const input = document.querySelector(".sr-input")
    const inputFont = input ? parseFloat(getComputedStyle(input).fontSize) : 0
    const dateInput = document.querySelector(".sr-date-input")
    const dateFont = dateInput ? parseFloat(getComputedStyle(dateInput).fontSize) : null
    const smallTargets = []
    for (const el of document.querySelectorAll(".sr-filter-edit, .sr-filter-remove, .sr-filter-action, .sr-filter-opt, .sr-filter-done, .sr-date-input")) {
      const r = el.getBoundingClientRect()
      minHeight = Math.min(minHeight, r.height)
      if (r.left < bounds.left - 1 || r.right > bounds.right + 1 || el.scrollWidth > el.clientWidth + 1 ||
          el.scrollHeight > el.clientHeight + 1 || r.height > body.clientHeight) clipped.push(el.className)
      if (r.height < 44) smallTargets.push(el.className + ":" + r.height.toFixed(1))
    }
    return { width: innerWidth, height: innerHeight, overflow, clipped, minHeight, inputFont, dateFont, smallTargets }
  })()`)
  console.log(label, JSON.stringify(report))
  assert.equal(report.width, width)
  assert.deepEqual(report.clipped, [], `${label} (${width}px) clipped controls`)
  assert.equal(report.overflow, 0, `${label} (${width}px) horizontal overflow`)
  assert.ok(report.inputFont >= 16, `${label} (${width}px) .sr-input font-size ${report.inputFont} < 16px`)
  if (report.dateFont !== null) {
    assert.ok(report.dateFont >= 16, `${label} (${width}px) .sr-date-input font-size ${report.dateFont} < 16px`)
  }
  assert.deepEqual(report.smallTargets, [], `${label} (${width}px) targets under 44px`)
}

function openOwnerWs(appUrl: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${appUrl.replace(/^http/, "ws")}/live`, {
      headers: { cookie: `ichor=${OWNER_TOKEN}`, origin: appUrl },
    } as never)
    const timer = setTimeout(() => { ws.close(); reject(new Error("Owner WS open timed out")) }, 5000)
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(ws) })
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Owner WS failed")) })
  })
}

const chromeBin = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium") ?? Bun.which("chromium-browser")
if (!chromeBin) throw new Error("Search proof requires Chromium. Set ICHOR_CHROME to a working browser.")

const shotsDir = join(homedir(), "ichor", "shots")
mkdirSync(shotsDir, { recursive: true })

const baselineWidths: number[] = []
async function capture(page: Page, width: number, phase: "before" | "after") {
  await page.eval("document.fonts.ready.then(() => true)")
  assert.equal(await page.eval("innerWidth"), width)
  assert.equal(await page.eval('document.querySelector(".sr-input").value'), QUERY)
  const file = join(shotsDir, `search-filter-panel-${phase}-${width}.png`)
  await page.shot(file)
  const png = readFileSync(file)
  assert.equal(png.readUInt32BE(16), width, "PNG width")
  assert.equal(png.readUInt32BE(20), 800, "PNG height")
  console.log(phase, width, QUERY, file)
}

async function captureLegacySearch(page: Page, width: number) {
  if (await page.eval('document.querySelector(".sr-panel").hasAttribute("data-search-mode")')) return false
  await page.waitFor(`document.querySelector(".sr-hit-title")?.textContent.includes("Text-only screenshot mention")
    && !document.querySelector(".sr-updating")`, { label: "pre-filter literal match" })
  assert.equal(await page.eval('document.querySelectorAll(".sr-filter-chip").length'), 0)
  await capture(page, width, "before")
  baselineWidths.push(width)
  return true
}

const app = await startIchor({
  env: { ICHOR_OWNER: "owner@example.invalid" },
  docs: [
    ...users.map(u => doc("user", u)),
    ...projects.map(p => doc("project", p)),
    ...messages.map(m => doc("message", m)),
    ...quests.map(q => doc("quest", q)),
  ],
  beforeStart: (_home, ts) => {
    const until = Date.now() + 86_400_000
    ts.seedSession({ token: OWNER_TOKEN, user: "owner", email: "owner@example.invalid", via: "ts", until })
    ts.seedSession({ token: MEMBER_TOKEN, user: "member-maren", email: "maren@example.invalid", via: "ts", until })
  },
})

try {
  // 1. Owner desktop (1440px): full filter inspection, corrections, removals, scope, literal fallback, reset, stale replies, moves, offline edits.
  await withPage({ chromeBin, viewport: { width: 1440, height: 800, scale: 1 } }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: WS_SPY_SCRIPT })
    await page.cdp("Network.setCookie", { name: "ichor", value: OWNER_TOKEN, url: app.url, path: "/", httpOnly: true })
    await page.goto(`${app.url}/#w/harbor/chat`)
    await page.waitFor(`!!document.querySelector(".chatpane textarea")`, { label: "owner chat" })

    // Keep a chat draft across Search interactions.
    await page.eval(`document.querySelector(".chatpane textarea").focus()`)
    await page.cdp("Input.insertText", { text: "Keep my search draft" })

    // Open Search via Ctrl+K and submit exact natural-language query.
    await page.press("k", { ctrl: true })
    await page.waitFor(`!!document.querySelector(".sr-input")`, { label: "Search via Ctrl+K" })
    await setInputValue(page, ".sr-input", QUERY)
    if (await captureLegacySearch(page, 1440)) return
    await page.waitFor(`document.querySelectorAll(".sr-filter-chip").length === 4`, { label: "four filter chips" })

    const chipText = await page.eval<Record<string, string>>(`(() => {
      const out = {}
      for (const chip of document.querySelectorAll(".sr-filter-chip[data-filter]")) {
        out[chip.getAttribute("data-filter")] = chip.textContent.trim()
      }
      return out
    })()`)
    assert.match(chipText.owner ?? "", /Mine.*unknown excluded/i)
    assert.match(chipText.state ?? "", /Delivered/i)
    assert.match(chipText.range ?? "", new RegExp(`${localDay(lastMon)}.*${localDay(thisMon - 1)}.*excl\\. ${localDay(thisMon)} 00:00.*delivery date`, "i"))
    assert.match(chipText.screenshots ?? "", /With screenshots.*Proof/i)

    await waitForHitIds(page, ["q-hit-owner", "q-hit-end-bound"], "initial owner filtered hits")
    const firstAsk = await page.eval<number>(`window.__srSpy.sent.at(-1)?.ask ?? 0`)
    assert.ok(firstAsk > 0, "expected outgoing search order with positive ask")
    const firstPayload = await page.eval<{ text: string; project?: string; filters?: Record<string, unknown> }>(`window.__srSpy.sent.at(-1)`)
    assert.equal(firstPayload.text, "")
    assert.equal(firstPayload.project, "harbor")
    assert.ok(firstPayload.filters, "expected structured filters payload")

    await checkLayout(page, 1440, "desktop filtered")
    await capture(page, 1440, "after")

    // Owner edit: mine -> others.
    await click(page, `[data-filter-edit="owner"]`)
    await page.waitFor(`!!document.querySelector('[data-filter-editor="owner"]')`, { label: "owner editor" })
    // Escape closes editor FIRST and returns focus to chip button.
    await page.press("Escape")
    await page.waitFor(`!document.querySelector('[data-filter-editor="owner"]')`, { label: "editor closed by Escape" })
    await page.waitFor(`document.activeElement?.getAttribute("data-filter-edit") === "owner"`, { label: "Escape restored owner focus" })
    assert.equal(await page.eval(`!!document.querySelector(".sr-panel")`), true, "first Escape kept Search open")

    await click(page, `[data-filter-edit="owner"]`)
    await click(page, `[data-filter-value="others"]`)
    await waitForHitIds(page, ["q-other-deliv-shot"], "owner=others excludes unknown")

    // Stale reply from prior ask must be rejected immediately.
    await page.eval(`window.__srSpy.inject({ found: { ask: ${firstAsk}, hits: [{ kind: "quest", id: "q-vault-owner", project: "vault", title: "STALE VAULT", text: "stale", marks: [], at: ${lastWeekMid} }] } })`)
    await Bun.sleep(100)
    sameIds(await hitIds(page), ["q-other-deliv-shot"])

    // Remove owner filter -> unknown requester now included alongside mine + others.
    await click(page, `[data-filter-remove="owner"]`)
    await waitForHitIds(page, ["q-hit-owner", "q-hit-end-bound", "q-other-deliv-shot", "q-unknown-deliv-shot"], "owner removed includes unknown")

    // Scope switch to All Gods -> vault quest appears; removed owner filter stays removed!
    await click(page, `.sr-scope-btn[aria-pressed="false"]`)
    await waitForHitIds(
      page,
      ["q-hit-owner", "q-hit-end-bound", "q-other-deliv-shot", "q-unknown-deliv-shot", "q-vault-owner"],
      "All Gods includes vault without reapplying owner",
    )
    const allAsk = await page.eval<number>(`window.__srSpy.sent.at(-1)?.ask ?? 0`)
    // Switch back to Harbor and inject stale All Gods reply containing vault hit.
    await click(page, `.sr-scope-btn[aria-pressed="false"]`)
    await waitForHitIds(page, ["q-hit-owner", "q-hit-end-bound", "q-other-deliv-shot", "q-unknown-deliv-shot"], "back to harbor")
    await page.eval(`window.__srSpy.inject({ found: { ask: ${allAsk}, hits: [{ kind: "quest", id: "q-vault-owner", project: "vault", title: "STALE ALL GODS", text: "stale", marks: [], at: ${lastWeekMid} }] } })`)
    await Bun.sleep(100)
    sameIds(await hitIds(page), ["q-hit-owner", "q-hit-end-bound", "q-other-deliv-shot", "q-unknown-deliv-shot"])

    // Screenshots edit: with -> without (text-only mention matches).
    await click(page, `[data-filter-edit="screenshots"]`)
    await click(page, `[data-filter-value="false"]`)
    await waitForHitIds(page, ["q-owner-noshot-mention"], "without screenshots")

    // Switch back to with screenshots, test state: working -> stopped (uses posted date `at`).
    await click(page, `[data-filter-edit="screenshots"]`)
    await click(page, `[data-filter-value="true"]`)
    await click(page, `[data-filter-edit="state"]`)
    await click(page, `[data-filter-value="working"]`)
    await waitForHitIds(page, ["q-owner-working-shot"], "working last week with screenshots")
    await click(page, `[data-filter-edit="state"]`)
    await click(page, `[data-filter-value="stopped"]`)
    await waitForHitIds(page, ["q-owner-stopped-shot"], "stopped last week with screenshots")

    // Custom local date range: delivered on `customDay` (inclusive) -> exclusive next midnight excludes q-edge-next-midnight.
    await click(page, `[data-filter-edit="state"]`)
    await click(page, `[data-filter-value="delivered"]`)
    await click(page, `[data-filter-edit="range"]`)
    await setInputValue(page, `[data-filter-date="from"]`, customDay)
    await setInputValue(page, `[data-filter-date="to"]`, customDay)
    await page.waitFor(`document.querySelector("[data-filter-bounds]")?.getAttribute("data-filter-bounds") === "${thisMon}:${nextMidnightAfterThisMon}"`, { label: "exclusive next midnight bounds" })
    await checkLayout(page, 1440, "desktop date editor")
    await click(page, `[data-filter-apply="range"]`)
    await waitForHitIds(page, ["q-owner-thisweek-shot"], "custom inclusive date excludes next midnight")

    // Literal fallback and Back to filters keep edited filters intact!
    await click(page, `[data-search-literal="true"]`)
    await page.waitFor(`document.querySelector('.sr-panel')?.getAttribute("data-search-mode") === "literal"`, { label: "literal mode" })
    await waitForHitIds(page, ["q-owner-noshot-mention"], "literal matches exact wording quest")
    await click(page, `[data-search-use-filters="true"]`)
    await waitForHitIds(page, ["q-owner-thisweek-shot"], "Back to filters keeps edited custom range")

    // Remove remaining filters -> never silently reapplied, no unfiltered local merge.
    await click(page, `[data-filter-remove="state"]`)
    await click(page, `[data-filter-remove="range"]`)
    await click(page, `[data-filter-remove="screenshots"]`)
    await page.waitFor(`document.body.textContent.includes("All filters removed")`, { label: "all filters removed status" })
    sameIds(await hitIds(page), [])

    await click(page, `[data-search-reset="true"]`)
    // Offline edit preservation: edits remain, offline filtered notice shows, unfiltered local entries do not merge.
    await setInputValue(page, ".sr-input", QUERY)
    await page.waitFor(`document.querySelectorAll(".sr-filter-chip").length === 4`, { label: "re-parsed chips" })
    await page.setNetwork("offline")
    await page.eval(`window.__srSpy.sockets.forEach(s => { try { s.close() } catch {} })`)
    await page.waitFor(`document.body.textContent.includes("Filtered quest search requires reconnecting")`, { label: "offline filtered notice" })
    await click(page, `[data-filter-remove="owner"]`)
    assert.equal(await page.eval(`document.querySelectorAll(".sr-filter-chip").length`), 3, "offline edit kept")
    sameIds(await hitIds(page), [])
    await page.setNetwork("online")
    await page.waitFor(`!document.body.textContent.includes("Filtered quest search requires reconnecting")`, { label: "reconnected" })

    await waitForHitIds(page, ["q-hit-owner", "q-hit-end-bound", "q-other-deliv-shot", "q-unknown-deliv-shot"], "reconnected without owner filter")

    // Reset, ordinary quest number, and normal command move.
    await click(page, `[data-search-reset="true"]`)
    assert.equal(await page.eval<string>(`document.querySelector(".sr-input").value`), "")
    await setInputValue(page, ".sr-input", "q1")
    await waitForHitIds(page, ["q-hit-owner"], "ordinary quest number q1")
    await setInputValue(page, ".sr-input", "open servers")
    await page.waitFor(`document.querySelector('.sr-hit[data-move="true"] .sr-hit-title')?.textContent === "Open Servers"`, { label: "normal move open servers" })

    // Close Search and reopen to verify stale reply rejection across panel reopen + retained chat draft.
    await page.press("Escape")
    await page.waitFor(`!document.querySelector(".sr-panel")`, { label: "Search closed" })
    assert.equal(await page.eval<string>(`document.querySelector(".chatpane textarea").value`), "Keep my search draft")

    await page.press("k", { ctrl: true })
    await setInputValue(page, ".sr-input", QUERY)
    await waitForHitIds(page, ["q-hit-owner", "q-hit-end-bound"], "reopened Search hits")
    await page.eval(`window.__srSpy.inject({ found: { ask: ${firstAsk}, hits: [{ kind: "quest", id: "q-vault-owner", project: "vault", title: "STALE REOPEN", text: "stale", marks: [], at: ${lastWeekMid} }] } })`)
    await Bun.sleep(100)
    sameIds(await hitIds(page), ["q-hit-owner", "q-hit-end-bound"])

    console.log("Owner 1440px filter checks passed.")
  })

  // 2. Phone viewports (360px and 390px): touch targets, 16px inputs, no overflow, keyboard Tab access, draft retention, screenshots.
  for (const width of [360, 390]) {
    await withPage({ chromeBin, viewport: { width, height: 800, touch: true, mobile: true, scale: 1 } }, async page => {
      await page.cdp("Network.setCookie", { name: "ichor", value: OWNER_TOKEN, url: app.url, path: "/", httpOnly: true })
      await page.goto(`${app.url}/#w/harbor/chat`)
      await page.waitFor(`!!document.querySelector(".chatpane textarea")`, { label: `phone ${width} chat` })
      await page.eval(`document.querySelector(".chatpane textarea").focus()`)
      await page.cdp("Input.insertText", { text: `Draft ${width}` })
      await openSearch(page)
      await setInputValue(page, ".sr-input", QUERY)
      if (await captureLegacySearch(page, width)) return
      await page.waitFor(`document.querySelectorAll(".sr-filter-chip").length === 4`, { label: `phone ${width} chips` })
      await waitForHitIds(page, ["q-hit-owner", "q-hit-end-bound"], `phone ${width} hits`)
      await checkLayout(page, width, "phone filtered")
      await capture(page, width, "after")

      // Open range editor to audit 16px date inputs and 44px Apply button on phone.
      await tap(page, `[data-filter-edit="range"]`)
      await page.waitFor(`!!document.querySelector('[data-filter-editor="range"]')`, { label: `phone ${width} range editor` })
      await checkLayout(page, width, "phone date editor")
      await page.waitFor(`document.activeElement?.matches(".sr-filter-done")`, { label: "editor focus" })
      await page.setViewport({ width, height: 460, mobile: true, touch: true })
      await page.waitFor('document.querySelector(".sr-panel").clientHeight === 460', { label: "keyboard-sized viewport" })
      await checkLayout(page, width, "short viewport")
      // Tab moves cleanly inside filter editor without toggling scope.
      await page.press("Tab")
      const focused = await page.eval(`document.activeElement?.getAttribute("data-filter-date")`)
      console.log(width, "Tab from Done to", focused)
      assert.equal(focused, "from")
      await tap(page, '[data-filter-apply="range"]')
      await page.waitFor(`document.activeElement?.getAttribute("data-filter-edit") === "range"`, { label: "Apply restored focus" })
      await page.press("Escape")
      await page.waitFor(`!document.querySelector(".sr-panel")`, { label: `phone ${width} closed` })
      await page.eval('location.hash = "#w/harbor/chat"')
      await page.waitFor(`document.querySelector(".chatpane textarea")?.value === "Draft ${width}"`, { label: "return to draft" })
      assert.equal(await page.eval<string>(`document.querySelector(".chatpane textarea").value`), `Draft ${width}`)
      console.log(`Phone ${width}px filter checks passed.`)
    })
  }

  assert.deepEqual(baselineWidths, [], "Search returned only a literal match without editable filters at these widths")

  // 3. Shared member isolation and live revoked-access guard.
  await withPage({ chromeBin, viewport: { width: 390, height: 800, touch: true, mobile: true, scale: 1 } }, async page => {
    await page.cdp("Network.setCookie", { name: "ichor", value: MEMBER_TOKEN, url: app.url, path: "/", httpOnly: true })
    await page.goto(`${app.url}/#w/harbor/chat`)
    await page.waitFor(`!!document.querySelector(".chatpane textarea")`, { label: "member chat" })
    await openSearch(page)
    await setInputValue(page, ".sr-input", QUERY)
    await waitForHitIds(page, ["q-other-deliv-shot"], "member sees only own requested quest")

    // Remove owner filter: sees Harbor quests only, never private Vault quest.
    await click(page, `[data-filter-remove="owner"]`)
    await waitForHitIds(page, ["q-hit-owner", "q-hit-end-bound", "q-other-deliv-shot", "q-unknown-deliv-shot"], "member sees harbor only")

    // Revoke member-maren from harbor live over owner WebSocket.
    const ownerWs = await openOwnerWs(app.url)
    try {
      ownerWs.send(JSON.stringify({ order: "people.remove", project: "harbor", user: "member-maren" }))
      await page.waitFor(
        `document.querySelectorAll('.sr-hit[data-hit-id]').length === 0 && (document.body.textContent.includes("no longer available") || document.body.textContent.includes("No God yet"))`,
        { label: "revoked member access cleared Search", timeout: 6000 },
      )
    } finally {
      ownerWs.close()
    }
    console.log("Member isolation and live revoked-access checks passed.")
  })
} finally {
  await app.close()
}
