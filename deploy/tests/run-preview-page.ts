/** On the base checkout use --before for screenshots alone. --shots=DIR overrides the shared output folder. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Habit, Message, Routine, Schedule, When } from "../../src/types.ts"
import { ALL_DAYS, nextRun, WEEKDAYS } from "../../src/when.ts"
import { fakeTs } from "../fake-ts.ts"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

// Ichor also runs the same proof command against the old tree. Capture that evidence before failing.
const baselineOnly = process.argv.includes("--before")
const before = baselineOnly || !existsSync(join(import.meta.dir, "../../src/web/game/run-preview.tsx"))
const shots = process.argv.find(a => a.startsWith("--shots="))?.slice(8) || join(homedir(), "ichor/shots")
if (!findChromium()) {
  if (process.argv.includes("--require-browser")) throw new Error("Chromium required for routine preview proof")
  console.log("Skipping routine preview browser check (no Chromium)")
  process.exit(0)
}

const ny = "America/New_York"
const daily = (at: string): When => ({ days: [...ALL_DAYS], at })
const saved = { on: false, tz: "UTC", when: daily("07:45") }
const at = Date.parse("2026-02-01T12:00Z")
const habit: Habit = { ...saved, id: "weekly", project: project.id, text: "Review open work", by: "owner", at, last: at }
const memory: Schedule = { ...saved, id: "memory", from: at, last: at }
const history: Message = { id: "previous", project: project.id, habit: habit.id, text: habit.text, by: "owner", from: "you", note: "done", at }
const care: Routine = { id: "previous-care", project: project.id, kind: "tidy", state: "done", at, ended: at + 1000 }
const editors = {
  new: [".sched-create", ".routine-create[open] .habit-form"],
  wish: [".routine-row", ".habits .habit-form", "Edit"],
  memory: ["[data-schedule=memory]", "[data-schedule=memory] .sched-editor", "Change time"],
} as const
type Scenario = { name: string; editor: keyof typeof editors; start: string; zone: string; when: When; note: RegExp }
const scenarios: Scenario[] = [
  { name: "spring", editor: "new", start: "2026-03-07T05:00Z", zone: ny, when: daily("02:30"),
    note: /02:30.*doesn.t exist.*first available minute/i },
  { name: "fall", editor: "wish", start: "2026-10-31T04:00Z", zone: ny, when: daily("01:30"),
    note: /01:30 occurs twice.*only the first occurrence/i },
  { name: "skipped", editor: "memory", start: "2011-12-29T10:00Z", zone: "Pacific/Apia", when: daily("09:00"),
    note: /skipped 2011-12-30.*start of the next day/i },
  { name: "weekdays", editor: "wish", start: "2026-03-06T13:00Z", zone: ny, when: { days: [...WEEKDAYS], at: "09:00" },
    note: /Sat, Sun not selected/i },
  // 02:10 moves to 03:00, twenty elapsed minutes after 01:40, clearing the 15-minute minimum.
  { name: "window", editor: "memory", start: "2026-03-08T06:40Z", zone: ny,
    when: { days: [...ALL_DAYS], every: 30, from: "01:40", to: "03:40" }, note: /02:10.*first available minute/i },
]

// Install before app scripts. Keep timers, the service and the test runner on real time.
const instrument = `
  window.anchor = ${Date.parse(scenarios[0]!.start)}
  window.Date = new Proxy(Date, {
    construct: (D, args) => Reflect.construct(D, args.length ? args : [window.anchor]),
    get: (D, key) => key === "now" ? () => window.anchor : D[key]
  })
  window.snapshots = 0
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args)
      this.addEventListener("message", e => {
        if (typeof e.data === "string" && e.data.startsWith("{") && "hello" in JSON.parse(e.data)) {
          window.liveSocket = this
          window.snapshots++
        }
      })
    }
    send(data) {
      if (typeof data === "string" && data.startsWith("{")) {
        const {order} = JSON.parse(data)
        if (order) sessionStorage.previewOrders = JSON.stringify([...JSON.parse(sessionStorage.previewOrders || "[]"), order])
      }
      super.send(data)
    }
  }
`

async function compare(page: Page, form: string, scenario: Scenario) {
  const { name, zone, start, when, note } = scenario
  const preview = `${form}.querySelector('[data-run-preview]')`
  await page.waitFor(`${preview}?.querySelectorAll('time').length === 3`, { label: name + " three proposed runs" })
  const visible = await page.eval<string>(`${preview}.innerText.replace(/\\s+/g, ' ')`)
  assert.ok(visible.includes(zone), visible)
  assert.match(visible, /proposed.*paused/i)
  const notes = await page.eval<string[]>(`[...${preview}.querySelectorAll('time')].map(t =>
    t.closest('li').querySelector('.run-preview-note')?.innerText || "")`)
  const explained = name === "window" ? 0 : 1
  assert.match(notes[explained]!, note)
  assert.deepEqual(notes.filter((_, i) => i !== explained), ["", ""])
  const rows = await page.eval<{ iso: string; text: string }[]>(`[...${preview}.querySelectorAll('time')].map(t => ({
    iso: t.dateTime, text: t.checkVisibility() ? t.innerText : ""
  }))`)
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, weekday: "short", year: "numeric", month: "short", day: "numeric",
    hourCycle: "h23", hour: "2-digit", minute: "2-digit", timeZoneName: "longOffset",
  })
  let after = Date.parse(start)
  for (const row of rows) {
    after = nextRun(when, zone, after)
    const iso = new Date(after).toISOString()
    const p = Object.fromEntries(clock.formatToParts(after).map(part => [part.type, part.value]))
    const date = `${p.weekday}, ${p.day} ${p.month} ${p.year}`
    const time = `${p.hour}:${p.minute}`
    const offset = p.timeZoneName!.replace("GMT", "")
    console.log(name, zone, start, "display", row, "scheduler", date, time, offset, iso)
    assert.equal(row.iso, iso)
    const text = row.text.replace(/−/g, "-")
    assert.equal(text, `${date}, ${time} UTC${offset}`)
  }
  console.log(name, visible)
}

async function exercise(page: Page, scenario: Scenario, unchanged: (stage: string) => Promise<void>) {
  const { editor, when, zone, start, name } = scenario
  const [container, selector, label] = editors[editor]
  const form = `document.querySelector('${selector}')`
  const field = (css: string, index = 0) => `${form}.querySelectorAll('${css}')[${index}]`
  const button = (root: string, text: string) => `[...${root}.querySelectorAll('button')].find(b => b.textContent.trim() === '${text}')`
  const open = async () => {
    const root = `document.querySelector('${container}')`
    await page.eval(`${label ? button(root, label) : root}.click()`)
    await page.waitFor(`!!${form}`)
  }
  const close = async () => {
    const cancel = editor === "new" ? 'document.querySelector(".routine-create[open] .gk-sheet-close")' : button(form, "Cancel")
    await page.eval(`${cancel}.click()`)
    await page.waitFor(`!${form}`)
  }
  const fill = async (target: string, value: string) => {
    await page.eval(`(() => {
      const el = ${target}
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, ${JSON.stringify(value)})
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }))
    })()`)
    await page.waitFor(`${target}.value === ${JSON.stringify(value)}`)
  }
  const tz = field("input[list]")
  const wish = field('input[placeholder="Tell me what is open"]')
  const time = field("input[type=time]")
  const days = `[...${form}.querySelectorAll(".habit-day")].flatMap((b,i) => b.getAttribute("aria-pressed") === "true" ? [i] : [])`
  const draft = () => page.eval(`[...${form}.querySelectorAll('input,select')].map(el => el.value).concat(${days})`)

  await page.waitFor('!!document.querySelector(".routine-row[data-off]") && !!document.querySelector("[data-schedule=memory][data-off]")')
  await page.eval(`window.anchor = ${Date.parse(start)}`)
  await unchanged(name + " before")
  await open()
  const original = await draft()
  if (editor !== "memory") await fill(wish, "List open reviews")
  const selected = await page.eval<number[]>(days)
  for (const i of ALL_DAYS) {
    if (selected.includes(i) !== when.days.includes(i)) await page.eval(`${field(".habit-day", i)}.click()`)
  }
  if ("at" in when) await fill(time, when.at)
  else {
    await fill(field(".two select"), "minutes")
    await fill(field("input[type=number]"), String(when.every))
    await fill(time, when.from!)
    await fill(field("input[type=time]", 1), when.to!)
  }
  await fill(tz, zone)
  if (!before) {
    await compare(page, form, scenario)
    await fill(tz, "Invalid/Zone")
    await page.waitFor(`${form}.querySelector('[role=alert]')?.innerText.includes("time zone") &&
      !${form}.querySelector('[data-run-preview] time') && ${field("button[type=submit]")}.disabled`)
    await fill(tz, zone)
    await compare(page, form, scenario)
  }
  const edited = await draft()
  assert.notDeepEqual(edited, original)
  await unchanged(name + " editing")
  for (const width of [360, 390, 1440]) {
    await page.setViewport({ width, height: 844, mobile: width < 1000 })
    await page.eval(`document.fonts.ready.then(() => ${tz}.scrollIntoView({ block: "center", behavior: "instant" }))`)
    await Bun.sleep(200)
    const file = join(shots, `run-preview-${before ? "before" : "after"}-${name}-${width}.png`)
    await page.shot(file)
    console.log(file)
    assert.ok(await page.eval(`document.documentElement.scrollWidth <= innerWidth && ${form}.scrollWidth <= ${form}.clientWidth`), file)
  }
  // A live snapshot refresh must preserve the mounted draft. A full reload below reads saved values.
  const count = await page.eval<number>("window.snapshots")
  await page.eval("window.liveSocket.close()")
  await page.waitFor(`window.snapshots > ${count} && !document.querySelector(".sched-offline")`)
  assert.deepEqual(await draft(), edited)
  if (!before) await compare(page, form, scenario)
  await close()
  await unchanged(name + " cancelled")
  await open()
  assert.deepEqual(await draft(), editor === "new" ? edited : original)
  await close()
  await page.reload()
  await page.waitFor('!!document.querySelector(".routine-row[data-off]")')
  if (editor !== "new") {
    await open()
    assert.deepEqual(await draft(), original)
    await close()
  }
  await unchanged(name + " reloaded")
}

// Use the fixture's environment override to enable mutation tracking, including writes later undone.
const store = fakeTs({ trackMutations: true })
try {
  // A returning owner already has a delivery watermark, so first sign-in sends no feast order.
  store.seed("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at, feast: 0 })
  store.seed("project", project)
  store.seed("habit", habit)
  store.seed("schedule", memory)
  store.seed("message", history)
  store.seed("routine", care)
  const app = await startIchor({ env: store.env })
  try {
    await withPage({ viewport: "phone" }, async page => {
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: instrument })
      await page.cdp("Emulation.setTimezoneOverride", { timezoneId: "UTC" })
      await app.signIn(page, "schedules")
      await page.waitFor('!!document.querySelector(".routine-row[data-off]")')
      const kinds = ["schedule", "habit", "routine", "message", "project", "quest", "task", "leader"]
      const snapshot = () => Object.fromEntries(kinds.map(k => [k, store.docs(k)]))
      const initial = snapshot()
      const writes = () => kinds.flatMap(k => store.mutations(k))
      const initialWrites = writes().length
      async function unchanged(stage: string) {
        const orders = await page.eval<string[]>('JSON.parse(sessionStorage.previewOrders || "[]")')
        const mutations = writes().length - initialWrites
        const current = snapshot()
        console.log(stage, { orders, mutations, messages: current.message!.length, careRuns: current.routine!.length })
        assert.deepEqual(orders, [], stage + " unexpected order")
        assert.equal(mutations, 0, stage + " persisted writes")
        assert.deepEqual(current, initial, stage + " settings, history or dispatch changed")
      }
      for (const scenario of scenarios) await exercise(page, scenario, unchanged)
      if (before && !baselineOnly) assert.fail("Baseline captured. The schedule editor lacks the three-run preview.")
      console.log("0 orders, 0 persisted mutations, 0 dispatches across all five drafts")
    })
  } finally {
    await app.close()
  }
} finally {
  await store.close()
}
