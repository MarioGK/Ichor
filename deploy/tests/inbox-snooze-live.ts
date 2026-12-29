/** SHOTS=$(mktemp -d) bun deploy/tests/inbox-snooze-live.ts
 * Recovered from 2b3042563760151f27dadded9ad0f387fdad2432425071fe1cef588e698f1645..
 * 63a1fea4321f4545039644bc2ccc3ab60cfd517e93e4f1da7ee40c0cd79942bc.
 * Compared q103 e99feb1de and reconciled the fixture with Inbox impact, project
 * filters, QuestionOptions and q176 on c19423259. Checked control names at 4fabecd37.
 * Copy both test files for before. */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { Quest, Question, User } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"
import { project } from "../made-up.ts"
import { findChromium } from "../page-kit.ts"
import { freePort } from "../side.ts"
import { findWebKit } from "../phone-webkit.ts"
import { withPhoneLifecycle, type PhoneLifecycle } from "../phone-lifecycle.ts"
import { observeReturns, openProfiles, Profile, zone, type Engine } from "./inbox-snooze-browser.ts"

// New York springs forward on March 10. Tomorrow at 09:00 is only 23 hours away.
const morning = Date.parse("2030-03-09T09:00:00-05:00")
const afternoon = Date.parse("2030-03-09T15:00:00-05:00")
const tomorrow = Date.parse("2030-03-10T09:00:00-04:00")
const nextAfternoon = Date.parse("2030-03-10T15:00:00-04:00")
const at = morning - 60_000
const owner: User = { id: "alex", role: "owner", name: "Alex", email: "alex@example.invalid", at,
  inboxPriority: { lantern: 2 } }
const editor: User = { id: "editor", role: "guest", name: "Sam", email: "sam@example.invalid", at }
const shared = { ...project, members: [editor.id], owners: [editor.id] }
const spare = { ...shared, id: "studio", name: "Studio" }
const restricted = { ...project, id: "private", name: "Private press", members: [], owners: [] }
const leader = { thread: "edition", server: "fixture", model: "fixture", started: at, link: "" }
const question: Question = { id: "edition-choice", n: 1, who: "leader", thread: leader.thread,
  server: leader.server, at, kind: "asked", about: "other", state: "open", parts: [
    { text: "Which editions?", choices: ["Print", "Digital", "Audio"], multi: true },
    { text: "Which cover?", choices: [] },
  ] }
const campaign = { id: "print-run", name: "Print run", order: 1 }
const source: Quest = { id: "edition", project: shared.id, n: 1, title: "Choose editions", goal: "Make a guide", campaign,
  state: "planning", round: 1, at, leader, questions: [question], events: [{ what: "asks", at }] }
function held(id: string, n: number, title: string): Quest {
  return { id, n, title, project: shared.id, goal: "Build on quest 1", state: "planning", round: 1, at,
    behind: [1], behindOwner: [1], wait: { key: "behind:1:o1", cause: "quest", n: 1, at },
    events: [{ what: "waits", cause: "quest", at }] }
}
const cover = held("cover", 2, "Illustrate the cover")
const index = held("index", 3, "Print the index")
const hidden = { ...held("private-print", 4, "Confidential printing"), project: restricted.id }
const paper: Quest = { id: "paper", project: shared.id, n: 5, title: "Order paper", goal: "Choose stock",
  state: "posted", round: 1, at }
const press: Quest = { id: "press", project: shared.id, n: 7, title: "Prepare print press", goal: "Set up press",
  state: "working", round: 1, at, campaign: { ...campaign, order: 2 } }
const studioPress: Quest = { id: "studio-press", project: spare.id, n: 7, title: "Studio duplicate press",
  goal: "Different workspace same quest number", state: "working", round: 1, at }
const privatePress: Quest = { id: "private-press", project: restricted.id, n: 8, title: "Confidential press",
  goal: "Hidden target", state: "working", round: 1, at }
const god = { id: "binding", project: shared.id, from: "god", asks: true, at: at + 1,
  text: "Which binding?", answers: ["Spiral", "Cloth"] }
