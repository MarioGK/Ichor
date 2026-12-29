/**
 * Q103 task 11 on the real page: a real local Ichor with the record the old version saved, its real task step, and a browser.
 * The missing receipt must ask nobody, and its reason must be in the task's details.
 * HOLD_SHOTS=folder keeps the pictures. HOLD_OLD=1 only takes the pictures, for the version before.
 */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { findChromium, startBrowser, startIchor } from "../page.ts"

if (!findChromium()) {
  console.log("Skipped: Chromium is not installed.")
  process.exit(0)
}
const shots = process.env.HOLD_SHOTS, old = process.env.HOLD_OLD === "1"
if (shots) mkdirSync(shots, { recursive: true })
const now = Date.now(), min = (n: number) => now - n * 60_000
const model = "codex/gpt-6.3-astra:medium", branch = "ichor/q103-4-36gpu", server = "a37-f83e83", thread = "mcp:builder"
const missing = "Missing the exact failed turn and final clean checkout receipt."
const why = `Q103 task 11 repair protected. ${missing}`
const run = { server, thread, link: "", model, branch }
const docs = [
  { kind: "project", doc: { id: "demo", name: "Demo", url: "/nonexistent/demo.git", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model } } },
  { kind: "quest", doc: { id: "q103", n: 103, project: "demo", title: "Snooze questions until a time", goal: "Keep Snooze working",
    wish: "Let me snooze a question.", state: "working", round: 2, starts: 4, at: min(300), began: min(290), commit: "a".repeat(40),
    why, wait: { n: 1, key: "owner:other", cause: "owner", owner: true, at: min(60) }, waitSeq: 1,
    events: [{ at: min(300), what: "posted" }, { at: min(200), what: "begun", n: 11, server, model },
      { at: min(100), what: "again", n: 11, server, model, cause: "fault", why: "Missing dependency" },
      { at: min(60), what: "waits", cause: "owner", why }] } },
  { kind: "task", doc: { id: "t4", quest: "q103", n: 4, role: "builder", title: "Build Snooze", brief: "Build", after: [], state: "done",
    tries: 1, commit: "b".repeat(40), proved: "b".repeat(40), run: { ...run, started: min(280), ended: min(250) } } },
  { kind: "task", doc: { id: "t11", quest: "q103", n: 11, role: "repair", title: "Repair failing proof", brief: "Repair", after: [],
    state: "waiting", tries: 0, together: true, tested: true, run: { ...run, started: min(200), ended: min(100), seen: "eh32", seenCount: 2 },
    parked: { thread, branch }, providerRecovery: { attempts: 0, phase: "blocked", token: "t", server, branch, thread,
      started: min(200), retryAt: 1, why: missing + " Keep the refs and request a read-only ownership review." } } },
]
const ichor = await startIchor({ docs: docs as never, entry: "deploy/technical-hold-entry.ts" })
const browser = await startBrowser()
try {
  const kept = () => JSON.stringify(ichor.ts.get<Record<string, unknown>>("task", "t11"))
  const before = kept()
  if (!old) for (const end = Date.now() + 20_000; ichor.ts.get<any>("quest", "q103")?.wait?.owner; await Bun.sleep(100))
    assert.ok(Date.now() < end, "Ichor's own task step must withdraw the old question")
  else await Bun.sleep(4_000)
  const page = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark" })
  await page.goto(`${ichor.url}/open/${encodeURIComponent(ichor.key)}`)
  await page.waitFor(`document.querySelector(".app")`, "app", 20_000)
  const text = () => page.eval<string>("document.body.innerText")
  for (const [width, height, mobile] of [[360, 740, true], [390, 844, true], [1440, 900, false]] as const) {
    await page.setViewport({ width, height, mobile, theme: "dark" })
    for (const [name, hash] of [["inbox", "#inbox"], ["quest", "#w/demo/quest/q103"]] as const) {
      await page.eval(`location.hash = ${JSON.stringify(hash)}`)
      await page.waitFor(name === "inbox" ? `document.querySelector(".ib-page")` : `document.querySelector(".gq-summary")`, name, 15_000)
      await Bun.sleep(500)
      if (shots) await page.screenshot(`${shots}/${name}-${width}.png`)
      if (old) continue
      const seen = await text()
      assert.doesNotMatch(seen, /Review & retry|Needs you|your decision/i, `${name} ${width}`)
      if (name === "quest") assert.match(seen, /Task 11 is on hold with its saved work kept/)
      assert.ok(await page.eval("document.documentElement.scrollWidth <= innerWidth"), `${name} ${width} scrolls sideways`)
    }
    // The record: open whatever holds the task map, then the task.
    await page.eval(`document.querySelectorAll("details").forEach(d => { d.open = true })`)
    if (!await page.eval(`Boolean(document.querySelector('[data-task-id="t11"]'))`))
      await page.eval(`[...document.querySelectorAll('[data-tab]')].find(b => /team|task|part|plan|detail/i.test(b.dataset.tab + b.innerText))?.click()`)
    await page.waitFor(`document.querySelector('[data-task-id="t11"]')`, "task map", 10_000)
    await page.eval(`document.querySelector('[data-task-id="t11"]').click()`)
    await page.waitFor(`document.querySelector(".gq-hold-block")`, "hold record", 5_000)
    await page.eval(`document.querySelector(".gq-hold-block").scrollIntoView({ block: "center" })`)
    await Bun.sleep(400)
    if (shots) await page.screenshot(`${shots}/details-${width}.png`)
    if (old) continue
    const record = await page.eval<string>(`document.querySelector(".gq-hold-block").innerText`)
    assert.match(record, /technical hold/i)
    assert.match(record, /Missing the exact failed turn/)
    assert.match(record, /Missing receipt/)
    const card = await page.eval<string>(`document.querySelector(".gq-hold-block").parentElement.innerText`)
    assert.doesNotMatch(card, /project storage|Model provider issue|being tried again/)
    assert.ok(record.includes(branch))
    assert.ok(await page.eval("document.documentElement.scrollWidth <= innerWidth"), `details ${width} scrolls sideways`)
  }
  assert.equal(kept(), before, "the task, its claim and its refs stay as they were")
  console.log(old ? "Pictures of the version before." : "Q103 task 11 asks nobody at 360, 390 and 1440 px. Its record is in the task's details and its data is unchanged.")
} finally {
  await browser.close()
  await ichor.close()
}
