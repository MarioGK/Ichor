import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { AdminResult } from "../src/admin-protocol.ts"
import type { Docs, Tier } from "../src/types.ts"
import { defaults } from "../src/rent-sizes.ts"
import type { JourneyCase } from "./god-admin-cases.ts"
import type { IchorServer, Page } from "./page-kit.ts"

const astra = "codex/gpt-6.3-astra", opus = "claudeAgent/claude-opus-5-6"
const notifications = "setting.ichor.notifications."

// The twelve share one workspace. Every other setup starts with a fresh home,
// browser profile and session, including the member-only mention preference.
export function fixture(rows: readonly JourneyCase[]) {
  const at = Date.now(), key = rows[0]?.setup ?? ""
  const actor = key === notifications + "called" ? "member" : "root"
  const endpoint = key.startsWith(notifications) || key === "quiet-pair" ? "https://example.invalid/isolated" : ""
  const load = { online: true, at, cores: 8, freeGb: 24, totalGb: 32, diskGb: 100, load1: 0 }
  const docs: { kind: string; id: string; doc: Record<string, unknown> }[] = [
    { kind: "settings", id: "main", doc: { rent: defaults, stars: [astra] } },
    { kind: "server", id: "worker", doc: { ssh: null, on: true, load, quietThreads: { on: false, days: 7 } } },
    { kind: "server", id: "beta-gods", doc: { ssh: null, on: true, load, only: "gods" } },
  ]
  if (actor === "member") docs.push({ kind: "user", id: actor, doc: {
    name: "Member", role: "guest", email: "member@example.invalid", at,
  } })
  const quest = key.startsWith("move.") || key.startsWith("order.quest.model.")
  if (quest) {
    const state: Record<string, object> = {
      "move.pause": { state: "asking" },
      "move.resume": { state: "paused", before: "asking" },
      "move.again": { state: "stopped" },
      "move.first": { state: "posted" },
      "move.anyway": { state: "posted" },
      "move.model": { wants: { tier: "party", model: "waiting", models: [] } },
      "move.later": { state: "delivered", findings: [{ n: 1, open: true, rounds: [1], weight: "later", text: "Check labels" }] },
    }
    docs.push({ kind: "quest", id: "local", doc: { project: "lagoon", n: 1, by: actor, title: "Pier",
      goal: "Isolated", round: 1, at, state: "working", ...state[key] } })
  }
  const routine = { on: false, tz: "UTC", when: { days: [1], at: "09:00" } }
  if (key === "order.schedule") docs.push({ kind: "schedule", id: "memory", doc: { ...routine, from: at } })
  if (key === "order.habit") docs.push({ kind: "habit", id: "weekly", doc: {
    ...routine, project: "lagoon", text: "Review", by: actor, at,
  } })
  const project = {
    models: { god: astra, party: astra, judge: astra, leader: astra, helper: astra },
    care: true, members: actor === "member" ? [actor] : [],
    ...(rows.length === 12 && { name: "Private", url: "https://example.invalid/private.git",
      allowed: { party: [astra, opus], judge: [astra, opus] } }),
    ...(key === "setting.god.servers.rule" && { servers: ["worker"] }),
  }
  // Disabling Worker must leave the model routes available on another worker.
  const route = key === "setting.ichor.servers.use" ? "delta" : "worker"
  if (route === "delta") docs.push({ kind: "server", id: route, doc: { ssh: null, on: true, load } })
  const catalog = { v: 1, servers: ["beta-gods", route].map(id => ({
    id, at, goodAt: at, ok: true, more: 0,
    providers: [astra, opus].map(key => {
      const driver = key.split("/")[0]!
      return { id: driver, driver, canRun: true, more: 0, models: [{
        key, id: key.slice(driver.length + 1), name: key, maker: driver, levels: [], favorite: false,
      }] }
    }),
  })) }
  return { docs, project, catalog, actor, endpoint, quest, key }
}

type Fixture = ReturnType<typeof fixture>
type Driver = {
  page: Page
  app: IchorServer
  width: number
  fixture: Fixture
  open: (selector: string) => Promise<void>
  tap: (page: Page, selector: string, label?: string) => Promise<void>
  shot: (name: string) => Promise<void>
}

