/** One loopback TerraScale per journey. Only the Ichor process restarts. */
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project } from "../src/types.ts"
import { lookKey, NEWS_KEY } from "../src/reply.ts"
import type { PolicyTerms, PolicyView } from "../src/policy-protocol.ts"
import type { AdminEvent } from "../src/web/admin-socket.ts"
import { fakeTs } from "./fake-ts.ts"
import { changeFallback, execute, stopSwitching } from "./god-admin-journey.ts"
import { copyWorkerSource } from "./notes.ts"
import { withPage, type Page } from "./page-kit.ts"
import { FAKE } from "./same.ts"

const project = "lagoon", email = "root@example.invalid"
const source = "codex/gpt-6.3-astra", target = "codex/gpt-6.3-neon"
const god = "codex/gpt-5"
const models = { god, leader: god, party: source, judge: god, helper: god }
const allowed = { party: [source, target] }
const fallback = "setting.god.models.fallback", sound = "setting.ichor.look.sound"
const mute = "Please mute the sounds on this phone"
const ask = "Can you make this workspace ask before it switches to a backup model?"
const review = "[data-admin-confirmation]", verified = '[data-admin-receipt][data-admin-status="verified"]'
const minute = 60_000
type Effect = "party" | "fallback"
type Mode = "automatic" | "manual-only" | "automation-paused"
type Event = { id: string; kind: string; nonce: string; token: string; state: PolicyView
  input: { change: unknown; cost: unknown; evidence: { observedAt: number; exhaustedSince: number } }
  outcome: { operationId: string; result: string } }

function proposal(effect: Effect) {
  const party = effect === "party"
  const terms: PolicyTerms & { recoveryMs: number } = {
    project, actions: [{ id: "setting.god.models." + effect, value: party ? target : "ask" }],
    conditions: [{ kind: "partyQuotaExhausted", sustainedMs: minute }],
    maxActions: 2, budget: { changes: 1, usdCents: 0 }, cooldownMs: minute, recoveryMs: minute, durationMs: 24 * 60 * minute,
  }
  if (party) terms.conditions.push({ kind: "replacementAvailable" })
  const text = "Draft a policy for this workspace, when Party quota is exhausted for 1 minute, " +
    (party ? "switch Party to " + target + " if available" : "set fallback to Ask me") +
    ", duration 24 hours, cooldown 1 minute, recovery 1 minute, max 2 actions, 1 change, no spending."
  const { project: _boundByServer, ...policyDraft } = terms
  return { terms, text, answer: { admin: { name: "ichor_execute", arguments: { policyDraft } } } }
}

