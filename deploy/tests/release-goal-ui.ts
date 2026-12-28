// Reconciled deploy/tests/release-goal-ui.ts and the receipt/session setup in
// deploy/tests/release-goals.ts from 6133702788deed3468c605794d968998ba4b2ee20853f4605ccbc228346ef24d
// against 31f0be2f51dbc56eb090979cb70bae2e7c37435f044931963177d525a39d8946.
// The quest renders real route responses. Only transport timing and failure are injected.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { Quest, User } from "../../src/types.ts"
import type { GoalView } from "../../src/release-metrics.ts"
import type { PageHandle } from "../phone.ts"

const root = resolve(import.meta.dir, "../..")
assert.match(readFileSync(join(root, "src/main.ts"), "utf8"), /\/release-goal\/:id/,
  "A quest must expose GET and POST /release-goal/:id before an owner can measure a release")
const { isPage } = await import("../../src/address.ts")
assert.equal(isPage("/release-goal/q1"), false, "Release goal requests must bypass the app shell")

const home = mkdtempSync(join(tmpdir(), "ichor-release-ui-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_OWNER: "owner@example.invalid", ICHOR_DEV: "1" })
for (const key of ["ICHOR_ORIGIN", "TS_KEY", "TS_KEY_FILE", "TS_OAUTH", "TS_OAUTH_FILE"]) delete process.env[key]
const shots = join(process.env.SHOTS || join(homedir(), "ichor", "shots"), "release-goal")
const metric = "working-ms"
const label = "Shorter working time for comparable delivered quests"
const options = [{ id: metric, label, unit: "ms" as const }]
const week = 7 * 86400000
// A virtual UTC timeline, independent of wall time and the browser's time zone.
const end = Date.UTC(new Date().getUTCFullYear(), 0, 14), due = end + week
const date = (ms: number) => new Date(ms).toLocaleDateString("en-GB", {
  timeZone: "UTC", year: "numeric", month: "short", day: "numeric",
}) + " UTC"
const range = (from: number, to: number) => date(from).split(" ").slice(0, 2).join(" ") + " – " + date(to)
let now = end - 1
const before = [510, 490, 480, 500, 530, 470, 520]
const cases = [
  ["improved", [210, 190, 180, 200, 230, 170, 220], 200, /improved/i],
  ["worse", [810, 790, 780, 800, 830, 770, 820], 800, /worse/i],
  ["inconclusive", [430, 440, 450, 460, 470, 480, 490], 460, /inconclusive/i],
  ["low-sample", [200, 250], 225, /low sample|too few/i],
  ["missing", [], null, /missing|no data/i],
] as const
type Payload = { options: typeof options, goal: GoalView | null, canAttach: boolean }
const card = 'document.querySelector("[data-release-goal]")'
const choice = card + '?.querySelector("input[type=checkbox][name=metric]")'
const submit = card + '?.querySelector("button[type=submit]")'

async function run() {
  const { save, get, savePeople } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { session, sha, token } = await import("../../src/auth.ts")
  const { recordEtaReceipt, etaReceipts } = await import("../../src/eta-release.ts")
  const { historyMetrics, makeReleaseGoals } = await import("../../src/release-goals.ts")
  const { releaseGoalRoute } = await import("../../src/release-goal-route.ts")
  const { serveModule, findChromium } = await import("../page-kit.ts")
  const { findWebKit } = await import("../phone-webkit.ts")
  const { ChromiumBrowser, WebKitBrowser } = await import("../phone.ts")
  const chrome = findChromium(), wk = findWebKit()
  assert.ok(chrome, "Chromium required for release goal proof")
  assert.ok(wk.bin, "WebKit required for release goal proof: " + wk.why)
  mkdirSync(shots, { recursive: true })

  const sessions = privateTable("sessions")
  const rows = privateTable("release_goals")
  const open = () => makeReleaseGoals(historyMetrics, undefined, () => now)
  let goals = open()
  function restart() {
    // Local-only store has no TerraScale connection. Rehydrate the private
    // checkpoints in a different order before opening a fresh scheduler.
    const snapshot = structuredClone(rows.entries())
    rows.clear()
    for (const [key, row] of snapshot.reverse()) rows.set(key, row)
    goals = open()
  }
  function account(id: string, role: User["role"]) {
    const email = id + "@example.invalid"
    const user = save("user", { id, name: id, email, role, at: now })
    const cookie = token(), hash = sha(cookie)
    sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 3600000 })
    return { user, cookie, hash }
  }
  function quest(project: string, n: number, at: number) {
    const id = project + "-" + n
    const q = save("quest", { id, project, n, at, title: "Check delivery time", goal: "Shorten working time",
      round: 1, state: "working", by: "owner" })
    save("task", { id: "task-" + id, quest: id, title: "Compare times", n: 1, after: [], tries: 1,
      brief: "Check timing", done_means: "Times checked", state: "done" })
    return q
  }
  async function deliver(q: Quest, ended: number) {
    const done = save("quest", { ...q, state: "delivered", ended, commit: sha(q.id),
      events: [{ what: "posted", at: q.at }, { what: "delivered", at: ended }] })
    await recordEtaReceipt(done, "live")
    assert.deepEqual(etaReceipts(q.id), [{ quest: q.id, at: ended, ref: done.commit, kind: "live" }])
    return done
  }
  async function history(project: string, from: number, values: readonly number[]) {
    for (const [i, duration] of values.entries()) {
      const at = from + i * 60000
      await deliver(quest(project, (from === end ? 20 : 10) + i, at - duration), at)
    }
  }

  const entry = join(home, "quest.tsx")
  const css = ["design/tokens", "style", "now", "effects", "game/kit", "game/golive", "game/fight",
    "game/quest", "game/quest/attribution", "game/quest/deadline"].map(name =>
      readFileSync(join(root, "src/web", name + ".css"), "utf8")).join("\n")
  writeFileSync(entry, `
    import { createRoot } from "react-dom/client"
    import { QuestPageView } from "${root}/src/web/game/quest.tsx"
    const root = createRoot(document.getElementById("app"))
    document.head.appendChild(document.createElement("style")).textContent = ${JSON.stringify(css)}
    window.showQuest = props => {
      Date.now = () => props.now
      root.render(<div style={{display:"flex", height:"100dvh"}}>
        <QuestPageView {...props} leaders={[]} users={[]} media={[]} tell={() => true}
          backTo="#/" backLabel="Board" backShort="Board" />
      </div>)
    }
    const send = window.fetch.bind(window)
    window.calls = []
    window.fetch = async (url, init) => {
      if (!String(url).startsWith("/release-goal/")) return send(url, init)
      const method = init?.method || "GET"
      if (method === "POST" && window.failOnce) {
        window.failOnce = false
        throw new TypeError("Offline")
      }
      const delay = window.delay === method
      if (delay) window.delay = null
      const response = await send(url, init)
      const body = await response.clone().json()
      window.calls.push({url, method, status:response.status, body, sent:init?.body})
      if (delay) {
        await new Promise(resolve => window.release = resolve)
        window.release = null
      }
      return response
    }
  `)
  const server = await serveModule({ entry, async fetch(req, url) {
    if (!url.pathname.startsWith("/release-goal/")) return
    if (req.method === "POST" && req.headers.get("origin") !== url.origin) return new Response(null, { status: 403 })
    const actor = session(req)
    if (!actor) return Response.json({ error: "Sign in first." }, { status: 401 })
    return releaseGoalRoute(req, decodeURIComponent(url.pathname.slice("/release-goal/".length)), actor, () => false, goals)
  } })

  async function journey(page: PageHandle, width: number, height: number, pressSpace: () => Promise<void>) {
    const tag = page.engine + "-" + width
    const mobile = width < 500
    rows.clear()
    now = end - 1
    goals = open()
    const owner = account("owner", "owner"), local = account("local", "guest"), member = account("member", "guest")
    const targets: Quest[] = []
    for (const [name] of cases) {
      const id = tag + "-" + name
      save("project", { id, name: "Workshop", url: "https://example.invalid/example.git", branch: "main",
        rule: "any", push: "ask", members: ["local", "member"], servers: [],
        models: { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" } })
      savePeople(id, ["local", "member"], [], ["local"], 0)
      targets.push(quest(id, 1, end - 1000))
      await history(id, end - week, before)
    }
    await page.setViewport(width, height, "dark", mobile, mobile)
    const login = (actor: typeof owner) => page.setCookie("ichor", actor.cookie, server.url)
    await login(owner)
    await page.navigate(server.url + "/")
    const { eval: read, waitFor } = page
    await waitFor("typeof window.showQuest === 'function'", tag + " quest entry")
    assert.deepEqual(await read("[innerWidth,innerHeight]"), [width, height])
    console.log(tag, { width, height, mobile })
    let epoch = 0
    async function show(q: Quest, connected = true, me = owner.user, guest = false) {
      const props = { q, me, guest, connected, now, reconnectKey: epoch,
        project: get("project", q.project), tasks: [get("task", "task-" + q.id)] }
      await read(`window.showQuest(${JSON.stringify(props)})`)
      await waitFor(`document.querySelector('.gq-page[data-quest="${q.id}"][data-state="${q.state}"]')`, tag + " " + q.id)
    }
    const count = () => read<number>("calls.length")
    async function response(index: number, q: Quest, method = "GET") {
      await waitFor(`calls.length > ${index}`, tag + " " + method + " " + q.id)
      const call = await read(`calls[${index}]`)
      assert.equal(call.method, method)
      assert.equal(call.url, "/release-goal/" + q.id)
      assert.equal(call.status, 200)
      if (method === "POST") assert.deepEqual(JSON.parse(call.sent), { metric })
      const payload: Payload = call.body
      assert.deepEqual(payload.options, options)
      assert.equal(payload.canAttach, payload.goal === null)
      assert.deepEqual(payload, goals.view(q.id, { id: owner.user.id, owner: true, session: owner.hash }))
      return payload.goal
    }
    async function capture(name: string) {
      await read(`${card}.scrollIntoView({block:"center",behavior:"instant"})`)
      const faults = await read(`(() => {
        const card = ${card}, errors = []
        for (const el of [document.documentElement, document.querySelector(".gq-scroll"), card, ...card.querySelectorAll("*")]) {
          const r = el.getBoundingClientRect()
          if (!r.width || !r.height) continue
          if (el.clientWidth && el.scrollWidth > el.clientWidth + 1 && !el.matches("select,option"))
            errors.push("overflow " + el.className)
          if (el.matches("p,h3,button,select,input,label") && (r.left < -1 || r.right > innerWidth+1 || el.scrollHeight > el.clientHeight+1))
            errors.push("clipped " + el.outerHTML.slice(0,80))
          if (!el.matches("button,select,input")) continue
          if (r.height < 44 || r.width < 44 || r.top < 0 || r.bottom > innerHeight ||
              !el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) errors.push("target " + el.tagName)
          if (el.matches("select,input") && parseFloat(getComputedStyle(el).fontSize)<16) errors.push("small input")
        }
        return errors
      })()`)
      assert.deepEqual(faults, [], tag + " " + name + " " + JSON.stringify(faults))
      const picture = page.picture ?? page.screenshot
      assert.ok(picture)
      const path = join(shots, tag + "-" + name + ".png")
      writeFileSync(path, await picture())
      console.log(path, await read(card + ".innerText"))
    }
    async function visible(goal: GoalView, wording: RegExp, scene: string = goal.verdict) {
      await waitFor(`${card}?.dataset.verdict === "${goal.verdict}"`, tag + " " + goal.verdict)
      const text = (await read<string>(card + ".innerText")).replace(/\s+/g, " ")
      assert.match(text, wording)
      assert.ok(text.includes(label), text)
      assert.doesNotMatch(text, /\bjudge\b|caused by|because of this release/i)
      if (goal.dueAt !== undefined) assert.ok(text.includes(date(goal.dueAt)), text)
      if (goal.deliveredAt !== undefined) assert.ok(text.includes(date(goal.deliveredAt)), text)
      const windows = await read<string[]>(`[...${card}.querySelectorAll(".rg-window")].map(el => el.innerText.replace(/\\s+/g," ").trim())`)
      const expected: string[] = []
      for (const [title, sample] of [
        ["Before delivery", goal.baseline],
        ["After delivery", goal.outcome],
      ] as const) {
        if (!sample) continue
        const value = sample.value === null ? "No value" : sample.value + " ms"
        expected.push([title, value, range(sample.from, sample.to), sample.n + " samples"].join(" "))
      }
      assert.deepEqual(windows.map(s => s.toLowerCase()), expected.map(s => s.toLowerCase()))
      await capture(scene)
    }

    async function attach(q: Quest, active: boolean) {
      const index = await count()
      await show(q)
      assert.equal(await response(index, q), null)
      await waitFor(choice, tag + " approved measure")
      assert.equal(await read(choice + ".labels[0].innerText"), label)
      assert.equal(await read(choice + ".value"), metric)
      assert.equal(await read(choice + ".checked"), false)
      assert.equal(await read(submit + ".disabled"), true)
      await read(choice + ".focus()")
      assert.equal(await read(`document.activeElement === ${choice} && ${choice}.tabIndex >= 0`), true)
      await pressSpace()
      await waitFor(choice + ".checked", tag + " selected measure")
      await waitFor(`!${submit}.disabled`, tag + " enabled submit")
      if (active) {
        await read("window.failOnce = true")
        await read(submit + ".focus()")
        assert.equal(await read(`document.activeElement === ${submit} && ${submit}.tabIndex >= 0`), true)
        await pressSpace()
        await waitFor(card + '?.querySelector("[role=alert]")', tag + " transport error")
        assert.equal(await read(`${choice}.checked && ${choice}.value`), metric)
        assert.equal(rows.all().length, 0)
        const disconnected = await count()
        await show(q, false)
        await waitFor(submit + ".disabled", tag + " disconnected")
        assert.equal(await response(disconnected, q), null)
        await show(q)
        assert.equal(await response(disconnected + 1, q), null)
        await waitFor(`!${submit}.disabled`, tag + " reconnect")
        assert.equal(await read(`${choice}.checked && ${choice}.value`), metric)
      }
      await capture(active ? "active" : "attach-" + q.project.slice(tag.length + 1))
      const start = await count()
      await read('window.delay = "POST"')
      const point = await read<number[]>(`(() => {
        const b = ${submit}, r = b.getBoundingClientRect()
        window.originalButton = b
        return [r.x+r.width/2, r.y+r.height/2]
      })()`)
      if (mobile) {
        assert.ok(page.touchTap)
        await page.touchTap(point[0]!, point[1]!)
      } else await read("originalButton.click()")
      await waitFor("typeof window.release === 'function'", tag + " delayed attachment")
      await read("originalButton.click(); window.release()")
      const attached = await response(start, q, "POST")
      assert.ok(attached)
      assert.equal(attached.metric, metric)
      if (active) {
        assert.deepEqual(attached, { metric, verdict: "waiting" })
        await visible(attached, /waiting for delivery/i)
      } else {
        assert.equal(attached.verdict, "waiting")
        await waitFor(`${card}?.dataset.verdict === "waiting"`, tag + " delivered attachment")
        assert.ok((await read<string>(card + ".innerText")).includes(label))
      }
      assert.equal(await read(`calls.filter(c => c.method === "POST" && c.url === "/release-goal/${q.id}").length`), 1)
    }

    await attach(targets[0]!, true)
    now = end
    for (const [i, target] of targets.entries()) targets[i] = await deliver(target, end)
    const main = targets[0]!
    const baseline = { from: end - week, to: end, value: 500, n: 7 }
    const scheduled = { metric, verdict: "scheduled", deliveredAt: end, dueAt: due, baseline } as const
    await goals.tick()
    const deliveryIndex = await count()
    await show(main)
    assert.deepEqual(await response(deliveryIndex, main), scheduled)
    await visible(scheduled, /scheduled/i)
    for (const q of targets.slice(1)) await attach(q, false)
    await goals.tick()
    now = due - 1
    for (const [i, q] of targets.entries()) await history(q.project, end, cases[i]![1])
    restart()
    await goals.tick()
    const results = () => rows.all().filter(r => r.kind === "result")
    assert.equal(results().length, 0)
    const start = await count()
    await show(main)
    assert.deepEqual(await response(start, main), scheduled)
    await visible(scheduled, /scheduled/i, "before-due")
    assert.equal(await count(), start + 1)

    now = due
    await Promise.all([goals.tick(), open().tick()])
    const saved = results()
    assert.equal(saved.length, cases.length)
    assert.equal(new Set(saved.map(r => r.token)).size, cases.length)
    for (const [i, q] of targets.entries()) {
      const [verdict, values, value, wording] = cases[i]!
      const index = await count()
      await show(q) // First quest stays mounted. Only the clock changes.
      const goal = await response(index, q)
      assert.ok(goal)
      assert.deepEqual(goal, { ...scheduled, verdict, outcome: { from: end, to: due, n: values.length, value } })
      await visible(goal, wording)
      assert.equal(await count(), index + 1, "one refresh per due goal")
    }
    restart()
    now += week
    await goals.tick()
    assert.deepEqual(results().reverse(), saved)
    console.log(tag, "private results unchanged after restart and overdue scan", saved.length)
    const overdue = await count()
    await show(main)
    const persisted = await response(overdue, main)
    assert.ok(persisted)
    assert.equal(persisted.verdict, "improved")
    await visible(persisted, /improved/i, "overdue")
    const changed = save("quest", { ...main, commit: sha("different delivery") })
    epoch++
    const unavailable = await count()
    await show(changed)
    const hidden = await response(unavailable, changed)
    assert.ok(hidden)
    assert.deepEqual(hidden, { metric, verdict: "unavailable" })
    await visible(hidden, /unavailable/i)
    save("quest", main)
    epoch++
    const restored = await count()
    await show(main)
    assert.deepEqual(await response(restored, main), persisted)
    await waitFor(card + '?.dataset.verdict === "improved"', tag + " restored")

    // Keep a successful response in flight while the server revokes the
    // account’s owner access. Reconnect with the same page identity, then release the old GET.
    await read('window.delay = "GET"')
    epoch++
    const stale = await count()
    await show(main)
    await waitFor("typeof window.release === 'function'", tag + " delayed GET")
    assert.deepEqual(await response(stale, main), persisted)
    save("user", { ...owner.user, role: "guest" })
    epoch++
    await show(main)
    await waitFor(`calls[${stale + 1}]?.status === 403 && !${card}`, tag + " revoked")
    await read("window.release(); requestAnimationFrame(() => requestAnimationFrame(() => window.settled = true))")
    await waitFor("window.release === null && window.settled", tag + " stale GET returned")
    assert.equal(await read("!!" + card), false)
    sessions.del(owner.hash)
    for (const actor of [local, member]) {
      await login(actor)
      const prior = await count()
      await show(main, true, { ...actor.user, role: "member" })
      for (const method of ["GET", "POST"]) {
        await read(`void fetch("/release-goal/${main.id}", {method:"${method}",
          body: ${method === "GET" ? "undefined" : 'JSON.stringify({metric:"working-ms"})'}})`)
      }
      await waitFor(`calls.length >= ${prior + 2}`, tag + " role denial")
      const denied = await read(`calls.slice(${prior})`)
      assert.deepEqual(denied.map((c: { method: string }) => c.method).sort(), ["GET", "POST"])
      assert.deepEqual(denied.map((c: { status: number }) => c.status), [403, 403])
      for (const call of denied) assert.deepEqual(call.body, { error: "Release goal unavailable." })
      assert.equal(await read(`!!${card} || document.body.innerText.includes("${label}")`), false)
    }
    await show(main, true, member.user, true)
    await waitFor('document.querySelector(".gq-page[data-guest]")', tag + " guest")
    assert.equal(await read("!!" + card), false)
    assert.deepEqual(await page.takeErrors(), [])
    console.log(tag, "revocation, stale GET, project Owner, Member and guest isolation passed", results().length, "results")
  }

  try {
    let completed = 0
    for (const engine of ["chromium", "webkit"] as const) {
      const browser = engine === "chromium" ? await ChromiumBrowser.launch(chrome, home) : await WebKitBrowser.launch(wk.bin)
      try {
        for (const [width, height] of [[360, 640], [390, 844], [1440, 900]] as const) {
          const page = browser instanceof WebKitBrowser
            ? await browser.newPage({ active: true, ignoreHttpErrors: true })
            : await browser.newPage({ ignoreHttpErrors: true })
          try {
            await journey(page, width, height, async () => {
              for (const type of ["keyDown", "keyUp"]) {
                const params = { type, key: " ", code: "Space", windowsVirtualKeyCode: 32, modifiers: 0 }
                if (browser instanceof WebKitBrowser) {
                  const [pageProxyId] = browser["pagePrefs"].keys()
                  assert.ok(pageProxyId)
                  await browser["send"]("Input.dispatchKeyEvent", { ...params, isKeypad: false }, { pageProxyId })
                } else {
                  const [sessionId] = browser["listeners"].keys()
                  assert.ok(sessionId)
                  await browser.send("Input.dispatchKeyEvent", params, sessionId)
                }
              }
            })
            completed++
          } finally { await page.close() }
        }
      } finally { await browser.close() }
    }
    assert.equal(completed, 6)
    console.log("release-goal-ui: six journeys passed", shots)
  } finally { await server.close() }
}

try {
  await import("../release-goal-fixtures.ts")
  if (!process.argv.includes("--pairs")) await run()
} finally { rmSync(home, { recursive: true, force: true }) }
