import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { JourneyCase } from "./god-admin-cases.ts"
import type { Page } from "./page-kit.ts"

export const stopSwitching = "Stop switching models when I run out of quota"
export const execute = (id: string, value: unknown, target?: string) => ({
  admin: { name: "ichor_execute", arguments: { changes: [{ id, value, ...(target && { target }) }] } },
})
export const changeFallback = execute("setting.god.models.fallback", "ask")

// The empty page fixture runs no engine clock. Step only this God. The copied
// tree keeps the model replacement and test clock out of production bundles.
async function browserJourney(width: number, rows: readonly JourneyCase[] = []) {
  const driver = await import("./god-admin-browser-cases.ts")
  const fixture = driver.fixture(rows)
  const { actor, endpoint } = fixture
  const { startIchor, withPage } = await import("./page-kit.ts")
  const { copyWorkerSource } = await import("./notes.ts")
  const { FAKE } = await import("./same.ts")
  const root = mkdtempSync(join(tmpdir(), "ichor-god-journey-"))
  const workspace = "lagoon"
  const chat = "/lagoon/chat"
  const email = "root@example.invalid", token = crypto.randomUUID()
  const answers = rows.length ? rows.map(row => [row.text, { admin: { name: "ichor_execute", arguments: { changes: row.changes } } }])
    : [[stopSwitching, changeFallback]]
  const shots = join(homedir(), "ichor/shots", "god-admin-" + width)
  try {
    const src = copyWorkerSource(join(import.meta.dir, "../src"), root)
    renameSync(join(src, "t3.ts"), join(src, "t3-real.ts"))
    writeFileSync(join(src, "t3.ts"), FAKE)
    appendFileSync(join(src, "main.ts"), `
      const { privateTable: journeyTable } = await import("./private-store.ts")
      const { godStep: journeyStep } = await import("./god.ts")
      const { InMemoryTransport: JourneyTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
      const { appendFileSync: recordJourney } = await import("node:fs")
      const journeySend = JourneyTransport.prototype.send
      let journeyNote
      JourneyTransport.prototype.send = function(frame, ...rest) {
        if (frame.method === "tools/call" && frame.params.name === "ichor_execute")
          recordJourney(process.env.ICHOR_HOME + "/journey-execute", journeyNote + "\\n")
        return journeySend.call(this, frame, ...rest)
      }
      const journeyAnswers = new Map(${JSON.stringify(answers)})
      if (${!!endpoint}) {
        const { sha } = await import("./auth.ts")
        const { defaultPrefs } = await import("./push.ts")
        const endpoint = ${JSON.stringify(endpoint)}, id = sha(endpoint)
        journeyTable("push_devices").set(id, { id, endpoint, user: "${actor}", session: sha("${token}"),
          prefs: JSON.stringify({ v: 3, ...defaultPrefs(${actor === "root"}) }), tz: "UTC",
          at: Date.now(), v: 2, p256dh: "local", auth: "local" })
      }
      globalThis.agent = async ({ message }) => {
        const m = all("message").find(m => m.note === "open" && m.project === "lagoon")
        if (!m || !journeyAnswers.has(m.text) || !message.includes(m.text)) throw Error("Unexpected model input")
        journeyNote = m.id
        return JSON.stringify(journeyAnswers.get(m.text))
      }
      setInterval(() => {
        if (!all("message").some(m => m.note === "open")) return
        // Branch, repository and live address edits invalidate the copied home.
        // The isolated worker has no home keeper and must never clone a repository.
        journeyTable("gods_home_ready").set("beta-gods lagoon", { at: Date.now() })
        save("server", {id: "beta-gods", only: "gods", ssh: null, on: true,
          load: { online: true, at: Date.now(), cores: 8, freeGb: 24, totalGb: 32, diskGb: 100, load1: 0 }})
        void journeyStep(get("project", "lagoon"))
      }, 300)
    `)
    const app = await startIchor({ cwd: join(root, "tree"), env: { ICHOR_OWNER: email,
      ...(fixture.key === "setting.ichor.voice.words" && { SPEECH: JSON.stringify({ url: "http://127.0.0.1:1" }) }) },
      beforeStart: (home, ts) => {
        writeFileSync(join(home, "models.json"), JSON.stringify(fixture.catalog))
        ts.seedSession({ token, user: actor, email: actor + "@example.invalid", via: "ts", until: Date.now() + 900_000 })
      },
      docs: [
        { kind: "user", id: "root", doc: { name: "Owner", email, role: "owner", at: Date.now() } },
        { kind: "project", id: workspace, doc: { name: "Lagoon", branch: "main", url: "https://example.invalid/lagoon.git",
          rule: "any", servers: [], push: "ask", fallback: "auto", ...fixture.project } },
        ...fixture.docs,
      ] })
    try {
      return await withPage(async page => {
        await page.setViewport({ width, height: width === 360 ? 740 : width === 390 ? 844 : 960, touch: true, mobile: width < 500, scale: 1 })
        await page.cdp("Network.setCookie", { name: "ichor", value: token, url: app.url, httpOnly: true })
        if (rows.length) await driver.prepare(page, fixture)
        await page.goto(app.url + chat)
        const review = "[data-admin-confirmation]", verified = '[data-admin-receipt][data-admin-status="verified"]'
        const open = async (selector: string) => {
          await page.waitFor(`!!document.querySelector('${selector}, .gadm-trigger-btn')`)
          if (!await page.eval(`!!document.querySelector('${selector}')`)) await tap(page, ".gadm-trigger-btn")
          await page.waitFor(`!!document.querySelector('${selector}')`)
        }
        const shot = async (name: string) => {
          await page.waitFor(`[...document.querySelectorAll('.gk-sheet-backdrop, .gk-sheet')]
            .every(el => el.getAnimations().length === 0)`, { label: "Sheet finished opening" })
          assert.ok(await page.eval("document.documentElement.scrollWidth <= innerWidth"))
          const file = shots + "-" + name + ".png"
          await page.shot(file)
          console.log("Deterministic model, signed-in page", file)
        }
        if (rows.length) return driver.runRows(rows, { page, app, width, shot, tap, open, fixture })
        await page.waitFor("!!document.querySelector('form.say textarea') && !!document.querySelector('.gadm-trigger-btn, span.sr-only[role=status]')")
        await tap(page, "form.say textarea")
        await page.keys(stopSwitching)
        await tap(page, "form.say button.send")
        await open(review)
        await page.waitFor(`!!document.querySelector('[data-admin-progress="completed"]')`)
        const text = await page.eval<string>(`document.querySelector('${review}').innerText`)
        assert.match(text, /Go on with another/)
        assert.match(text, /Ask me/)
        assert.match(text, /Lagoon/)
        assert.doesNotMatch(text, /"saved"|"effective"|\blagoon\b|\bauto\b|"ask"/)
        assert.equal(await page.eval(`[...document.querySelectorAll('${review} a')].filter(a => a.innerText.trim() === 'View setting').length`), 1)
        await shot("confirm")
        await tap(page, review + " button", "Confirm")
        await page.waitFor(`!!document.querySelector('${verified}') && !document.querySelector('${review}')`)
        await shot("receipt")
        await reachable(page, verified + " button", "Undo")
        await tap(page, verified + " a", "View setting")
        const selected = (value: "ask" | "auto") => `[...document.querySelectorAll('.st-choice')].some(group =>
          group.innerText.includes('Go on with another') && group.querySelector('input[value="${value}"]:checked'))`
        await page.waitFor(selected("ask"))
        assert.equal(await page.eval("location.pathname"), "/lagoon/settings/models/fallback")
        await page.reload()
        await page.waitFor(selected("ask"))
        await shot("settings")
        await page.goto(app.url + chat)
        await page.reload()
        await open(verified)
        await shot("undo")
        await reachable(page, verified + " a", "View setting")
        await tap(page, verified + " button", "Undo")
        await page.waitFor(`!!document.querySelector('${review}') || [...document.querySelectorAll('button')].some(b => b.innerText.trim() === 'Confirm Undo')`)
        if (!await page.eval(`!!document.querySelector('${review}')`)) await tap(page, "button", "Confirm Undo")
        await page.waitFor(`!!document.querySelector('${review}')`)
        await tap(page, review + " button", "Confirm")
        await page.waitFor(`!document.querySelector('${review}') && !!document.querySelector('${verified}')`)
        await shot("restored")
        await page.goto(app.url + "/lagoon/settings/models/fallback")
        await page.reload()
        await page.waitFor(selected("auto"))
        await shot("restored-settings")
        assert.equal(app.ts.docs("quest").length, 0)
      })
    } finally { await app.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// Do not scroll the primary action into view. Require the real hit target to
// fit before the first tap, including while the sheet is open.
async function tap(page: Page, selector: string, label?: string) {
  await page.tap(await reachable(page, selector, label))
}

function reachable(page: Page, selector: string, label?: string) {
  return page.waitFor<{ x: number; y: number }>(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e =>
      !e.disabled && e.offsetWidth && (${JSON.stringify(label)} === undefined || e.innerText.trim() === ${JSON.stringify(label)}))
    if (!el || el.closest(".gk-sheet")?.getAnimations().length) return false
    const r = el.getBoundingClientRect(), x = r.left + r.width/2, y = r.top + r.height/2
    if (r.height < 44 || r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight ||
        !el.contains(document.elementFromPoint(x,y))) return false
    return { x, y }
  })()`, { label: "Reachable " + (label ?? selector) })
}

if (import.meta.main) {
  const { ownerCases, quietPair, writerCases } = await import("./god-admin-cases.ts")
  const only = process.argv.includes("--owner-only")
  const option = process.argv.find(arg => arg.startsWith("--width="))
  const widths = option ? [Number(option.slice(8))] : [360, 390, 1440]
  assert.equal(ownerCases.length, 12)
  const failures: string[] = []
  for (const width of widths) {
    assert.ok([360, 390, 1440].includes(width))
    async function check(rows: readonly JourneyCase[]) {
      try {
        failures.push(...(await browserJourney(width, rows) ?? []))
      } catch (error) {
        for (const row of rows) console.error(width, row.source, row.id, row.setup, "unproven", error)
        for (const id of rows.length ? rows.map(r => r.id) : ["fallback Undo"])
          failures.push(width + " " + id + " " + error)
      }
    }
    const before = failures.length
    await check(ownerCases)
    console.log(width, "owner verified and persisted", (12 - (failures.length - before)) + "/12")
    if (only) continue
    await check([quietPair])
    for (const row of writerCases) {
      if (!ownerCases.some(o => o.id === row.id && o.text === row.text && o.setup === row.setup)) await check([row])
    }
    await check([]) // Original fallback review, settings link, reconnect and Undo.
    console.log(width, writerCases.length, "writer rows attempted")
  }
  assert.deepEqual(failures, [], "Unproven Chrome journeys: " + failures.join("\n"))
}
