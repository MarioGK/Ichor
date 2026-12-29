/** Real socket patches and delayed HTTP reads in the owner dashboard and Full thread. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("SKIP Agent reactivity browser checks, no Chromium")
  process.exit(0)
}
const tmp = mkdtempSync(join(tmpdir(), "ichor-agent-reactivity-"))
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }))
const web = resolve(import.meta.dir, "../../src/web")
const entry = join(tmp, "page.tsx")
writeFileSync(entry, `
  import "${web}/style.css"
  import "${web}/icons.css"
  import "${web}/game/kit.css"
  import { createRoot } from "react-dom/client"
  import { AgentsOverview } from "${web}/game/agents-overview.tsx"
  import { Reader } from "${web}/game/full-thread.tsx"
  import { useLiveStore } from "${web}/live.ts"
  window.state = useLiveStore.getState
  const root = createRoot(document.getElementById("app"))
  window.show = url => root.render(url ? <Reader key={url} url={url} title="Full thread" close={() => root.render(null)} /> : <AgentsOverview />)
  window.show()
`)
const site = await serveModule({ entry, bodyHtml: '<div id="app" style="display:flex;flex-direction:column"></div>' })
const started = Date.now() - 5000
const run = { server: "alpha", thread: "worker:one", model: "demo", started }
const task = { id: "one", quest: "q", n: 1, title: "Read the progress", state: "running", run }
const project = { id: "p", name: "Workshop" }
let completed = false, running = false, mark = "a"
let slow: Promise<void> | undefined
let active = 0, peak = 0, overviews = 0
const reads: (string | null)[] = []
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  websocket: {
    open(ws) {
      ws.subscribe("events")
      ws.send(JSON.stringify({ hello: "agent-check", me: { id: "one", name: "Owner", role: "owner" },
        docs: { project: [project], task: [task], quest: [{ id: "q", project: "p", n: 1, title: "Progress", state: "working" }] } }))
    },
    message() {},
  },
  async fetch(req, srv) {
    const url = new URL(req.url)
    if (url.pathname === "/live" && srv.upgrade(req)) return
    if (url.pathname === "/agents/overview/current") {
      overviews++
      peak = Math.max(peak, ++active)
      // The client clock can lag behind an already recorded completion.
      const at = Date.now() + 10_000
      const row = { id: "a", project: "p", quest: "q", task: 1, role: "scout", model: "demo", provider: null,
        server: "alpha", started, state: completed ? "completed" : "running", ended: completed ? at : null, reason: null, usage: [] }
      if (slow) await slow
      active--
      return Response.json({ at, rows: [row], servers: [] })
    }
    if (url.searchParams.has("full")) {
      const have = url.searchParams.get("have")
      reads.push(have)
      if (have === mark) return Response.json({ same: true })
      const early = url.searchParams.has("before")
      return Response.json({ running, mark, before: early ? undefined : 2,
        entries: early ? [{ i: 1, role: "user", text: "Earlier prompt" }] : [{ i: 2, role: "assistant", text: "Progress " + mark }] })
    }
    return fetch(site.url + url.pathname)
  },
})
const send = (kind: string, doc: object) => server.publish("events", JSON.stringify({ kind, doc }))
try {
  await withPage(async page => {
    const failures: string[] = []
    const check = async (label: string, expression: string) => {
      try {
        await page.waitFor(expression, { timeout: 5000 })
        console.log("PASS", label)
      } catch {
        console.log("FAIL", label)
        failures.push(label)
      }
    }
    const capture = async (view: string) => {
      for (const width of [360, 390, 1440]) {
        await page.setViewport({ width, height: 820, mobile: width < 600 })
        await page.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        assert(await page.eval(`[document.documentElement, ...document.querySelectorAll('.ao-scroll, .full-thread')].every(el => el.scrollWidth <= el.clientWidth + 1)`), view + " overflow at " + width)
        if (process.env.AGENT_SHOTS) await page.shot(join(process.env.AGENT_SHOTS, `${view}-${width}.png`))
      }
      console.log("PASS", view, "no overflow at 360, 390 and 1440 px")
    }
    await page.goto(server.url.href, 60_000)
    const count = "document.querySelector('.ao-head-sub')?.innerText"
    await page.waitFor(`${count}?.startsWith("1 running")`)
    // Let the first hello's coalesced request finish before the task-only write.
    await Bun.sleep(700)
    await page.eval(`const filter = document.querySelector('.ao-filter-select')
      filter.value = 'p'
      filter.dispatchEvent(new Event('change', {bubbles:true}))
      window.initial = state().snap`)
    completed = true
    send("task", { ...task, state: "done", run: { ...run, ended: Date.now() } })
    await page.waitFor("state().allTasks[0].state === 'done'")
    assert(await page.eval("state().snap === window.initial"), "Expected a task-only patch")
    await check("task-only completion refreshed Agents", `${count}?.startsWith("0 running") &&
      document.querySelector('[data-state="completed"] .ao-status-value')?.innerText === '1'`)
    assert.equal(await page.eval("filter.value"), "p")
    await capture("agents")

    const before = overviews
    const held = Promise.withResolvers<void>()
    slow = held.promise
    for (let n = 0; n < 10; n++) {
      completed = n < 5
      send("project", { ...project, name: "Workshop " + n })
      await Bun.sleep(120)
    }
    if (overviews === before) failures.push("Live traffic starved dashboard refresh")
    slow = undefined
    held.resolve()
    await check("latest state after slow overview read", `${count}?.startsWith("1 running")`)
    assert.equal(peak, 1, "Automatic overview requests overlapped")
    assert.equal(await page.eval("filter.value"), "p")
    console.log("Dashboard reads during burst", overviews - before, "peak concurrency", peak)

    await page.eval("window.show('/agents/quest/q/worker%3Aone')")
    await page.waitFor("!!document.querySelector('[data-thread-older]:not(:disabled)')")
    await page.eval("document.querySelector('[data-thread-older]').click()")
    const body = "document.querySelector('.full-thread')?.innerText"
    await page.waitFor(`${body}?.includes('Earlier prompt')`)
    const quiet = reads.length
    send("task", { ...task, id: "other", quest: "unrelated" })
    await Bun.sleep(550)
    assert.equal(reads.length, quiet, "Unrelated quest refreshed an idle thread")
    mark = "b"
    running = true
    send("task", { ...task, run: { ...run, started: Date.now() } })
    await check("reused task thread resumed from idle", `document.querySelector('[data-thread-live]') && ${body}.includes('Progress b')`)
    assert(await page.eval(`${body}.includes('Earlier prompt')`))
    await capture("thread")
    running = false
    mark = "c"
    await page.eval("window.dispatchEvent(new Event('online'))")
    await check("reconnect retained history and showed final message", `!document.querySelector('[data-thread-live]') && ${body}.includes('Progress c') && ${body}.includes('Earlier prompt')`)
    await page.eval(`window.show('/agents/god/p/${started}')`)
    await page.waitFor(`${body}?.includes('Progress c') && !${body}.includes('Earlier prompt')`)
    running = true
    mark = "d"
    send("project", { ...project, god: { ...run, thread: "god", started: Date.now() } })
    await check("new God turn on an open earlier turn", `document.querySelector('[data-thread-live]') && ${body}.includes('Progress d')`)
    console.log("Thread request marks", reads)
    assert.deepEqual(failures, [])
    assert(reads.includes("a") && reads.includes("c"), "Resuming should use the current window mark")
  })
} finally {
  server.stop(true)
  site.close()
}