// Loaded only in a copied tree, after main has opened the actual store and socket.
// The test clock is installed before imports because the ledger captures Date.now.
function instrument(src: string, effect: Effect) {
  const draft = proposal(effect)
  const replies = {
    [ask]: { admin: { name: "ichor_inspect", arguments: { id: fallback } } },
    [stopSwitching]: changeFallback, [mute]: execute(sound, false), [draft.text]: draft.answer,
  }
  renameSync(join(src, "t3.ts"), join(src, "t3-real.ts"))
  writeFileSync(join(src, "t3.ts"), FAKE)
  writeFileSync(join(src, "boot.ts"), `
    const realNow = Date.now
    globalThis.offset = Number(process.env.TEST_OFFSET)
    Date.now = () => realNow() + globalThis.offset
    await import("./main.ts")
  `)
  const main = join(src, "main.ts")
  const registration = readFileSync(main, "utf8").match(/const automaticJobs = (.+)/)?.[1]
  assert.ok(registration && /polic/i.test(registration), "Missing automatic policy job in main")
  const scheduler = join(src, "policies/scheduler.ts")
  const loop = readFileSync(scheduler, "utf8")
  // Replace only this loop's clock in the copy. Keep the shutdown signal in
  // the race, and leave every other user's timeout and the real scheduler intact.
  const clock = 'import { waitUpTo } from "../wait-up-to.ts"'
  assert.ok(loop.includes(clock), "Expected scheduler clock")
  writeFileSync(scheduler, loop.replace(clock,
    "const waitUpTo = (shutdown, ms) => Promise.race([shutdown, globalThis.journeySleep(ms)])"))
  appendFileSync(main, `
    {
      const { privateTable } = await import("./private-store.ts")
      const { godStep } = await import("./god.ts")
      const { limited } = await import("./models.ts")
      const { spyOn } = await import("bun:test")
      const catalog = await import("./catalog.ts")
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
      const methods = [], send = InMemoryTransport.prototype.send
      InMemoryTransport.prototype.send = function(frame, ...rest) {
        if (frame.method) methods.push(frame.method === "tools/call" ? frame.params.name : frame.method)
        return send.call(this, frame, ...rest)
      }
      const answers = ${JSON.stringify(replies)}
      globalThis.agent = async ({message}) => {
        const note = all("message").find(m => m.note === "open" && m.project === "lagoon")
        if (!note || !message.includes(note.text) || !Object.hasOwn(answers, note.text) ||
          message.includes(process.env.TS_KEY)) throw Error("Unexpected provider input")
        if (note.text.startsWith("Draft a policy") && (!note.ownerOnly || !message.includes("policyDraft")))
          throw Error("Missing private draft instructions")
        return JSON.stringify(answers[note.text])
      }
      const load = () => ({ at: Date.now(), online: true, cores: 8, freeGb: 24, totalGb: 32, diskGb: 100, load1: 0 })
      if (!automationPaused) {
        privateTable("gods_home_ready").set("beta-gods lagoon", { at: Date.now() })
        setInterval(() => {
          if (!all("message").some(m => m.note === "open")) return
          save("server", { id: "beta-gods", only: "gods", ssh: null, on: true, load: load() })
          void godStep(get("project", "lagoon"))
        }, 250)
      }
      // Both sides of a preview share a clock. A later wall-clock reading
      // can look like future evidence halfway through the same projection.
      spyOn(catalog, "modelList").mockImplementation((at = Date.now()) => ({
        at, servers: [{ id: "gamma", at, goodAt: at, ok: true, more: 0 }],
        models: ${JSON.stringify([source, target, god])}.map(key => ({
          key, name: key, maker: "Fixture", levels: [], star: false,
          servers: [{ id: "gamma", listed: true, can: true, levels: [] }],
        })),
      }))
      // Exercise the supplied clock even when the whole preview fits in one millisecond.
      const previewAt = 1_700_000_000_000
      const listing = catalog.modelList(previewAt)
      const gamma = listing.servers.find(server => server.id === "gamma")
      if (listing.at !== previewAt || gamma?.at !== previewAt || gamma.goodAt !== previewAt)
        throw Error("Fixture modelList must use the preview timestamp for listing, server and goodAt")
      const jobs = automationPaused ? [] : (${registration})
      const registered = jobs.filter(job => job === policyLoop)
      const { recordPartyQuota } = await import("./policies/quota.ts")
      const { policyTick } = await import("./policies/scheduler.ts")
      let slept = Promise.withResolvers(), wake
      globalThis.journeySleep = ms => {
        if (ms !== 15_000) throw Error("Unexpected policy interval " + ms)
        return new Promise(resolve => { wake = resolve; slept.resolve() })
      }
      if (registered.length) {
        void registered[0]()
        await slept.promise
      }
      process.on("message", async ({advance, exhausted, race}) => {
        try {
          globalThis.offset += advance
          if (exhausted !== undefined) {
            if (server.pendingWebSockets) throw Error("Page still connected")
            save("server", { id: "gamma", ssh: null, on: true, load: load() })
            const party = get("project", "lagoon").models.party
            if (exhausted) limited.set(party, Number(process.env.LIMIT_UNTIL))
            else limited.delete(party)
            recordPartyQuota("lagoon", party, exhausted, Date.now(),
              exhausted ? Number(process.env.LIMIT_UNTIL) : undefined)
            if (registered.length) {
              slept = Promise.withResolvers()
              wake()
              // Let the registered loop resume from Promise.race before a competing scan.
              if (race) {
                await Promise.resolve()
                await Promise.resolve()
                await policyTick()
              }
              await slept.promise
            } else await policyTick()
          }
          await settled()
          process.send({methods: methods.splice(0), jobs: registered.length})
        } catch (error) { process.send({error: error.message}) }
      })
      process.send({url: local, jobs: registered.length})
    }
  `)
}