const draft = "Use the lighthouse illustration."
const selector = (id: string) => `.ib-item[data-entry="${id}"]`
const card = (id: string) => `document.querySelector('${selector(id)}')`
const quest = card(question.id)
const field = `${quest}?.querySelector('.gask-part-input')`
const toggle = `${quest}?.querySelector('[data-inbox-impact-toggle]')`
const entries = `Array.from(document.querySelectorAll('.ib-item'), e => e.dataset.entry)`
const picker = `document.querySelector('.ib-project')`
const send = `${quest}?.querySelector('button[aria-label="Send all answers"]')`
const picks = `Array.from(${quest}?.querySelectorAll('.gask-parts button[aria-pressed=true]') ?? [],
  b => b.dataset.optionBtn ?? b.textContent.trim())`
function button(id: string, name: string) {
  return `([...(${card(id)}?.querySelectorAll('button') ?? [])].find(b =>
    b.getClientRects().length && (b.getAttribute('aria-label') || b.innerText.trim()) === ${JSON.stringify(name)}))`
}
const snooze = (id: string) => button(id, "Snooze")
const early = (id: string) => button(id, "Return now")
async function state(page: Profile, id: string, waiting: boolean) {
  page.mark(id + (waiting ? " saved" : " active"))
  const action = waiting ? early(id) : snooze(id)
  await page.waitFor(`document.querySelectorAll('${selector(id)}').length === 1 &&
    !!${action} && !${action}.disabled && !${waiting ? snooze(id) : early(id)} &&
    !document.querySelector('.gt-connection,[data-answer-offline]')`, 20_000)
}
async function defer(page: Profile, id: string, until: number, opened?: () => Promise<void>) {
  await page.activate(snooze(id), id + (until === nextAfternoon ? " reopen Snooze" : " open Snooze"))
  const choice = until === tomorrow ? "Tomorrow morning at 09:00" : "This afternoon at 15:00"
  await page.waitFor(`${snooze(id)}?.getAttribute("aria-expanded") === "true"`)
  await page.waitFor(`!!${button(id, choice)} && Date.now() < ${until}`)
  console.log(page.name, id, await page.eval(`[new Date().toString(),
    ...Array.from(${card(id)}.querySelectorAll(".ib-snooze-presets button"), b => b.innerText)]`))
  await opened?.()
  await page.activate(button(id, choice), id + " choose future time " + choice)
  await state(page, id, true)
  await page.waitFor(`${card(id)}.innerText.includes("Unresolved") &&
    [...${card(id)}.querySelectorAll("time")].some(t => Date.parse(t.dateTime) === ${until} &&
      t.textContent === new Intl.DateTimeFormat(undefined, {dateStyle:"medium",timeStyle:"short"}).format(${until}))`)
  page.mark(id + " confirmed " + new Date(until).toISOString())
}
async function impact(page: Profile, expected: Quest[]) {
  const stage = page.stage
  page.mark(stage + " → impact count " + expected.length)
  const label = `This answer unblocks ${expected.length} quests`
  await page.waitFor(`${toggle}?.textContent.trim() === '${label}'`)
  if (await page.eval(`${toggle}.getAttribute('aria-expanded') !== 'true'`)) await page.activate(toggle, "expand impact")
  const wanted = expected.map(q => ["#w/" + shared.id + "/quest/" + q.id,
    ("#" + q.n + q.title).replace(/\s+/g, "")]).sort()
  // where.ts lifts a link on pointerover or focus, even without a click.
  // Only the exact numbered Lantern route is equivalent to each fixture hash.
  const routes = expected.map(q => ["/lantern/" + q.n, "#w/" + shared.id + "/quest/" + q.id])
  page.mark(stage + " → visible impact links " + expected.length)
  // Live updates can replace the list between a count poll and a second DOM read.
  // Keep the exact snapshot that matched on two consecutive polls.
  await page.eval("window.impactSample = null")
  await page.waitFor(`(() => {
    const control = ${toggle}
    const panel = control && document.getElementById(control.getAttribute("aria-controls"))
    const routes = new Map(${JSON.stringify(routes)})
    const visible = [...(panel?.querySelectorAll("a") ?? [])]
      .filter(a => a.getClientRects().length && getComputedStyle(a).visibility === "visible")
    const hrefs = visible.map(a => a.getAttribute("href"))
    const links = visible.map((a, i) => [routes.get(hrefs[i]) ?? hrefs[i], a.innerText.replace(/\\s+/g,"")]).sort()
    const previous = window.impactSample
    const matches = control?.textContent.trim() === "${label}" && control.getAttribute("aria-expanded") === "true" &&
      JSON.stringify(links) === ${JSON.stringify(JSON.stringify(wanted))}
    window.impactSample = { hrefs, links, matches }
    return matches && previous?.matches
  })()`)
  const { links, hrefs } = await page.eval<{ links: string[][]; hrefs: string[] }>("window.impactSample")
  assert.deepEqual(links, wanted)
  assert.ok(await page.eval(`!document.querySelector('.ib-page').innerHTML.includes('${hidden.id}') &&
    !document.body.innerText.includes('${hidden.title}')`))
  console.log(page.name, "visible links", links, "hrefs", hrefs)
}
async function checkDraft(page: Profile) {
  await page.waitFor(`${field}?.value === '${draft}'`)
  assert.deepEqual(await page.eval(picks), ["Print", "Digital"])
}

