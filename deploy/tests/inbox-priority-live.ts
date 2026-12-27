/** Two independent owner profiles, a real live feed and an isolated store per width. */
import assert from "node:assert/strict"
import type { Quest, Question } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Unproven: Inbox priority browser and project-filter coverage (Chromium unavailable).")
  process.exit(0)
}

const projects = [
  { ...project, id: "alpha", name: "Alpha" },
  { ...project, id: "beta", name: "Beta" },
  { ...project, id: "gamma", name: "Gamma " + "long workspace name ".repeat(8) },
]
const at = Date.now() - 600_000
function questions(id: string, offset: number): Quest {
  const items = Array.from({ length: 15 }, (_, i): Question => ({
    id: id + i, n: i + 1, thread: id + i, server: "test", who: "leader",
    state: "open", kind: "asked", about: "other", at: at + offset * 100 + i,
    parts: [{ text: "Which edition for " + id + i + "?", choices: [] }],
  }))
  // Give the first two equal timestamps and reverse insertion order.
  items[1]!.at = items[0]!.at
  return { id, project: id, n: 1, title: "Print books", goal: "Print", at, round: 1,
    state: "working", questions: items.reverse() }
}
const quests = projects.flatMap(({ id }, i): Quest[] => [
  questions(id, i),
  { id: id + "-plan", project: id, n: 2, title: "Review books", goal: "Review",
    at: at - 100 + i, round: 1, state: "asking" },
])
const ids = (id: string) => Array.from({ length: 15 }, (_, i) => id + i)
const a = ids("alpha"), b = ids("beta"), c = ids("gamma")
const entries = `Array.from(document.querySelectorAll('.ib-item'), e =>
  e.hasAttribute('data-decision') ? e.dataset.quest : e.dataset.entry)`
const rank = (id: string) => `document.querySelector('select[data-priority-project="${id}"]')`
const button = `[...document.querySelectorAll('.ib-head button')].find(b =>
  /Project priorities/i.test(b.getAttribute('aria-label') || b.textContent))`
const tab = (n: number) => `document.querySelectorAll('.ib-filters [role=tab]')[${n}]`

async function expectList(page: Page, expected: string[]) {
  await page.waitFor(`JSON.stringify(${entries}) === '${JSON.stringify(expected)}'`, {
    label: "Inbox order " + expected.join(", "),
  })
}
async function openPriorities(page: Page) {
  await page.waitFor(`${button} && !${button}.disabled`)
  await page.eval(`${button}.click()`)
  await page.waitFor(`${rank("gamma")}?.getClientRects().length &&
    !document.querySelector(".app > main").getAnimations().length`)
  assert.ok(await page.eval(`document.documentElement.scrollWidth <= innerWidth &&
    [...document.querySelectorAll('select[data-priority-project]')].every(s => {
      const r = s.getBoundingClientRect()
      return r.left >= 0 && r.right <= innerWidth && r.height >= 44
    })`), "Priority controls fit the viewport with a long name")
}
async function change(page: Page, field: string, value: string) {
  await page.waitFor(`${field} && !${field}.disabled`)
  await page.eval(`(() => {
    const select = ${field}
    select.value = "${value}"
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })()`)
}

const editor = `document.querySelector('.ib-item[data-entry="gamma14"] textarea')`
const snapshot = `(() => {
  const field = ${editor}
  const card = field.closest('.ib-item')
  const rect = card.getBoundingClientRect()
  return { same: field === window.answerField, focused: field === document.activeElement,
    active: !!card.querySelector('[data-answering]'), value: field.value,
    selection: [field.selectionStart, field.selectionEnd, field.selectionDirection],
    scroll: document.querySelector('.ib-page').scrollTop, windowY: scrollY,
    position: [rect.left, rect.top], entries: ${entries} }
})()`