type Report = { url?: string; jobs: number; methods?: string[]; error?: string }
export async function adminPolicyFixture(effect: Effect) {
  const root = mkdtempSync(join(tmpdir(), "ichor-policy-journey-"))
  const home = join(root, "ichor"), owner = crypto.randomUUID(), other = crypto.randomUUID()
  const ts = fakeTs({ apiKey: crypto.randomUUID() })
  const until = Date.now() + 72 * 60 * minute
  let offset = 0, url = ""
  let child: ReturnType<typeof Bun.spawn> | undefined
  let reply = Promise.withResolvers<Report>()
  async function stop() {
    if (!child) return
    child.kill()
    await child.exited
    child = undefined
  }
  async function close() {
    await stop()
    await ts.close()
    rmSync(root, { recursive: true, force: true })
  }
  async function response() {
    const timer = setTimeout(() => reply.reject(Error("Journey service timeout")), 30_000)
    const report = await Promise.race([reply.promise, child!.exited.then(() => { throw Error("Journey service exited") })])
      .finally(() => clearTimeout(timer))
    assert.ok(!report.error, report.error)
    return report
  }
  async function restart(mode: Mode = "automatic") {
    await stop()
    for (const flag of ["manual-only", "automation-paused"]) {
      if (flag === mode) writeFileSync(join(home, flag), "")
      else rmSync(join(home, flag), { force: true })
    }
    reply = Promise.withResolvers<Report>()
    child = Bun.spawn([process.execPath, "src/boot.ts"], {
      cwd: join(root, "tree"), stdout: "ignore", stderr: "inherit",
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ICHOR_HOME: home, T3CODE_HOME: join(root, "t3"),
        ICHOR_EMPTY: "1", ICHOR_OWNER: email, ICHOR_HOST: "127.0.0.1", ICHOR_PORT: "0",
        TEST_OFFSET: String(offset), LIMIT_UNTIL: String(until), ...ts.env },
      ipc(report) { reply.resolve(report as Report) },
    })
    const ready = await response()
    assert.equal(ready.jobs, mode === "automatic" ? 1 : 0)
    assert.ok(ready.url?.startsWith("http://127.0.0.1:"))
    url = ready.url!
  }
  async function step(advance = 0, exhausted?: boolean, race = false) {
    offset += advance
    reply = Promise.withResolvers<Report>()
    child!.send({ advance, exhausted, race })
    return (await response()).methods!
  }
  try {
    mkdirSync(home)
    instrument(copyWorkerSource(join(import.meta.dir, "../src"), root), effect)
    // Keep normal read acknowledgements from changing the account snapshot
    // while the fixture advances the service clock through quota episodes.
    ts.seed("user", { id: "root", name: "Owner", email, role: "owner", at: Date.now(),
      feast: until, looked: { [NEWS_KEY]: until, [lookKey(project)]: until } })
    for (const token of [owner, other]) ts.seedSession({ token, user: "root", email, via: "ts", until })
    ts.seed("todo", { id: "progress", project, text: "In progress", state: "open", by: "you",
      order: 1, at: Date.now(), changed: Date.now() })
    ts.seed("project", { id: project, name: "Lagoon", branch: "main", url: "https://example.invalid/lagoon.git",
      rule: "any", servers: [], push: "ask", fallback: "auto", models, allowed })
    await restart()
  } catch (error) { await close(); throw error }
  return { ts, owner, other, get url() { return url }, step, restart, close,
    saved: () => ts.get<Project>("project", project)!,
    events: (kind: string) => ts.privateRows<Event>("policy_events").filter(r => r.kind === kind),
  }
}
type Fixture = Awaited<ReturnType<typeof adminPolicyFixture>>

