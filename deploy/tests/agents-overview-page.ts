/** Real route and owner session, with no external workers. Use --capture=before on the previous page. */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { leaders, project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.argv.includes("--require-browser")) throw Error("Chrome required")
  console.log("SKIP Agents overview page, no Chrome")
  process.exit(0)
}
const before = process.argv.includes("--capture=before")
const shots = process.env.AGENTS_UI_SHOTS
if (shots) mkdirSync(shots, { recursive: true })
const prefix = before ? "before" : "after"
const at = Date.now() - 1000
const ago = (min: number) => at - min * 60_000
const models = ["codex/gpt-6.3-astra:medium", "opencode/cliproxy/opencode-go/deepseek-v4.1-flash", "antigravity/gemini-4-neon"]
const docs: { kind: string; id: string; doc: Record<string, unknown> }[] = []
const add = (kind: string, id: string, doc: Record<string, unknown>) => docs.push({ kind, id, doc: { ...doc, id } })
for (const name of ["Lantern", "Harbor", "Quarry"]) add("project", name.toLowerCase(), { ...project, name })
for (const leader of leaders) add("leader", leader.id, leader)
for (const [i, id] of ["delta", "husk", "gamma"].entries()) {
  add("server", id, { on: true, ssh: "fixture.invalid", load: { at, online: i !== 2, cores: 8, load1: i + 1, freeGb: 18, totalGb: 32 } })
}
const quest = { at: ago(42), project: "lantern", goal: "Keep the board usable on a phone.", state: "working", round: 1 }
const task = { quest: "board", after: [], role: "builder", state: "waiting", tries: 1, brief: "Check narrow screens." }
add("quest", "board", { ...quest, title: "Make the board easier to scan", n: 84, hero: "lead-sable" })
add("task", "board-1", { ...task, n: 1, title: "Group quests by priority", state: "running",
  run: { thread: "board-1", server: "delta", model: models[0], started: ago(12) } })
add("task", "board-2", { ...task, n: 2, title: "Check phone layouts", role: "tester", after: [1] })
add("quest", "export", { ...quest, project: "harbor", title: "Export orders as a spreadsheet", n: 36, state: "judging",
  judge: { thread: "export", server: "husk", model: models[1], started: ago(8) } })
add("quest", "restore", { ...quest, title: "Recover drafts after a restart", n: 85, hero: "lead-kestrel", state: "planning",
  leader: { thread: "restore", server: "husk", model: models[2], started: ago(6) } })
add("quest", "photo", { ...quest, project: "quarry", title: "Compress uploads on slow connections", n: 51, state: "judging",
  wait: { at: ago(4), n: 1, key: "limit", cause: "limit" } })
add("quest", "sign-in", { ...quest, project: "harbor", title: "Remember the last workspace", n: 35,
  agents: [{ thread: "login", server: "delta", model: models[0], role: "builder", n: 1,
    state: "failed", started: ago(14), ended: ago(3) }],
  events: [{ what: "again", n: 1, at: ago(3), cause: "merge" }] })
add("task", "login-1", { ...task, n: 1, quest: "sign-in", state: "stuck", title: "Restore the last tab" })
// Exercise the real 2,000-row limit, with retries and outcomes both inside and outside the default window.
for (let i = 0; i < 20; i++) {
  const agents = Array.from({ length: 100 }, (_, n) => {
    const j = 100 * i + n
    return {
      thread: "record-" + j, server: j % 2 ? "delta" : "husk", model: models[j % 3], role: j % 3 ? "builder" : "scout",
      state: j % 41 === 0 ? "failed" : j % 149 === 0 ? "lost" : j % 127 === 0 ? "stopped" : "done",
      started: ago(30 + j), ended: ago(18 + j),
    }
  })
  const title = ["Keep search filters on return", "Reduce checkout time", "Review release notes", "Sync offline changes"][i % 4]
  add("quest", "archive-" + i, { ...quest, project: i % 2 ? "harbor" : "quarry", n: 1 + i, title,
    state: "delivered", at: ago(142 + i * 100), ended: ago(17 + i * 100), agents })
}

const app = await startIchor({
  docs,
  beforeStart: home => { writeFileSync(join(home, "automation-paused"), "") },
})
const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const frame = (page: Page) => page.eval("document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))")
const viewport = (width: number) => ({ width, height: width === 360 ? 740 : width === 390 ? 844 : 900, mobile: width < 600, scale: 1 })
async function capture(page: Page, width: number, label = prefix) {
  await frame(page)
  if (shots) await page.shot(join(shots, `${label}-${width}.png`))
  assert(await page.eval(`[document.documentElement, ...document.querySelectorAll('.ao-page,.ao-scroll,.ao-inner')].every(el => el.scrollWidth <= el.clientWidth + 1)`), "Horizontal overflow " + width)
}