for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
  const app = await startIchor({ docs: [
    ...projects.map(doc => ({ kind: "project", id: doc.id, doc })),
    ...quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
  ] })
  const viewport = { width, height, mobile: width < 500, touch: width < 500 }
  try {
    await withPage({ viewport }, page => withPage({ viewport }, async remote => {
      await app.signIn(page, "inbox")
      await app.signIn(remote, "inbox")
      await expectList(page, [...a, ...b])
      await openPriorities(remote)
      await change(remote, rank("beta"), "2")
      await expectList(page, [...b, "beta-plan", ...a.slice(0, 14)])
      await change(remote, rank("gamma"), "1")
      const first = [...b, "beta-plan", ...c.slice(0, 14)]
      await expectList(page, first)
      await page.reload()
      await expectList(page, first)
      await page.eval(`${tab(2)}.click()`)
      await expectList(page, ["beta-plan", "gamma-plan", "alpha-plan"])
      await page.eval(`${tab(1)}.click()`)
      await expectList(page, [...b, ...c])

      // Keep the controls mounted to observe their live values. A click outside
      // the editor ends an answer, so focus the field after the sheet settles.
      await openPriorities(page)
      await page.waitFor(`${rank("gamma")}.value === "1"`)
      await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
      await page.eval(`(() => {
        const field = window.answerField = ${editor}
        field.scrollIntoView({ block: 'center', behavior: 'instant' })
        field.focus({ preventScroll: true })
      })()`)
      await page.cdp("Input.insertText", { text: "Keep this answer" })
      await page.eval("window.answerField.setSelectionRange(2, 9, 'backward')")
      await page.waitFor(`document.querySelector('.ib-item[data-entry="gamma14"] [data-answering]') !== null`)
      const before = await page.eval<{ same: boolean; focused: boolean; active: boolean; value: string; scroll: number; selection: unknown }>(snapshot)
      assert.ok(before.same && before.focused && before.active && before.scroll > 0)
      assert.equal(before.value, "Keep this answer")
      assert.deepEqual(before.selection, [2, 9, "backward"])

      const incoming = questions("beta", 1)
      incoming.questions!.push({ ...incoming.questions![0]!, id: "incoming", n: 16, thread: "incoming", at: at + 500 })
      app.ts.seed("quest", incoming)
      await remote.waitFor(`${entries}.includes("incoming")`)
      app.ts.seed("project", { ...project, id: "delta", name: "Delta" })
      await page.waitFor(`${rank("delta")}?.value === "0"`)
      assert.deepEqual(await page.eval(snapshot), before)
      await change(remote, rank("gamma"), "0")
      await page.waitFor(`${rank("gamma")}?.value === "0"`)
      assert.deepEqual(await page.eval(snapshot), before)
      const latest = [...b, "incoming", ...a, ...c]
      await page.eval(`(document.querySelector('.gk-sheet-close') ?? ${button}).click()`)
      await expectList(page, latest.slice(0, 30))
      await page.eval(`[...document.querySelectorAll('.ib-body button')].find(b => /Show 16 more/.test(b.textContent)).click()`)
      await expectList(page, latest)
      assert.equal(await page.eval(`${editor}.value`), "Keep this answer")

      // With settings closed, use the visible field and follow a notification
      // during the answer. Only the deliberate click on All releases the list.
      const point = await page.eval<[number, number]>(`(() => {
        const field = window.answerField = ${editor}
        field.scrollIntoView({ block: "center", behavior: "instant" })
        const r = field.getBoundingClientRect()
        const x = r.left + r.width / 2, y = r.top + r.height / 2
        if (document.elementFromPoint(x, y) !== field) throw Error("Answer field covered")
        return [x, y]
      })()`)
      if (viewport.touch) await page.tap(point)
      else await page.eval("window.answerField.focus()")
      await page.waitFor("document.activeElement === window.answerField")
      await page.eval("window.answerField.setSelectionRange(3, 7)")
      const visible = await page.eval(snapshot)
      await page.eval('location.hash = "inbox/alpha14"')
      await change(remote, rank("gamma"), "1")
      await expectList(remote, [...b, "incoming", "beta-plan", ...c.slice(0, 13)])
      await page.waitFor('!document.querySelector(".app[data-pending]") && !document.querySelector(".app > main").getAnimations().length')
      assert.deepEqual(await page.eval(snapshot), visible)
      await page.eval(`${tab(0)}.click()`)
      await page.waitFor(`${entries}[0] === "alpha14" && ${entries}[17] === "beta-plan" && ${entries}[18] === "gamma0"`)
      await change(remote, rank("gamma"), "0")
      await expectList(remote, [...b, "incoming", "beta-plan", ...a.slice(0, 13)])
      await page.eval('location.hash = "inbox"')
      await page.reload()
      await expectList(page, [...b, "incoming", "beta-plan", ...a.slice(0, 13)])
      const picker = `document.querySelector('.ib-head select:not([data-priority-project])')`
      const native = await page.eval<boolean>(`!!${picker}`)
      const available = native || await page.eval<boolean>(`[...document.querySelectorAll('.ib-head button, .ib-head [role=combobox]')]
        .some(el => /All projects/i.test(el.textContent))`)
      if (available) {
        if (native) await change(page, picker, "beta")
        else {
          // A custom picker restores the same per-owner preference on startup.
          await page.eval('localStorage.setItem("inbox-project:owner", "beta")')
          await page.reload()
        }
        await expectList(page, [...b, "incoming", "beta-plan"])
      } else console.log(width + "px project + type and hidden-project recovery unproven (picker absent).")
      await page.eval(`${tab(2)}.click()`)
      await expectList(page, available ? ["beta-plan"] : ["beta-plan", "alpha-plan", "gamma-plan"])
      await page.eval('location.hash = "inbox/gamma14"')
      await expectList(page, ["gamma14", ...b, "incoming", "beta-plan", ...a.slice(0, 12)])
      await page.waitFor(`document.querySelector('.ib-item')?.dataset.focused === "true" &&
        document.querySelector('.ib-page').scrollTop === 0`)
      if (available) {
        assert.equal(await page.eval('localStorage.getItem("inbox-project:owner")'), "beta")
        await page.eval('location.hash = "inbox"')
        await page.reload()
        await expectList(page, [...b, "incoming", "beta-plan"])
        console.log(width + "px project + type filtering and temporary hidden-link reveal passed.")
      }
      console.log(width + "px owner sessions, priority ties, active answer, pagination and notification passed.")
    }))
  } finally {
    await app.close()
  }
}