async function tap(page: Page, selector: string, text?: string) {
  const point = await page.waitFor<{x: number; y: number}>(`(async () => {
    const el = [...document.querySelectorAll('${selector}')].find(e => !e.disabled && e.offsetWidth &&
      (${JSON.stringify(text)} === undefined || e.innerText.trim() === ${JSON.stringify(text)}))
    if (!el || el.closest('.gk-sheet')?.getAnimations().length) return false
    // A synchronous hit test sees the new scroll offset before Chrome has
    // painted it for touch input. Leave reachable controls where they are.
    const initial = el.getBoundingClientRect()
    if (!el.contains(document.elementFromPoint(initial.left + initial.width/2, initial.top + initial.height/2)))
      el.scrollIntoView({block:'center', behavior:'instant'})
    const r = el.getBoundingClientRect(), x = r.left+r.width/2, y = r.top+r.height/2
    for (let i = 0; i < 4; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      const next = el.getBoundingClientRect()
      if (!el.isConnected || el.disabled || next.height < 44 ||
          next.left !== r.left || next.top !== r.top || next.width !== r.width || next.height !== r.height ||
          !el.contains(document.elementFromPoint(x,y))) return false
    }
    if (${JSON.stringify(text)} === "Confirm") {
      window.journeyConfirmed = false
      el.addEventListener('click', () => { window.journeyConfirmed = true }, {capture:true, once:true})
    }
    return {x,y}
  })()`, { label: text ?? selector })
  await page.tap(point)
  if (text === "Confirm") await page.waitFor("window.journeyConfirmed", { label: "Confirm received the touch" })
}
async function open(page: Page, selector: string) {
  await page.waitFor(`!!document.querySelector('${selector}, .gadm-trigger-btn')`)
  if (!await page.eval(`!!document.querySelector('${selector}')`)) await tap(page, ".gadm-trigger-btn")
  await page.waitFor(`!!document.querySelector('${selector}')`)
}
async function unobstructed(page: Page) {
  const check = `(() => {
    const title = document.querySelector('.gk-sheet-title'), close = document.querySelector('.gk-sheet-close')
    if (title?.innerText !== 'Private administration' || !close || close.offsetHeight < 44) return false
    return [title, close].every(el => {
      const r = el.getBoundingClientRect()
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
        [.2,.5,.8].every(t => el.contains(document.elementFromPoint(r.left + t*r.width, r.top + r.height/2)))
    }) && !document.querySelector('.gk-toast')
  })()`
  assert.ok(await page.eval(check), "Private receipt header at arrival")
  await Bun.sleep(350)
  assert.ok(await page.eval(check), "Private receipt header after 350 ms")
}

// A separate authenticated socket cannot see or undo a different device's receipt.
async function request(page: Page, command: object, expected: string, keep = false) {
  const requestId = crypto.randomUUID()
  const frame = JSON.stringify({ admin: { project, requestId, ...command } })
  return page.eval<AdminEvent>(`new Promise((resolve, reject) => {
    const ws = window.journeySocket ?? new WebSocket('ws://' + location.host + '/live')
    const timer = setTimeout(() => { ws.close(); reject(Error('Missing private reply')) }, 8000)
    const send = () => ws.send(${JSON.stringify(frame)})
    ws.onmessage = e => {
      const {admin} = JSON.parse(e.data)
      if (admin?.requestId !== '${requestId}' || admin.kind !== '${expected}') return
      clearTimeout(timer)
      if (${keep}) window.journeySocket = ws
      else { ws.close(); delete window.journeySocket }
      resolve(admin)
    }
    if (ws.readyState === 1) send()
    else ws.onopen = send
  })`)
}

async function phone(page: Page, f: Fixture, token = f.owner) {
  await page.setViewport({ width: 360, height: 700, mobile: true, touch: true, scale: 1 })
  await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
  await page.cdp("Network.setCookie", { name: "ichor", value: token, url: f.url, httpOnly: true })
  await page.goto(f.url + "/lagoon/chat")
  await page.waitFor("!!document.querySelector('form.say textarea') && !!document.querySelector('span.sr-only[role=status]')")
}

async function say(page: Page, text: string) {
  await page.waitFor("!!document.querySelector('form.say textarea') && !!document.querySelector('span.sr-only[role=status]')")
  await tap(page, "form.say textarea")
  await page.waitFor("document.activeElement === document.querySelector('form.say textarea')")
  await page.cdp("Input.insertText", { text })
  assert.equal(await page.eval("document.querySelector('form.say textarea').value"), text)
  await tap(page, "form.say button.send")
  await page.waitFor("document.querySelector('form.say textarea')?.value === ''")
}

async function undo(page: Page, f: Fixture, operationId: string) {
  await tap(page, `${verified}[data-admin-receipt="${operationId}"] button`, "Undo")
  await page.waitFor(`!!document.querySelector('${review}') || [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'Confirm Undo')`)
  if (!await page.eval(`!!document.querySelector('${review}')`)) await tap(page, "button", "Confirm Undo")
  await tap(page, review + " button", "Confirm")
  try {
    await page.waitFor(`!document.querySelector('${review}')`)
    const reversals = f.ts.privateRows<{ undoOf?: string; operationId: string }>("admin_intent").filter(r => r.undoOf === operationId)
    assert.equal(reversals.length, 1, "Expected one intent reversing the selected receipt")
    const restored = reversals[0]!.operationId
    assert.notEqual(restored, operationId)
    await page.waitFor(`!document.querySelector('${review}') && !!document.querySelector('${verified}[data-admin-receipt="${restored}"]')`)
  } catch (error) {
    console.error("Undo", await page.eval(`({
      clicked: window.journeyConfirmed, review: !!document.querySelector('${review}'),
      error: !!document.querySelector('.gadm-error'),
      statuses: [...document.querySelectorAll('[data-admin-receipt]')].map(el => el.dataset.adminStatus)
    })`), "intents", f.ts.privateRows("admin_intent").length,
      "receipts", f.ts.privateRows<{ phase: string }>("admin_receipt").map(r => r.phase))
    throw error
  }
}

