/** SHOTS=/tmp/ichor-snooze bun deploy/tests/inbox-snooze-live.ts
 * Copy this fixture alone to the baseline checkout to capture all three widths before failing. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { Quest, Question, User } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"
import { project } from "../made-up.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { freePort } from "../side.ts"

if (!findChromium()) {
  console.log("Unproven: Inbox Snooze browser coverage at 360, 390 and 1440px (Chromium unavailable).")
  process.exit(0)
}

const day = 86_400_000
const morning = Math.ceil(Date.now() / day) * day + 9 * 3_600_000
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
const source: Quest = { id: "edition", project: shared.id, n: 1, title: "Choose editions", goal: "Make a guide",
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
function button(root: string, label: string) {
  return `([...(${root}?.querySelectorAll('button,summary,[role=button]') ?? [])].find(b =>
    b.getClientRects().length && [b.innerText, b.textContent, b.getAttribute('aria-label')].some(t => /^${label}$/i.test(t?.trim()))))`
}
const snooze = (id: string) => button(card(id), "Snooze")
const early = (id: string) => button(card(id), "Return now")
async function activate(page: Page, target: string) {
  await page.waitFor(`${target} && !${target}.disabled && !document.querySelector('.app > main').getAnimations().length`)
  const point = await page.eval<[number, number]>(`(() => {
    const el = ${target}
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
    const r = el.getBoundingClientRect(), p = [r.left + r.width / 2, r.top + r.height / 2]
    if (!el.contains(document.elementFromPoint(...p))) throw Error('Covered ' + el.outerHTML)
    return p
  })()`)
  if (await page.eval("navigator.maxTouchPoints > 0")) await page.tap(point)
  else {
    const click = { x: point[0], y: point[1], button: "left", clickCount: 1 }
    await page.cdp("Input.dispatchMouseEvent", { ...click, type: "mousePressed" })
    await page.cdp("Input.dispatchMouseEvent", { ...click, type: "mouseReleased" })
  }
}
async function state(page: Page, id: string, waiting: boolean) {
  await page.waitFor(`document.querySelectorAll('${selector(id)}').length === 1 &&
    !!${waiting ? early(id) : snooze(id)} && !${waiting ? snooze(id) : early(id)} &&
    !document.querySelector('.gt-connection,[data-answer-offline]')`, { timeout: 20_000, label: id + (waiting ? " snoozed" : " active") })
}
async function defer(page: Page, id: string) {
  await activate(page, snooze(id))
  await activate(page, button("document", "This afternoon.*"))
  await state(page, id, true)
  assert.ok(await page.eval(`/\\d{1,2}:\\d{2}/.test(${card(id)}.innerText)`), "local return time shown")
}
async function impact(page: Page, ids: string[]) {
  await page.waitFor(`${toggle}?.textContent.trim() === 'This answer unblocks ${ids.length} quests'`)
  if (await page.eval(`${toggle}.getAttribute('aria-expanded') !== 'true'`)) await activate(page, toggle)
  const links = `Array.from(${quest}.querySelectorAll('.ib-impact-link'), a => a.hash).sort()`
  await page.waitFor(`${links}.length === ${ids.length} &&
    [...${quest}.querySelectorAll('.ib-impact-link')].every(a => a.getClientRects().length)`)
  assert.deepEqual(await page.eval(links), ids.map(id => "#w/" + shared.id + "/quest/" + id).sort())
  assert.ok(await page.eval(`!document.querySelector('.ib-page').innerHTML.includes('${hidden.id}') &&
    !document.body.innerText.includes('${hidden.title}')`))
}
async function checkDraft(page: Page) {
  await page.waitFor(`${field}?.value === '${draft}'`)
  assert.deepEqual(await page.eval(`Array.from(${quest}.querySelectorAll('.gask-choice[aria-pressed=true]'),
    b => b.textContent.trim())`), ["Print", "Digital"])
}

const missing: number[] = []
const missingImpact: number[] = []
for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
  const viewport = { width, height, mobile: width < 500, touch: width < 500 }
  const home = mkdtempSync(join(tmpdir(), "ichor-snooze-"))
  const ts = fakeTs()
  const port = freePort()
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
      env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, T3CODE_HOME: join(home, "t3"),
        ICHOR_EMPTY: "1", ICHOR_PORT: String(port), ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url,
        ICHOR_OWNER: owner.email, TZ: "UTC", ...ts.env },
    })
    const end = Date.now() + 25_000
    while (!await fetch(url + "/health").then(r => r.ok, () => false)) {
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
  function unchanged() {
    return structuredClone({ quests: ts.docs("quest"), messages: ts.docs("message"), settings: ts.docs("settings"),
      receipts: ts.privateRows("owner_receipts"), devices: ts.privateRows("push_devices"),
      notifications: ts.privateRows("push_queue"), priority: ts.get<User>("user", owner.id)?.inboxPriority })
  }
  async function capture(page: Page, stage: string) {
    await page.eval("document.fonts.ready.then(() => true)")
    assert.ok(await page.eval(`document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector('.ib-page').scrollWidth <= document.querySelector('.ib-page').clientWidth`))
    if (process.env.SHOTS) {
      const path = join(process.env.SHOTS, `inbox-snooze-${stage}-${width}.png`)
      await page.shot(path)
      console.log(path)
    }
  }
  try {
    for (const user of [owner, editor]) ts.seed("user", user)
    for (const [token, user] of [["first", owner], ["second", owner], ["other", editor]] as const)
      ts.seedSession({ token, user: user.id, email: user.email })
    for (const doc of [shared, spare, restricted]) ts.seed("project", doc)
    for (const doc of [source, cover, index, hidden, paper, { ...paper, id: "plan", n: 6, state: "asking" }])
      ts.seed("quest", doc)
    ts.seed("message", god)
    ts.seed("message", { ...god, id: "studio-note", project: spare.id, at: at - 1, text: "Which format?" })
    const offset = morning - Date.now()
    await start(offset)
    await withPage({ viewport }, page => withPage({ viewport }, remote => withPage({ viewport }, async other => {
      const profiles = [page, remote, other]
      await Promise.all(profiles.map(async (p, i) => {
        await p.cdp("Emulation.setTimezoneOverride", { timezoneId: "UTC" })
        await p.cdp("Page.addScriptToEvaluateOnNewDocument", {
          source: `globalThis.clockOffset = Number(sessionStorage.fixtureOffset ?? ${offset})\n${clock}`,
        })
        await p.cdp("Network.setCookie", { name: "ichor", value: ["first", "second", "other"][i], url })
        await p.goto(url + "/#inbox")
        await p.waitFor(`!!${field} && !!${card(god.id)} && !!${card("studio-note")} &&
          !document.querySelector('.app > main').getAnimations().length`)
      }))
      await capture(page, "before")
      if (!await page.eval(`!!${snooze(question.id)}`)) {
        missing.push(width)
        return
      }
      const otherQueue = await other.eval(entries)
      // Keep testing Snooze when the companion Inbox control is missing, but fail the run below.
      const hasImpact = await other.eval<boolean>(`!!${toggle}`)
      if (hasImpact) {
        await impact(other, [source.id, cover.id, index.id])
        await capture(other, "three")
      } else {
        missingImpact.push(width)
        console.error(width + "px missing quest 102 control: This answer unblocks 3 quests")
      }
      ts.seed("quest", { ...index, after: [paper.n] })
      if (hasImpact) {
        await impact(other, [source.id, cover.id])
        await capture(other, "two")
        console.log(width + "px Inbox impact 3 → 2 passed")
      }
      await page.eval(`${picker}.value = '${shared.id}'; ${picker}.dispatchEvent(new Event('change', { bubbles: true }))`)
      await activate(page, "document.querySelectorAll('.ib-filters [role=tab]')[1]")
      const filtered = `${picker}?.value === '${shared.id}' && !${card("studio-note")} &&
        document.querySelectorAll('.ib-filters [role=tab]')[1]?.getAttribute('aria-selected') === 'true' &&
        !document.querySelector('.ib-item[data-decision]')`
      await page.waitFor(filtered)
      await activate(page, button(quest, "Print"))
      await activate(page, button(quest, "Digital"))
      await activate(page, field)
      await page.waitFor(`document.activeElement === ${field}`)
      await page.cdp("Input.insertText", { text: draft })
      await checkDraft(page)
      const before = unchanged()
      await defer(page, question.id)
      await state(remote, question.id, true)
      await state(other, question.id, false)
      assert.deepEqual(await other.eval(entries), otherQueue)
      assert.ok(await page.eval(filtered))
      if (hasImpact) await impact(page, [source.id, cover.id])
      await checkDraft(page)
      await page.eval(`${early(question.id)}.scrollIntoView({ block: "center", behavior: "instant" })`)
      await capture(page, "snoozed")
      await activate(remote, early(question.id))
      await state(page, question.id, false)
      await state(remote, question.id, false)
      await checkDraft(page)
      assert.ok(await page.eval(filtered))
      await defer(remote, question.id)
      await state(page, question.id, true)
      await defer(remote, god.id)
      await state(page, god.id, true)
      await state(other, god.id, false)
      assert.deepEqual(await other.eval(entries), otherQueue)
      assert.deepEqual(unchanged(), before, "No answers, approvals, history, blocker, priority or notification changes")

      // Restart against the same private rows before expiry, then answer the God on Sam's device.
      await stop()
      await start(offset)
      await Promise.all(profiles.map(p => p.reload()))
      await state(page, question.id, true)
      await state(remote, god.id, true)
      await checkDraft(page)
      assert.equal(await page.eval(`${picker}.value`), shared.id)
      if (hasImpact) await impact(page, [source.id, cover.id])
      await state(other, god.id, false)
      await activate(other, button(card(god.id), "Spiral"))
      for (const p of profiles) await p.waitFor(`!${card(god.id)} && !!${quest}`)
      assert.equal(ts.docs<{ re?: { message?: string }; text: string }>("message")
        .filter(m => m.re?.message === god.id && m.text === "Spiral").length, 1)

      // Sam's own reminder must not survive loss of decision rights, even on reconnect.
      await defer(other, question.id)
      if (hasImpact) await impact(other, [source.id, cover.id])
      ts.seed("project", { ...shared, owners: [] })
      const revoked = `!${quest} && !!${card("studio-note")} && !document.body.innerText.includes('Which editions?')`
      await other.waitFor(revoked)
      await state(remote, question.id, true)
      await page.setNetwork("offline")
      await page.eval("window.dispatchEvent(new Event('offline'))")
      await stop()
      for (const p of profiles) await p.eval(`globalThis.clockOffset = ${offset + day};
        sessionStorage.fixtureOffset = String(globalThis.clockOffset)`)
      await page.cdp("Page.setWebLifecycleState", { state: "frozen" })
      await start(offset + day)
      await page.cdp("Page.setWebLifecycleState", { state: "active" })
      await page.setNetwork("online")
      await page.eval("window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('pageshow'))")
      await remote.reload()
      await other.reload()
      await other.waitFor(revoked)
      for (const p of [page, remote]) {
        await state(p, question.id, false)
        assert.ok(await p.eval(`!${card(god.id)}`), "Settled God question stayed closed")
        if (hasImpact) await impact(p, [source.id, cover.id])
      }
      await checkDraft(page)
      assert.equal(await page.eval(`${picker}.value`), shared.id)
      assert.equal(await remote.eval(`${entries}[0]`), question.id, "Highest project precedes older Studio question")
      assert.deepEqual(ts.docs("quest"), before.quests)
      await capture(page, "returned")
      await defer(page, question.id)
      await activate(page, button(quest, "Send all answers"))
      for (const p of [page, remote]) await p.waitFor(`!${quest} && !${card(god.id)} && !!${picker}`)
      const answer = ts.get<Quest>("quest", source.id)?.questions?.[0]
      assert.equal(answer?.state, "answered")
      for (const text of ["Print", "Digital", draft]) assert.ok(answer?.answer?.includes(text))
      console.log(width + "px private Snooze, Return now, restart, remote reply, demotion, expiry and draft submission passed")
    })))
  } finally {
    await stop()
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
}
assert.deepEqual(missing, [], "Inbox Snooze unavailable at these widths")
assert.deepEqual(missingImpact, [], "Quest 102 Inbox impact missing at these widths. Cannot verify the blocked quest count and list during Snooze.")