async function measure(page: Page, width: number) {
  const layout = await page.eval<{ rows: number; elements: number; top: number; visible: number; animations: number }>(`(() => {
    const page = document.querySelector('.ao-page')
    const rows = [...page.querySelectorAll('.ao-run-item')]
    const bottom = page.querySelector('.ao-scroll').getBoundingClientRect().bottom
    return {rows: rows.length, elements: page.querySelectorAll('*').length, top: Math.round(rows[0].getBoundingClientRect().top),
      visible: rows.filter(el => el.getBoundingClientRect().bottom <= bottom).length,
      animations: page.getAnimations({subtree:true}).filter(a => a.effect.getTiming().iterations === Infinity).length}
  })()`)
  console.log(prefix, width, JSON.stringify(layout))
  return layout
}

async function idleSamples(page: Page) {
  await page.cdp("Performance.enable")
  async function metrics() {
    const { metrics } = await page.cdp("Performance.getMetrics")
    return new Map<string, number>(metrics.map((m: { name: string; value: number }) => [m.name, m.value]))
  }
  for (let i = 0; i < 3; i++) {
    const a = await metrics()
    await Bun.sleep(1100)
    const b = await metrics()
    const delta = (key: string) => Math.round((b.get(key)! - a.get(key)!) * 10000) / 10
    console.log(prefix, "390 px idle sample", i + 1, JSON.stringify({ ms: delta("Timestamp"), scriptMs: delta("ScriptDuration"), layoutMs: delta("LayoutDuration"), taskMs: delta("TaskDuration") }))
  }
}