async function interactive(page: Page, f: Fixture) {
  const chat = f.url + "/lagoon/chat"
  const selected = (value: string) => page.waitFor(`[...document.querySelectorAll('.st-choice')].some(group =>
    group.innerText.includes('Go on with another') && group.querySelector('input[value="${value}"]:checked'))`)
  await say(page, ask)
  await page.waitFor(`!!document.querySelector('[data-admin-progress="completed"]')`)
  assert.deepEqual(f.ts.privateRows("admin_intent"), [])
  assert.equal(f.saved().fallback, "auto")
  const reads = await f.step()
  assert.deepEqual(reads.filter(m => m.startsWith("ichor_")), ["ichor_inspect"])
  console.log("MCP read", reads)
  await page.reload()
  await say(page, stopSwitching)
  await page.waitFor(`!!document.querySelector('[data-admin-progress="completed"]')`)
  await open(page, review)
  assert.match(await page.eval<string>(`document.querySelector('${review}').innerText`), /Ask me/)
  await tap(page, review + " button", "Confirm")
  const id = await page.waitFor<string>(`!document.querySelector('${review}') && document.querySelector('${verified}')?.dataset.adminReceipt`).catch(async error => {
    console.error("Confirm", await page.eval(`({
      clicked: window.journeyConfirmed, review: !!document.querySelector('${review}'),
      error: !!document.querySelector('.gadm-error'),
      statuses: [...document.querySelectorAll('[data-admin-receipt]')].map(el => el.dataset.adminStatus)
    })`), "intents", f.ts.privateRows("admin_intent").length, "receipts", f.ts.privateRows("admin_receipt").length)
    throw error
  })
  await unobstructed(page)
  await tap(page, verified + " a", "View setting")
  await selected("ask")
  await page.reload()
  await selected("ask")
  await page.goto(chat)
  await open(page, verified)
  await undo(page, f, id)
  await unobstructed(page)
  await page.goto(f.url + "/lagoon/settings/models/fallback")
  await page.reload()
  await selected("auto")
  await page.goto(chat)
  await page.eval(`localStorage.setItem("effects", JSON.stringify({sound:true, offered:true, volume:70}))`)
  await page.reload()
  await page.eval(`(() => {
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function(data) {
      if (typeof data === 'string' && data.startsWith('{"admin":')) {
        const reply = JSON.parse(data).admin?.reply
        if (reply?.kind === 'ack' && reply.field === 'sound' && reply.value === false) window.mutedAck = true
      }
      return send.call(this, data)
    }
  })()`)
  await say(page, mute)
  await page.waitFor("window.mutedAck && JSON.parse(localStorage.effects).sound === false")
  await page.waitFor(`!!document.querySelector('[data-admin-progress="completed"]')`)
  const operationId = f.ts.privateRows<{operationId: string; items: {id: string}[]}>("admin_intent")
    .find(row => row.items[0]?.id === sound)?.operationId
  assert.ok(operationId)
  await open(page, verified + '[data-admin-receipt="' + operationId + '"]')
  await withPage(async second => {
    await phone(second, f, f.other)
    const history = await request(second, { kind: "history" }, "history")
    assert.ok(history.kind === "history" && history.history.length >= 2 && !JSON.stringify(history).includes(sound))
    const denied = await request(second, { kind: "undo", operationId }, "result")
    assert.ok(denied.kind === "result" && denied.result.status === "blocked")
  })
  assert.equal(await page.eval("JSON.parse(localStorage.effects).volume"), 70)
  const methods = await f.step()
  assert.ok(methods.includes("initialize"))
  assert.deepEqual(methods.filter(m => m.startsWith("ichor_")), ["ichor_execute", "ichor_execute"])
  console.log("MCP", methods, "originating device ack", operationId, "second session blocked")
  await page.goto(chat)
  await page.reload()
}