export async function prepare(page: Page, f: Fixture) {
  if (f.key === "control.effects.anyway") await page.cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  })
  // Observe only incoming private results. Leave the socket, device handler,
  // acknowledgements and authenticated push status/preferences HTTP routes real.
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
    if (!sessionStorage.journeySeeded) {
      localStorage.device = JSON.stringify({enter:"send",read:"large"})
      localStorage.effects = JSON.stringify({sound:true,offered:true,volume:63,strength:"strong",anyway:false})
      localStorage.setItem("ichor.voice.speed","1")
      sessionStorage.journeySeeded = "yes"
    }
    window.journeyResults = []
    window.journeyHistory = null
    window.journeyDevice = []
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args)
        this.addEventListener("message", e => {
          if (typeof e.data !== "string" || !e.data.startsWith('{"admin')) return
          const {admin,adminDevice} = JSON.parse(e.data)
          if (admin?.kind === "history") journeyHistory = admin.history.map(r => r.operationId)
          if (admin?.kind === "result") journeyResults.push(admin)
          if (adminDevice?.kind === "apply") journeyDevice.push(adminDevice.field)
        })
      }
    }
    if (${!!f.endpoint}) {
      const reg = {active:true,pushManager:{getSubscription:async()=>({endpoint:${JSON.stringify(f.endpoint)}})}}
      Object.defineProperty(Notification,"permission",{get:()=>"granted"})
      Notification.requestPermission = () => { throw Error("Unexpected permission prompt") }
      navigator.serviceWorker.register = navigator.serviceWorker.getRegistration = async () => reg
    }
  ` })
}

function read<K extends keyof Docs>(app: IchorServer, kind: K, id: string) {
  const doc = app.ts.docs<Docs[K]>(kind).find(d => d.id === id)
  assert.ok(doc, "Missing saved " + kind + " " + id)
  return doc
}

async function saved({ page, app, fixture: f }: Driver, row: JourneyCase): Promise<unknown> {
  const { id } = row
  const field = id.split(".").at(-1)!
  if (f.endpoint) {
    const prefs = await page.eval<Record<string, unknown>>(`(async () => {
      const res = await fetch("/push/status", { method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({endpoint:${JSON.stringify(f.endpoint)}, user:"${f.actor}", readOnly:true}) })
      const data = await res.json()
      if (!res.ok || !data.subscribed || !data.prefs) throw Error("No saved subscription")
      return data.prefs
    })()`)
    return id === "quiet-pair" ? { from: prefs.from, to: prefs.to } : prefs[field]
  }
  if (row.origin === "device") {
    if (field === "speed") return page.eval('Number(localStorage.getItem("ichor.voice.speed"))')
    const key = field === "enter" || field === "read" ? "device" : "effects"
    return page.eval(`JSON.parse(localStorage.${key})[${JSON.stringify(field)}]`)
  }
  const p = read(app, "project", "lagoon")
  switch (id) {
    case "setting.god.general.name": return p.name
    case "setting.god.general.url": return p.url
    case "setting.god.general.branch": return p.branch
    case "setting.god.general.repos": return p.repos
    case "setting.god.live.site": return p.live
    case "setting.god.routines.night": return p.care
    case "setting.god.models.fallback": return p.fallback
    case "setting.god.models.sets": return p.models
    case "setting.god.models.voiceDelivery": return p.voiceDelivery?.[astra]
    case "order.model.star": return read(app, "settings", "main").stars
    case "setting.ichor.voice.words": return read(app, "settings", "main").words ?? []
    case "setting.god.servers.rule": return p.rule
    case "setting.god.servers.servers": return p.servers
    case "setting.ichor.servers.use": return read(app, "server", "worker").on
    case "order.server.quiet": return read(app, "server", "worker").quietThreads
    case "order.inbox.priority": return read(app, "user", f.actor).inboxPriority?.lagoon
    case "order.schedule": return { on: read(app, "schedule", "memory").on }
    case "order.habit": return { on: read(app, "habit", "weekly").on }
  }
  const tier = field as Tier
  if (id.startsWith("setting.god.models.")) return p.models[tier]
  if (id.includes(".allowed.")) return p.allowed?.[tier]
  const q = read(app, "quest", "local")
  if (id.startsWith("order.quest.model.")) return q.own?.[tier]
  switch (id) {
    case "move.pause": case "move.resume": return q.state
    case "move.again": return { admitted: ["posted", "planning"].includes(q.state) && !q.outcomeId }
    case "move.first": return !!q.first
    case "move.anyway": return q.anyway
    case "move.model": return !q.wants && q.instead?.party
    case "move.later": return { linked: !!q.laterQuest && q.findings?.[0]?.quest === q.laterQuest &&
      app.ts.docs<Docs["quest"]>("quest").some(other => other.project === q.project && other.id !== q.id && other.n === q.laterQuest) }
    default: assert.fail("No browser readback for " + id)
  }
}

const ready = "!!document.querySelector('form.say textarea')"
async function submit(d: Driver, row: JourneyCase) {
  const { page, fixture: f, app, open, tap, shot } = d
  const before = await saved(d, row)
  assert.notDeepEqual(before, row.expected, "Fixture already has the requested value")
  if (row.id.endsWith(".volume") || row.id.endsWith(".sound"))
    assert.equal(await page.eval("JSON.parse(localStorage.effects).sound"), true)
  if (row.id.endsWith(".volume")) assert.equal(before, 63)
  if (row.id === "quiet-pair") assert.deepEqual(before, { from: "22:00", to: "07:00" })
  await tap(page, "form.say textarea")
  await page.waitFor("document.activeElement === document.querySelector('form.say textarea')")
  // Per-character virtual key codes turn "." into Delete and "#" into End.
  // Replace any unsent fixture draft left by a failed case after reload.
  await page.eval("document.activeElement.select()")
  await page.cdp("Input.insertText", { text: row.text })
  assert.equal(await page.eval("document.querySelector('form.say textarea').value"), row.text)
  await tap(page, "form.say button.send")
  await page.waitFor("document.querySelector('form.say textarea')?.value === ''")
  const result = async (index: number) => {
    const event = await page.waitFor<{ actorId: string; project: string; result: AdminResult }>(
      `journeyResults[${index}]`, { label: "private result for " + row.id })
    assert.equal(event.actorId, f.actor)
    assert.equal(event.project, "lagoon")
    const r = event.result
    assert.ok(["confirmation", "verified"].includes(r.status), r.status + " " + r.reason)
    assert.deepEqual(r.items.map(i => i.id), row.changes.map(x => x.id))
    return r
  }
  let r = await result(0)
  if (r.status === "confirmation") {
    assert.ok(r.previewId)
    const review = `[data-admin-confirmation="${r.previewId}"]`
    await open(review)
    await page.waitFor(`!!document.querySelector('[data-admin-progress="completed"]')`)
    assert.deepEqual(await saved(d, row), before, "Changed before Confirm")
    if (row.id === "setting.ichor.voice.words")
      assert.ok(await page.eval(`document.querySelector('${review}').innerText.includes(${JSON.stringify(row.changes[0]!.value)})`), "Missing exact spelling")
    await shot(row.id + "-review")
    await tap(page, review + " button", "Confirm")
    r = await result(1)
  } else {
    assert.ok(row.origin === "device" || ["order.inbox.priority", "order.model.star"].includes(row.id),
      "Missing consequential review")
  }
  assert.equal(r.status, "verified", r.reason)
  assert.ok(r.operationId && r.items.every(i => i.status === "verified"))
  const receipt = `[data-admin-receipt="${r.operationId}"][data-admin-status="verified"]`
  await open(receipt)
  await page.waitFor(`!document.querySelector('[data-admin-confirmation]')`)
  await shot(row.id + "-receipt")
  assert.ok(await page.eval(`(() => {
    const el = document.querySelector('${receipt}'), box = el.getBoundingClientRect()
    return box.width > 0 && box.left >= 0 && box.right <= innerWidth && box.top < innerHeight &&
      box.bottom > 0 && el.scrollWidth <= el.clientWidth + 1
  })()`), "Receipt clipped")
  if (row.origin === "device") {
    const field = row.id === "quiet-pair" ? "quietHours" : row.id.split(".").at(-1)
    assert.deepEqual(await page.eval("journeyDevice"), [field], "Expected one originating-device apply")
  }
  const intents = app.ts.privateRows("admin_intent").filter(i => i.operationId === r.operationId)
  assert.equal(intents.length, 1)
  assert.equal(intents[0]!.actor, f.actor)
  assert.equal(intents[0]!.workspace, "lagoon")
  assert.equal(intents[0]!.source, "god")
  const notes = app.ts.docs<Docs["message"]>("message")
  const submitted = notes.filter(m => m.by === f.actor && m.text === row.text)
  assert.equal(submitted.length, 1)
  const calls = readFileSync(app.home + "/journey-execute", "utf8").split("\n")
  assert.equal(calls.filter(id => id === submitted[0]!.id).length, 1, "Expected one MCP execution for this message")
  const messages = JSON.stringify(notes)
  assert.ok(!messages.includes(r.operationId) && !messages.includes(row.changes[0]!.id), "Private receipt leaked into chat")
  return r.operationId
}

export async function runRows(rows: readonly JourneyCase[], d: Driver) {
  const { page, app, width, fixture: f } = d
  const failures: string[] = []
  const persisted: JourneyCase[] = []
  for (const row of rows) {
    const label = [width, row.source, row.id, row.setup, row.text].join(" ")
    let problem: unknown
    let operation: string | undefined
    try {
      await page.waitFor(ready)
      if (f.actor === "root") await page.waitFor("journeyHistory", { label: "signed-in administration channel" })
      operation = await submit(d, row)
    } catch (error) {
      problem = error
      await d.shot(row.id + "-failure").catch(() => {})
    }
    try {
      // Reload even after a refusal. Never count a correct field without its
      // own verified receipt, or a verified receipt without the saved field.
      await page.reload()
      await page.waitFor(ready)
      const value = await saved(d, row)
      console.log(label, "after reload", JSON.stringify(value))
      assert.deepEqual(value, row.expected)
      persisted.push(row)
      if (row.id.endsWith(".volume")) assert.equal(await page.eval("JSON.parse(localStorage.effects).sound"), true)
      assert.equal(app.ts.docs("quest").length, row.id === "move.later" ? 2 : Number(f.quest), "Unexpected quest count")
      assert.ok(await page.eval("document.documentElement.scrollWidth <= innerWidth"))
      if (operation) {
        const history = await page.waitFor<string[]>("journeyHistory", { label: "private history after reconnect" })
        assert.equal(history.includes(operation), row.origin === "server", "Wrong receipt scope after reload")
        if (row.id === "setting.ichor.voice.words") {
          await page.goto(app.url + "/settings/voice")
          await page.waitFor(`[...document.querySelectorAll(".voice-word-row b")].some(b => b.textContent === ${JSON.stringify(row.changes[0]!.value)})`)
          await d.shot(row.id + "-settings")
        }
      }
    } catch (error) {
      problem = problem ?? error
    }
    if (problem) {
      const detail = f.actor === "member" ? " (member needs private device scope, shared chat cannot grant it)" : ""
      console.error(label, "UNPROVEN" + detail, problem)
      failures.push(label + detail + " " + problem)
    } else console.log(label, "verified and persisted")
  }
  // A later edit (especially mute or workspace rename) must not erase a
  // previously saved value. Check again in the final reloaded page.
  if (rows.length > 1) {
    let retained = 0
    for (const row of persisted) {
      try {
        assert.deepEqual(await saved(d, row), row.expected)
        retained++
      } catch (error) {
        console.error(width, row.id, "lost after later changes", error)
        if (!failures.some(line => line.includes(" " + row.id + " "))) failures.push(width + " " + row.id + " " + error)
      }
    }
    console.log(width, "owner persisted after reload", retained + "/" + rows.length, "quests", app.ts.docs("quest").length)
  }
  return failures
}