async function scenario(life: PhoneLifecycle, engine: Engine, bin: string, width: number, height: number) {
  const home = life.temp("ichor-snooze-")
  const profiles: Profile[] = []
  const port = freePort()
  const ts = fakeTs()
  const closeStore = life.own(() => ts.close())
  const url = "http://127.0.0.1:" + port
  // Only the child and the three disposable profiles see this clock. Keep timers ticking normally.
  const clock = `const NativeDate = Date
    globalThis.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])) }
      static now() { return NativeDate.now() + globalThis.clockOffset }
    }`
  const preload = join(home, "clock.js")
  let server: ReturnType<typeof Bun.spawn> | undefined
  async function start(offset: number) {
    writeFileSync(preload, `globalThis.clockOffset = ${offset}\n${clock}`)
    server = Bun.spawn([process.execPath, "--preload", preload, "src/main.ts"], {
      cwd: resolve(import.meta.dir, "../.."), stdout: "ignore", stderr: "inherit",
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ICHOR_HOME: home, T3CODE_HOME: join(home, "t3"),
        ICHOR_EMPTY: "1", ICHOR_PORT: String(port), ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url,
        ICHOR_OWNER: owner.email, TZ: zone, ...ts.env },
    })
    const end = Date.now() + 25_000
    while (!await fetch(url + "/health", { signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false)) {
      if (server.exitCode !== null || Date.now() > end) throw Error("Fixture failed to start")
      await Bun.sleep(50)
    }
  }
  async function stop() {
    if (!server) return
    server.kill()
    await Promise.race([server.exited, Bun.sleep(3000)])
    if (server.exitCode === null) { server.kill(9); await server.exited }
    server = undefined
  }
  life.own(stop)
  function unchanged() {
    return structuredClone({ quests: ts.docs("quest"), messages: ts.docs("message"), settings: ts.docs("settings"),
      receipts: ts.privateRows("owner_receipts"), devices: ts.privateRows("push_devices"),
      notifications: ts.privateRows("push_queue"), priority: ts.get<User>("user", owner.id)?.inboxPriority })
  }
  let version = "baseline"
  async function capture(page: Profile, stage: string) {
    page.mark(version + " " + stage)
    await page.waitFor('document.fonts.status === "loaded"')
    assert.ok(await page.eval(`document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector('.ib-page').scrollWidth <= document.querySelector('.ib-page').clientWidth`))
    if (process.env.SHOTS) {
      const path = join(process.env.SHOTS, `inbox-snooze-${version}-${engine}-${width}x${height}-${stage}.png`)
      await page.driver.shot(path)
      console.log(path)
    }
  }
  try {
    for (const user of [owner, editor]) ts.seed("user", user)
    for (const [token, user] of [["first", owner], ["second", owner], ["other", editor]] as const)
      ts.seedSession({ token, user: user.id, email: user.email, until: nextAfternoon + 86_400_000 })
    for (const doc of [shared, spare, restricted]) ts.seed("project", doc)
    for (const doc of [source, cover, index, hidden, paper, press, studioPress, privatePress, { ...paper, id: "plan", n: 6, state: "asking" }])
      ts.seed("quest", doc)
    ts.seed("message", god)
    ts.seed("message", { ...god, id: "studio-note", project: spare.id, at: at - 1, text: "Which format?" })
    const offset = morning - Date.now()
    await start(offset)
    await openProfiles(life, engine, bin, width, height, url, `(() => {
      globalThis.clockOffset = Number(sessionStorage.fixtureOffset ?? ${offset})
      ${clock}
      ;${observeReturns}
    })()`, profiles)
    const [page, remote, other] = profiles as [Profile, Profile, Profile]
    for (const p of profiles) {
      p.mark("connected")
      await p.waitFor(`!!${field} && !!${card(god.id)} && !!${card("studio-note")} &&
        !document.querySelector('.gt-connection,[data-answer-offline]')`)
      assert.ok(await p.eval(`innerWidth === ${width} && innerHeight === ${height} &&
        new Date().getHours() === 9 && new Date().getTimezoneOffset() === 300`))
    }
    async function verifyReturn() {
      for (const p of profiles) {
        const rows = await p.eval<{ type: string; trusted?: boolean; label?: string; key?: string; project?: string }[]>(
          'JSON.parse(sessionStorage.returnTrace || "[]")')
        console.log(p.name, "Return trace", JSON.stringify(rows))
        assert.ok(await p.eval('!JSON.parse(localStorage.effects || "{}").sound'))
        if (p !== remote) { assert.deepEqual(rows, []); continue }
        const events = rows.filter(r => r.type !== "operation")
        assert.ok(events.every(r => r.trusted && r.label === "Return now"))
        for (const type of width < 500 ? ["touchstart", "touchend", "click"] : ["mousedown", "mouseup", "click"])
          assert.equal(events.filter(r => r.type === type).length, 1, type)
        assert.deepEqual(rows.filter(r => r.type === "operation").map(r => [r.project, r.key]),
          [[shared.id, source.id + ":question:" + question.id]])
      }
    }
    for (const p of profiles) assert.ok(await p.eval('!localStorage.getItem("effects")'))
    const joined = await page.eval<boolean>(`!!${snooze(question.id)}`)
    version = joined ? "joined" : "baseline"
    await capture(page, "before")
    const otherQueue = await other.eval(entries)
    const tabs = `document.querySelectorAll('.ib-filters [role=tab]')`
    page.mark("select Lantern")
    await page.eval(`${picker}.value = '${shared.id}'; ${picker}.dispatchEvent(new Event('change', { bubbles: true }))`)
    await page.waitFor(`${picker}.value === '${shared.id}' && !${card("studio-note")}`)
    await page.activate(`${tabs}[1]`, "Questions filter")
    const filtered = `${picker}?.value === '${shared.id}' && !${card("studio-note")} &&
      ${tabs}[1]?.getAttribute('aria-selected') === 'true' && !document.querySelector('.ib-item[data-decision]') &&
      Array.from(${tabs}, t => t.querySelector('.gk-tab-count')?.textContent).join() === "3,2,1" &&
      ${picker}.options[0].textContent === "All projects (4)"`
    await page.waitFor(filtered)
    await impact(page, [source, cover, index])
    await impact(other, [source, cover, index])
    for (const choice of ["Print", "Digital"]) await page.activate(button(question.id, choice), choice)
    await page.activate(field, "type part 2")
    await page.waitFor(`document.activeElement === ${field}`)
    await page.eval(`window.editor = ${field}; true`)
    await page.driver.type(draft)
    const editing = async (expected: Quest[], stage: string) => {
      await impact(page, expected)
      await checkDraft(page)
      assert.ok(await page.eval(`document.activeElement === window.editor && ${field} === window.editor &&
        !!${quest}.querySelector('[data-answering]') && !!${snooze(question.id)} === ${joined}`))
      await page.center(toggle)
      await capture(page, stage)
    }
    await editing([source, cover, index], "three")
    if (!joined) {
      ts.seed("quest", { ...index, after: [paper.n] })
      await editing([source, cover], "two")
      await impact(other, [source, cover])
      throw Error("Baseline 3 → 2 verified while editing. Snooze unavailable.")
    }
    // Exercise linked-quest Snooze alongside the 3 → 2 blocker drop before time Snooze.
    await page.activate(snooze(question.id), "open Snooze for linked quest")
    await page.waitFor(`${snooze(question.id)}?.getAttribute("aria-expanded") === "true"`)
    page.mark("linked quest choices")
    const questChoice = `${card(question.id)}?.querySelector('[data-snooze-quest="${press.id}"]')`
    // Both versions render presets with the expanded panel. Capture the time-only baseline too.
    const choices = await page.eval<{ linked: boolean; excluded: boolean }>(`({
      linked: !!${questChoice},
      excluded: !document.querySelector('[data-snooze-quest="${studioPress.id}"]') &&
        !document.querySelector('[data-snooze-quest="${privatePress.id}"]')
    })`)
    if (!choices.linked) version = "baseline"
    await page.center(choices.linked ? questChoice : button(question.id, "In an hour"))
    await capture(page, "quest-open")
    assert.ok(choices.linked, "Open Snooze must offer the linked print press quest")
    assert.ok(choices.excluded, "Snooze must exclude other workspaces")
    await page.activate(questChoice, "select linked quest target")
    await state(page, question.id, true)
    await page.waitFor(`${card(question.id)}.innerText.includes("Unresolved") &&
      ${card(question.id)}.innerText.includes("${press.title}") &&
      !${card(question.id)}.innerText.includes("${studioPress.title}") &&
      !${card(question.id)}.innerText.includes("${privatePress.title}")`)
    await state(remote, question.id, true)
    await state(other, question.id, false)
    assert.deepEqual(ts.get<User>("user", owner.id)?.inboxSnoozes, [{
      project: shared.id, key: source.id + ":question:" + question.id, at, trigger: { kind: "quest", questId: press.id },
    }])
    await impact(page, [source, cover, index])
    await checkDraft(page)
    await page.center(toggle)
    await capture(page, "quest-snoozed-three")
    ts.seed("quest", { ...index, after: [paper.n] })
    await impact(page, [source, cover])
    await impact(other, [source, cover])
    await state(page, question.id, true)
    await checkDraft(page)
    await page.center(toggle)
    await capture(page, "quest-snoozed-two")
    // Delivering the linked quest restores the question while keeping the draft intact.
    ts.seed("quest", { ...press, state: "delivered", ended: morning })
    await state(page, question.id, false)
    await state(remote, question.id, false)
    await checkDraft(page)
    await impact(page, [source, cover])
    await page.center(toggle)
    await capture(page, "quest-returned")
    const before = unchanged()
    await defer(page, question.id, afternoon)
    await state(remote, question.id, true)
    await state(other, question.id, false)
    assert.deepEqual(await other.eval(entries), otherQueue)
    assert.deepEqual(ts.get<User>("user", owner.id)?.inboxSnoozes, [{
      project: shared.id, key: source.id + ":question:" + question.id, at, trigger: { kind: "time", until: afternoon },
    }])
    assert.equal(ts.get<User>("user", editor.id)?.inboxSnoozes, undefined)
    assert.ok(await page.eval(filtered))
    await impact(page, [source, cover])
    // Check the same live 3 → 2 change under a timed reminder. Verify the
    // stored quests before toggling the extra blocker and again after return.
    assert.deepEqual(unchanged(), before)
    ts.seed("quest", index)
    await impact(page, [source, cover, index])
    await state(page, question.id, true)
    await checkDraft(page)
    await page.center(toggle)
    await capture(page, "time-snoozed-three")
    ts.seed("quest", { ...index, after: [paper.n] })
    await impact(page, [source, cover])
    await state(page, question.id, true)
    await checkDraft(page)
    await page.waitFor(`!!document.querySelector(".ib-snoozed") && ${entries}.at(-1) === "${question.id}"`)
    await page.center(toggle)
    await capture(page, "snoozed")
    await remote.activate(early(question.id), "Return now")
    await state(page, question.id, false)
    await state(remote, question.id, false)
    await checkDraft(page)
    assert.ok(await page.eval(filtered))
    assert.deepEqual(ts.get<User>("user", owner.id)?.inboxSnoozes, [])
    await page.center(toggle)
    await verifyReturn()
    await state(other, question.id, false)
    assert.deepEqual(await other.eval(entries), otherQueue)
    await capture(page, "early")
    await remote.center(snooze(question.id))
    await capture(remote, "early-remote")
    await defer(remote, question.id, tomorrow)
    await state(page, question.id, true)
    await defer(remote, god.id, afternoon)
    await state(page, god.id, true)
    await state(other, god.id, false)
    assert.deepEqual(await other.eval(entries), otherQueue)
    assert.deepEqual(unchanged(), before, "answers, approvals, blockers, priority, settings and notifications")

    // A notification for another project temporarily overrides the saved project and kind.
    await page.activate(`${tabs}[2]`, "Decisions filter")
    await page.waitFor(`${tabs}[2]?.getAttribute("aria-selected") === "true" && !${quest}`)
    page.mark("notification link above conflicting filters")
    await page.eval('location.hash = "inbox/studio-note"')
    await page.waitFor(`${picker}.value === "" && ${entries}[0] === "studio-note" &&
      ${card("studio-note")}.contains(document.activeElement)`)
    await page.activate(`[...document.querySelectorAll('[data-nav="inbox"]')].find(b => b.getClientRects().length)`, "ordinary Inbox")
    await page.waitFor(`${picker}.value === '${shared.id}' && !location.hash && location.pathname.endsWith("/inbox")`)
    page.mark("restart before expiry")
    await stop()
    await start(offset)
    for (const p of profiles) {
      p.mark("reload")
      await p.driver.reload()
    }
    await state(page, question.id, true)
    await state(remote, god.id, true)
    await checkDraft(page)
    assert.equal(await page.eval(`${picker}.value`), shared.id)
    await impact(page, [source, cover])
    await state(other, god.id, false)
    await other.activate(button(god.id, "Spiral"), "remote God answer")
    for (const p of profiles) {
      p.mark("God settled")
      await p.waitFor(`!${card(god.id)} && !!${quest}`)
    }
    assert.equal(ts.docs<{ re?: { message?: string }; text: string }>("message")
      .filter(m => m.re?.message === god.id && m.text === "Spiral").length, 1)
    await defer(other, question.id, tomorrow)
    await impact(other, [source, cover])
    other.mark("revoke project ownership")
    ts.seed("project", { ...shared, owners: [] })
    const revoked = `!${quest} && !!${card("studio-note")} && !document.body.innerText.includes('Which editions?')`
    await other.waitFor(revoked)
    await state(remote, question.id, true)
    await state(page, question.id, true)
    // Disconnect the actual transport. Observe the mounted page through the
    // deadline, repeated wakeups and reconnect, with no reload masking duplicates.
    page.mark("disconnect")
    await page.driver.offline(true)
    await stop()
    await page.eval("window.dispatchEvent(new Event('offline'))")
    await page.waitFor(`!!${quest}?.querySelector('[data-answer-offline]')`)
    const wake = `window.dispatchEvent(new Event("pageshow")); document.dispatchEvent(new Event("visibilitychange"))`
    await page.eval(`(() => {
      window.moves = []
      const record = () => {
        const n = document.querySelectorAll('${selector(question.id)}').length
        const phase = n !== 1 ? "count=" + n : ${early(question.id)} ? "later" : ${snooze(question.id)} ? "active" : "missing"
        if (window.moves.at(-1) !== phase) window.moves.push(phase)
      }
      record()
      window.tracker = new MutationObserver(record)
      window.tracker.observe(document.body, {childList:true, subtree:true, attributes:true})
    })()`)
    const advanced = tomorrow - Date.now()
    for (const p of profiles) {
      p.mark("DST deadline")
      await p.eval(`globalThis.clockOffset = ${advanced}; sessionStorage.fixtureOffset = String(globalThis.clockOffset); ${wake}`)
    }
    await page.waitFor(`!!${snooze(question.id)} && !${early(question.id)} && !document.querySelector(".ib-snoozed")`)
    await page.center(toggle)
    await capture(page, "offline-expiry")
    await page.eval(wake)
    await checkDraft(page)
    page.mark("reconnect after expiry")
    await start(advanced)
    await page.driver.offline(false)
    await page.eval(`window.dispatchEvent(new Event("online")); ${wake}`)
    await remote.driver.reload()
    await other.driver.reload()
    await other.waitFor(revoked)
    for (const p of [page, remote]) {
      await state(p, question.id, false)
      assert.ok(await p.eval(`!${card(god.id)} && new Date().getHours() === 9 && new Date().getTimezoneOffset() === 240`))
      await impact(p, [source, cover])
    }
    await checkDraft(page)
    assert.equal(await page.eval(`${picker}.value`), shared.id)
    assert.equal(await remote.eval(`${entries}[0]`), question.id, "priority precedes older Studio question")
    assert.deepEqual(ts.docs("quest"), before.quests)
    await page.center(toggle)
    await capture(page, "returned")
    const moves = await page.eval("window.tracker.disconnect(); window.moves")
    assert.deepEqual(moves, ["later", "active"])
    console.log(page.name, "expiry", moves)
    await defer(page, question.id, nextAfternoon, async () => {
      await page.center(button(question.id, "This afternoon at 15:00"))
      await capture(page, "reopened")
    })
    await page.center(toggle)
    await capture(page, "saved")
    await state(remote, question.id, true)
    await impact(page, [source, cover])
    page.mark("multipart readiness")
    await checkDraft(page)
    await page.waitFor(`${quest}.querySelector('.gask-progress [role=status]')?.innerText === "2 of 2 ready" &&
      !!${send} && !${send}.disabled`)
    console.log(page.name, "ready", await page.eval(`[${picks}, ${field}.value, ${send}.disabled]`))
    await page.center(send)
    await capture(page, "ready")
    await page.activate(send, "Send all answers")
    const persisted = () => ts.get<Quest>("quest", source.id)
    page.mark("await accepted answer")
    const end = Date.now() + 10_000
    while (persisted()?.questions?.[0]?.state !== "answered") {
      if (Date.now() >= end) throw Error("No persisted answer")
      await Bun.sleep(40)
    }
    page.mark("accepted answer")
    console.log(page.name, "persisted", persisted()?.questions?.[0]?.answer)
    for (const p of [page, remote]) {
      p.mark("queue settled")
      await p.waitFor(`!${quest} && !${card(god.id)} && !!${picker} && !!document.querySelector('.ib-item[data-decision]') &&
        !document.querySelector('.gt-connection,.ib-snoozed')`)
      await capture(p, p === page ? "submitted" : "submitted-remote")
      await p.driver.reload()
      await p.waitFor(`!!document.querySelector('.ib-item[data-decision]') && !${quest} && !${card(god.id)}`)
    }
    const final = persisted()
    assert.equal(final?.questions?.length, 1)
    assert.equal(final?.questions?.[0]?.answer, "1. Print, Digital\n2. " + draft)
    assert.equal(final?.questions?.[0]?.answerActions?.length, 1)
    assert.equal(final?.events?.filter(e => e.what === "answered").length, 1)
    await verifyReturn()
    assert.deepEqual(ts.docs<{ re?: { message?: string }; text: string }>("message")
      .filter(m => m.re?.message === god.id).map(m => m.text), ["Spiral"])
    page.mark("both queues settled, one Return now, one God reply, one complete multipart answer")
  } catch (error) {
    const answer = ts.get<Quest>("quest", source.id)?.questions?.[0]
    console.error(engine, width, height, "persisted", answer?.state, answer?.answer?.slice(0, 120), answer?.answerActions?.length)
    await Promise.all(profiles.map(async p => {
      const details = p.eval(`({
        local: new Date().toString(), online: navigator.onLine,
        connection: document.querySelector('.gt-connection,[data-answer-offline]')?.innerText ?? "no warning",
        cards: ${entries}.slice(0,10), hit: window.lastHit, choices: ${picks}, draft: ${field}?.value?.slice(0,60),
        progress: ${quest}?.querySelector('.gask-progress')?.innerText, sendDisabled: ${send}?.disabled,
        buttons: [...document.querySelectorAll('.ib-item button')].filter(b => b.getClientRects().length)
          .slice(0,32).map(b => [(b.getAttribute('aria-label') || b.innerText).slice(0,55),b.disabled]),
        errors: [...document.querySelectorAll('[role=alert],.gask-status')].slice(0,4).map(e => e.innerText.slice(0,160)),
        returnTrace: sessionStorage.returnTrace, moves: window.moves?.slice(0,10), impact: window.impactSample
      })`).catch(String)
      console.error(p.name, p.stage, await Promise.race([details, Bun.sleep(1500).then(() => "diagnostic timeout")]))
    }))
    throw error
  } finally {
    try { await stop() } finally { await closeStore() }
  }
}

const failures: string[] = []
if (process.env.SHOTS) mkdirSync(process.env.SHOTS, { recursive: true })
for (const engine of ["chromium", "webkit"] as const) {
  const bin = engine === "webkit" ? findWebKit().bin : findChromium()
  for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
    const label = `${engine} ${width}x${height}`
    try {
      if (!bin) throw Error("Unproven: required engine unavailable")
      await withPhoneLifecycle(life => scenario(life, engine, bin, width, height))
      console.log(label, "joined passed")
    } catch (error) {
      console.error(label, error)
      failures.push(label + " " + String(error).slice(0, 240))
    }
  }
}
assert.deepEqual(failures, [], "Required Inbox Snooze browser evidence")