const panel = "/#w/lagoon/setup/routines/policies"
const button = (page: Page, name: string) => tap(page, ".pol-root button, .gk-sheet button", name)
const status = (page: Page, state: string) => page.waitFor(`!!document.querySelector('[data-policy-status="${state}"]')`)
async function authorize(page: Page, f: Fixture, effect: Effect) {
  const draft = proposal(effect)
  await say(page, draft.text)
  await page.waitFor(`!!document.querySelector('[data-admin-progress="completed"]')`, { timeout: 30_000 })
  const calls = await f.step()
  assert.deepEqual(calls.filter(m => m.startsWith("ichor_")), ["ichor_execute"])
  console.log("MCP draft", effect, calls)
  const rows = f.events("decision")
  assert.equal(rows.length, 1, "God must persist only the private draft")
  assert.deepEqual(rows[0]!.state.terms, draft.terms)
  assert.equal(rows[0]!.state.authorizedAt, null)
  await page.goto(f.url + panel)
  await status(page, "draft")
  await accept(page, f, effect)
}

async function accept(page: Page, f: Fixture, effect: Effect) {
  const draft = proposal(effect)
  await button(page, "Review terms")
  await page.waitFor("!!document.querySelector('.pol-ack input')")
  assert.ok(await page.eval(`document.querySelector('.pol-review-body').innerText.includes('${effect === "party" ? target : "Ask me"}')`))
  assert.equal(f.events("decision").at(-1)!.state.status, "reviewed")
  assert.ok(await page.eval(`[...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Authorize policy').disabled`))
  await page.eval("document.querySelector('.pol-ack input').click()")
  await button(page, "Authorize policy")
  await status(page, "active")
  const active = f.events("decision").at(-1)!.state
  assert.equal(active.status, "active")
  assert.deepEqual(active.review?.terms, draft.terms)
}

async function settings(f: Fixture, state: string, run: (page: Page) => Promise<void>) {
  await withPage(async page => {
    await phone(page, f)
    await page.goto(f.url + panel)
    await status(page, state)
    await run(page)
  })
}

async function observations(f: Fixture, exhausted: boolean) {
  for (let i = 0; i < 3; i++) await f.step(31_000, exhausted, i === 2)
}