try {
  await withPage({ chromeBin, viewport: viewport(390) }, async page => {
    console.log("Browser", (await page.cdp("Browser.getVersion")).product)
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.planRequests = 0
      const sendFrame = WebSocket.prototype.send
      WebSocket.prototype.send = function(frame) {
        if (typeof frame === "string" && frame.startsWith("{") && JSON.parse(frame).order === "brainstorm") {
          window.planRequests++
        }
        return sendFrame.call(this, frame)
      }
    ` })
    await app.signIn(page)
    await page.goto(app.url + "/menu/agents", 60_000)
    await page.waitFor(`!!${query(".ao-run-item")}`, { timeout: 30_000 })
    const data = await page.eval<{ rows: number; partial: boolean }>(`fetch('/agents/overview/current').then(r => r.json()).then(d => ({rows:d.rows.length, partial:d.partial}))`)
    assert.deepEqual(data, { rows: 2000, partial: true })
    console.log("GET /agents/overview/current", JSON.stringify(data))
    for (const width of [390, 360, 1440]) {
      await page.setViewport(viewport(width))
      await capture(page, width)
      const layout = await measure(page, width)
      if (shots && width === 390) await idleSamples(page)
      if (!before) {
        assert(layout.visible >= 2, "Show at least two whole activity rows on the first screen")
        assert(layout.rows <= 50, "Render a bounded page of activity")
        assert.equal(layout.animations, 0, "No permanent motion")
      }
    }
    if (!before) {
      assert.deepEqual(await page.eval(`({ requests: window.planRequests, retry: document.body.innerText.includes("Retry loading plans") })`),
        { requests: 0, retry: false }, "Paused sessions must not send private plan requests or offer a pointless retry")
      console.log("PASS paused session, no plan request or retry")
      await checkActivity(page)
    }
  })
} finally { await app.close() }

async function checkActivity(page: Page) {
  const visible = async (selector: string) => page.waitFor(`${query(selector)}?.getClientRects().length`, { label: selector })
  const waitText = (selector: string, needle: string) => page.waitFor(`${query(selector)}?.innerText.includes(${JSON.stringify(needle)})`)
  const count = () => page.eval<number>("document.querySelectorAll('.ao-run-item').length")
  const activate = async (selector: string, keyboard = false) => {
    await visible(selector)
    const element = query(selector)
    if (keyboard) {
      await page.eval(`${element}.focus()`)
      await page.press("Enter")
    } else {
      const pt = await page.eval<[number, number]>(`(() => {
        const el = ${element}
        const rect = el.getBoundingClientRect()
        if (rect.top < 60 || rect.bottom > innerHeight - 55) el.scrollIntoView({block:"center", behavior:"instant"})
        const b = el.getBoundingClientRect()
        return [b.x + b.width / 2, b.y + b.height / 2]
      })()`)
      await page.tap(pt)
    }
    await frame(page)
  }
  const select = async (selector: string, value: string) => {
    await page.eval(`(() => {
      const el = ${query(selector)}
      el.value = ${JSON.stringify(value)}
      el.dispatchEvent(new Event("change", {bubbles:true}))
    })()`)
    await frame(page)
  }
  const fit = async () => {
    const tiny = await page.eval<string[]>(`[...document.querySelectorAll('.ao-page :is(button,a,select,input,summary)')]
      .filter(el => el.getClientRects().length && (el.getBoundingClientRect().height < 43.5 ||
      (el.matches("input,select") && parseFloat(getComputedStyle(el).fontSize)<16))).map(el=>el.outerHTML.slice(0,120))`)
    assert.deepEqual(tiny, [], "All visible targets at least 44px high and fields at least 16px")
    assert(await page.eval("document.body.scrollHeight <= innerHeight + 1"), "All scrolling stays inside the pane")
  }
  const row = ".ao-run-item:first-child "
  const status = (state: string) => `.ao-status-card[data-state="${state}"]`
  const reset = ".ao-applied button"
  const filter = ".ao-filter-toggle"
  const refresh = '.ao-head button[aria-label="Refresh agents overview"]'
  const input = ".ao-search input"
  const toggle = ".ao-expand"
  const first = query(".ao-run-item")
  const scroll = query(".ao-scroll")
  await waitText(row + ".ao-model", "GPT 6.3 Astra")
  await waitText(".ao-activity", "DeepSeek V4.1 Flash")
  await waitText(".ao-activity", "Blocked by task 1")
  await waitText(".ao-activity", "Merge conflict")
  assert(!await page.eval(`/\\bjudge\\b/i.test(${query(".ao-page")}.innerText)`))
  await activate(row + ".ao-model", true)
  await waitText(".ao-details", models[0]!)
  await fit()
  await activate(row + ".ao-model", true)
  await activate(status("failed"), true)
  await waitText(row + ".ao-run-reason", "Merge conflict")
  assert.equal(await page.eval(`${query(status("running") + " .ao-status-value")}.innerText`), "3")
  await capture(page, 1440, "failed")
  await activate(status("all"), true)
  await activate(".ao-outcomes summary", true)
  await visible(".ao-data table")
  assert.equal(await page.eval("document.querySelectorAll('.ao-data tbody tr').length"), 8)
  await capture(page, 1440, "outcomes")
  await activate(".ao-outcomes summary", true)
  await activate(".ao-insights > details:first-of-type summary", true)
  await visible(".ao-servers")
  assert(await page.eval("document.querySelector('.ao-servers').innerText.includes('Offline')"))
  assert(!await page.eval("document.querySelector('.ao-servers').innerText.includes('Disk')"))
  await activate(".ao-insights > details:first-of-type summary", true)
  await page.eval(`${scroll}.scrollTop = 0`)
  console.log("PASS desktop keyboard, model details, failed attempts, UTC table, heartbeat data")
  for (const width of [360, 390]) {
    await page.setViewport(viewport(width))
    await visible(toggle)
    await fit()
    await activate(filter)
    await visible(input)
    await fit()
    await capture(page, width, "filters")
    assert(await page.eval(`document.activeElement === ${query(input)}`))
    await page.cdp("Input.insertText", { text: "phone layouts" })
    await waitText(".ao-applied", "1 match")
    assert.equal(await count(), 1)
    await waitText(".ao-activity", "Blocked by task 1")
    await waitText(".ao-head-sub", "1 match")
    await activate(filter)
    await capture(page, width, "search")
    await activate(reset)
    await activate(filter)
    await visible(input)
    const pasted = "https://example.invalid/" + "issue".repeat(190)
    await page.cdp("Input.insertText", { text: pasted })
    await waitText(".ao-applied", "0 matches")
    await activate(filter)
    const result = await page.eval(`(() => {
      const scroll = ${scroll}.getBoundingClientRect()
      const empty = ${query(".ao-activity .gk-empty")}.getBoundingClientRect()
      const resets = [...document.querySelectorAll(".ao-page button")].filter(b => b.innerText === "Reset filters").length
      return { visible: empty.bottom <= scroll.bottom, query: ${query(input)}.value, resets }
    })()`)
    assert.deepEqual(result, { visible: true, query: pasted, resets: 1 }, "Show one reset and keep the result in view")
    await capture(page, width, "pasted")
    await activate(reset)
    await activate(toggle)
    await visible(".ao-insights")
    await activate(".ao-outcomes summary")
    await visible(".ao-data table")
    await fit()
    await capture(page, width, "stats")
    await page.eval(`${scroll}.scrollTop = 430`)
    await frame(page)
    const sticky = await page.eval<[number, number]>(`(() => {
      const b = ${query(toggle)}.getBoundingClientRect()
      return [b.x + b.width / 2, b.y + b.height / 2]
    })()`)
    await page.tap(sticky)
    await frame(page)
    assert(await page.eval(`!${query(".ao-insights")} && ${scroll}.scrollTop < 2`), "Closing stats returns to the start of activity")
    await activate(toggle)
    await activate('.ao-breakdown[aria-label="Workload by role"] .ao-dist-btn')
    await visible(reset)
    assert(!await page.eval("document.querySelector('.ao-insights') !== null"))
    await activate(reset)
    await activate(row + ".ao-model")
    await waitText(".ao-details", models[0]!)
    await capture(page, width, "details")
    await activate(row + ".ao-model")
    await activate(status("waiting"))
    assert.equal(await count(), 2)
    await capture(page, width, "waiting")
    await activate(status("waiting"))
    await activate(".ao-paging button:last-child")
    assert.equal(await page.eval(`${query(".ao-paging select")}.value`), "1")
    assert(await page.eval(`document.activeElement === ${query(".ao-activity")}`))
    const last = await page.eval<number>(`${query(".ao-paging select")}.options.length - 1`)
    await select(".ao-paging select", String(last))
    assert(await page.eval(`${query(".ao-paging button:last-child")}.disabled`))
    await select(".ao-paging select", "0")
    await page.eval(`${scroll}.scrollTop = 0`)
    console.log("PASS", width, "touch search, filters, readings, status totals, details, paging, focus and fit")
  }
  await activate(filter)
  await activate(".ao-window-tabs button:first-child")
  await select(".ao-filter-row .gk-field:nth-child(1) select", "lantern")
  await select(".ao-filter-row .gk-field:nth-child(2) select", models[0]!)
  await select(".ao-filter-row .gk-field:nth-child(3) select", "delta")
  await select(".ao-filter-row .gk-field:nth-child(4) select", "running")
  assert.equal(await count(), 1)
  await activate(filter)
  await waitText(".ao-activity", "Group quests by priority")
  await activate(reset)
  await page.eval(`window.beforeFocus = ${query(".ao-run-item:nth-child(8) .ao-model")}
    window.beforeFocus.focus()
    window.beforeFocus.scrollIntoView({block:"center"})
    window.beforeTop = ${scroll}.scrollTop
    window.seenFetch = 0
    window.realFetch = window.fetch
    window.fetch = async (...args) => {
      if(args[0] !== '/agents/overview/current') return window.realFetch(...args)
      if(window.fixtureError) return new Response("", {status:window.fixtureError})
      if(window.fixtureEmpty) return Response.json({at:Date.now(),rows:[],servers:[]})
      const result = await window.realFetch(...args)
      if(window.fixtureHistory) {
        const data = await result.json()
        const row = data.rows.find(r => r.state === "completed")
        const ended = Date.now() - window.fixtureHistory * 86_400_000
        return Response.json({...data,rows:[{...row, started: ended - 5000, ended}]})
      }
      if(window.fixtureLong) {
        const data = await result.json()
        const row = data.rows.find(r => r.quest === "board" && r.task === 1)
        row.model = "codex/" + "long".repeat(24)
        row.server = "host".repeat(30)
        return Response.json({...data,rows:[row]})
      }
      window.seenFetch++
      return result
    }
    window.dispatchEvent(new Event("online"))`)
  await page.waitFor("window.seenFetch > 0")
  await frame(page)
  assert(await page.eval(`document.activeElement === window.beforeFocus && Math.abs(${scroll}.scrollTop - window.beforeTop) < 2`))
  await page.eval(`${scroll}.scrollTop=0`)
  await activate(status("failed"))
  await page.setNetwork("offline")
  await waitText(".ao-notice", "Offline")
  await capture(page, 390, "offline")
  await page.setNetwork("online")
  await page.waitFor(`!${query(".ao-notice")} && window.seenFetch > 1`)
  assert.equal(await page.eval(`${first}.dataset.state`), "failed")
  await page.eval("window.fixtureError = 503")
  await activate(refresh)
  await waitText(".ao-notice", "503")
  assert.equal(await count(), 24)
  await page.eval("window.fixtureError = 403")
  await activate(".ao-notice button")
  await waitText(".ao-notice", "Access denied")
  assert.equal(await count(), 0)
  await page.eval("window.fixtureError = 0")
  await activate(refresh)
  await visible(".ao-run-item")
  await page.eval("window.fixtureError = 404")
  await activate(refresh)
  await waitText(".ao-notice", "Access denied")
  assert.equal(await count(), 0)
  await page.eval("window.fixtureError = 0; window.fixtureEmpty = true")
  await activate(refresh)
  await waitText(".ao-page", "No agent activity yet")
  await capture(page, 390, "empty")
  await activate(reset)
  await page.eval("window.fixtureEmpty = false; window.fixtureHistory = 2")
  await activate(refresh)
  await waitText(".ao-activity button", "Show 7 days")
  await capture(page, 390, "older")
  await activate(".ao-activity button")
  assert.equal(await count(), 1)
  await waitText(".ao-applied", "7d")
  await activate(reset)
  await page.eval("window.fixtureHistory = 8")
  await activate(refresh)
  await waitText(".ao-activity", "No matching runs")
  assert(!await page.eval(`!!${query(".ao-activity button")}`), "Do not offer an empty 7d window")
  console.log("PASS one reset for no matches, 7d reveals older runs, no action when history has expired")
  await activate(status("failed"))
  await page.eval("window.fixtureHistory = 0; window.fixtureLong = true")
  await activate(refresh)
  await visible(reset)
  await activate(reset)
  await waitText(".ao-model", "hosthost")
  await activate(row + ".ao-model")
  await waitText(".ao-details", "codex/longlong")
  for (const width of [360, 390, 1440]) {
    await page.setViewport(viewport(width))
    await capture(page, width, "long")
    await fit()
  }
  await page.setViewport(viewport(390))
  await page.eval("window.fetch = window.realFetch")
  await activate(refresh)
  await waitText(".ao-activity", "DeepSeek V4.1 Flash")
  console.log("PASS combined facets, snapshot refresh focus and scroll, offline, reconnect, 503, 403, 404, empty, long names and retry")
  for (const [target, tab] of [[".ao-assignment", "quest"], [".ao-agent", "agents"], [".ao-proof", "proof"]]) {
    await activate(row + target)
    await visible(`.gq-page[data-quest="board"][data-tab="${tab}"]`)
    await activate('.gq-page [aria-label="Back to Agents"]')
    await visible(row + ".ao-assignment")
    assert.equal(await page.eval("location.pathname"), "/menu/agents")
    console.log("PASS tap", tab, "in Lantern #84 and Back to Agents")
  }
  await checkPausedPlanner(page, activate)
}

/** The same paused session can open a bookmark directly, bypassing the menu. */
async function checkPausedPlanner(page: Page, activate: (selector: string, keyboard?: boolean) => Promise<void>) {
  const status = '.gk-sheet-body [role="status"]'
  const opener = '.gchat [data-plan-open="lantern"]'
  for (const width of [360, 390, 1440]) {
    await page.setViewport(viewport(width))
    await page.goto(app.url + "/lantern/chat?plan=" + "a".repeat(24))
    for (const entry of ["bookmark", "new"]) {
      if (entry === "new") await activate(opener, width >= 600)
      await page.waitFor(`${query(status)}?.textContent.includes("read-only") ||
        !!document.querySelector(".gk-sheet-body [role=alert], .brainstorm textarea")`,
        { label: entry + " while paused" })
      await page.waitFor(`!document.querySelector(".gk-sheet-backdrop").getAnimations({ subtree:true })
        .some(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity)`)
      const result = await page.eval(`({
        reads: window.planRequests,
        close: ${query(".gk-sheet-close")}.getBoundingClientRect().height >= 44,
        paused: !!${query(status)}?.textContent.includes("read-only"),
        editor: !!document.querySelector(".gk-sheet-body textarea"),
        retry: !!document.querySelector(".gk-sheet-body button"),
      })`)
      console.log(width, entry, JSON.stringify(result))
      await capture(page, width, "paused-" + entry)
      assert.deepEqual(result, { reads: 0, close: true, paused: true, editor: false, retry: false })
      await activate(".gk-sheet-close", width >= 600)
      await page.waitFor('!document.querySelector(".gk-sheet") && !location.search')
    }
  }
}