async function autonomous(f: Fixture, effect: Effect) {
  const before = f.saved()
  const original = f.ts.privateRows("admin_intent").length
  const priorReceipts = f.ts.privateRows("admin_receipt").length
  const untouched = () => {
    assert.deepEqual(f.saved(), before)
    assert.equal(f.events("reserve").length, 0)
    assert.equal(f.ts.privateRows("admin_intent").length, original)
  }
  for (const mode of ["manual-only", "automation-paused"] as const) {
    await f.restart(mode)
    await observations(f, true)
    untouched()
  }
  await f.restart()
  await settings(f, "active", async page => {
    await button(page, "Pause")
    await status(page, "paused")
  })
  await observations(f, true)
  untouched()
  await settings(f, "paused", page => accept(page, f, effect))
  await f.step(proposal(effect).terms.durationMs + 1, true)
  await observations(f, true)
  untouched()
  await settings(f, "expired", page => accept(page, f, effect))

  await f.step(1000, true)
  await f.step(31_000, true)
  untouched()
  const episodes = () => f.ts.privateRows<{ slot: number; id: string | null }>("policy_episodes").sort((a, b) => a.slot - b.slot)
  assert.ok(episodes().at(-1)?.id)
  await observations(f, false)
  assert.equal(episodes().at(-1)?.id, null)
  untouched()
  await f.step(31_000, true)
  await f.step(31_000, true)
  untouched()
  const run = episodes().at(-1)?.id
  assert.ok(run)
  await f.step(31_000, true, true)
  const expected = effect === "party" ? { ...before, models: { ...models, party: target } } : { ...before, fallback: "ask" }
  assert.deepEqual(f.saved(), expected)
  const [reservation] = f.events("reserve"), [settlement] = f.events("settle")
  assert.ok(reservation && settlement)
  assert.deepEqual(reservation.input.change, proposal(effect).terms.actions[0])
  assert.deepEqual(reservation.input.cost, { changes: 1, usdCents: 0 })
  const evidence = reservation.input.evidence
  assert.ok(evidence.observedAt - evidence.exhaustedSince >= minute)
  assert.equal(settlement.token, reservation.nonce)
  assert.equal(settlement.outcome.result, "verified")
  const operationId = settlement.outcome.operationId
  const once = () => {
    assert.deepEqual(f.events("reserve"), [reservation])
    assert.deepEqual(f.events("settle"), [settlement])
    const intents = f.ts.privateRows<{source: string; operationId: string}>("admin_intent")
    assert.deepEqual(intents.filter(i => i.source === "policy").map(i => i.operationId), [operationId])
  }
  once()
  await f.restart()
  await observations(f, true)
  once()
  assert.equal(episodes().at(-1)?.id, run)
  assert.deepEqual(f.saved(), expected)
  await withPage(async page => {
    await phone(page, f)
    const history = await request(page, { kind: "history" }, "history")
    assert.ok(history.kind === "history")
    const receipt = history.history.find(r => r.operationId === operationId)
    assert.ok(receipt?.undo && receipt.status === "verified")
    assert.deepEqual(receipt.items.map(i => i.id), [proposal(effect).terms.actions[0]!.id])
    const item = receipt.items[0]!
    assert.equal(item.before, effect === "party" ? source : "auto")
    assert.equal(item.after, effect === "party" ? target : "ask")
    assert.ok(item.evidence.includes("confirmed-write-and-readback"))
    console.log(JSON.stringify({ effect, reservation: reservation.nonce, change: reservation.input.change,
      operationId, status: receipt.status, before: item.before, after: item.after, evidence: item.evidence }))
    // Hold a competing confirmation on a different live socket while the page wins.
    const competing = await request(page, { kind: "undo", operationId }, "result", true)
    assert.ok(competing.kind === "result" && competing.result.status === "confirmation" && competing.result.previewId)
    await open(page, verified + '[data-admin-receipt="' + operationId + '"]')
    await undo(page, f, operationId)
    await f.step()
    assert.deepEqual(f.saved(), before)
    const stale = await request(page, { kind: "confirm", previewId: competing.result.previewId }, "result")
    assert.ok(stale.kind === "result" && stale.result.status === "blocked")
  })
  await observations(f, false)
  await observations(f, true)
  once()
  assert.deepEqual(f.saved(), before)
  await settings(f, "active", async page => {
    assert.match(await page.eval<string>("document.querySelector('.pol-card').innerText"), /0 changes/)
    await button(page, "Revoke")
    await button(page, "Confirm revoke")
    await status(page, "revoked")
  })
  await f.restart()
  await observations(f, true)
  once()
  assert.deepEqual(f.saved(), before)
  assert.equal(f.ts.privateRows("admin_intent").length, original + 2)
  const receipts = f.ts.privateRows<{ phase: string }>("admin_receipt")
  assert.equal(receipts.length, priorReceipts + 2)
  assert.ok(receipts.every(r => r.phase === "verified"))
  const messages = JSON.stringify(f.ts.docs("message"))
  for (const secret of [f.owner, f.other, f.ts.apiKey, operationId, reservation.nonce, reservation.id])
    assert.ok(!messages.includes(secret), "Private data leaked into conversation")
  console.log(effect, "reservations", f.events("reserve").length, "settlements", f.events("settle").length,
    "verified receipts", receipts.length - priorReceipts, "quests", f.ts.docs("quest").length)
}

export async function runAdminPolicyJourney(effect: Effect) {
  const f = await adminPolicyFixture(effect)
  try {
    const users = f.ts.docs("user"), progress = f.ts.docs("todo")
    await withPage(async page => {
      await phone(page, f)
      if (effect === "party") await interactive(page, f)
      await authorize(page, f, effect)
    })
    await f.step()
    assert.deepEqual(f.saved().models, models)
    assert.deepEqual(f.saved().allowed, allowed)
    assert.equal(f.saved().fallback, "auto")
    assert.equal(f.saved().push, "ask")
    const ids = f.ts.privateRows<{ items: { id: string }[] }>("admin_intent").flatMap(r => r.items.map(i => i.id))
    assert.deepEqual(ids, effect === "party" ? [fallback, fallback, sound] : [])
    await autonomous(f, effect)
    assert.deepEqual(f.ts.docs("user"), users)
    assert.deepEqual(f.ts.docs("todo"), progress)
    for (const kind of ["quest", "task", "routine", "habit"]) assert.deepEqual(f.ts.docs(kind), [])
    assert.ok(f.ts.docs("server").every(s => !s.rented))
  } finally { await f.close() }
}
