/** SHOTS=/path/to/evidence bun deploy/tests/inbox-impact-page.ts
 * Copy just this file to the old checkout. Capture every baseline before failing. */
import assert from "node:assert/strict"
import { join } from "node:path"
import type { Quest, Question } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Unproven: Chromium unavailable for Inbox impact at 360, 390 and 1440px.")
  process.exit(0)
}

const at = Date.now() - 60_000
const reader = { id: "editor", name: "Editor", role: "guest", email: "editor@example.invalid", at }
const workspace = { ...project, members: [reader.id], owners: [reader.id] }
const spare = { ...workspace, id: "studio", name: "Studio" }
const privateProject = { ...project, id: "restricted", name: "Private press", members: [], owners: [] }
const leader = { thread: "edition", server: "fixture", model: "fixture", started: at, link: "" }
const question: Question = { id: "edition-choice", n: 1, who: "leader", thread: leader.thread,
  server: leader.server, at, kind: "asked", about: "other", state: "open",
  parts: [{ text: "Which edition should we publish?", choices: [] }] }
const source: Quest = { id: "edition", project: workspace.id, n: 1, title: "Choose an edition",
  goal: "Publish the guide", state: "planning", round: 1, at, leader, questions: [question],
  events: [{ what: "asks", at }] }
function held(id: string, n: number, title: string): Quest {
  return { id, project: workspace.id, n, title, goal: "Build on quest 1", at, round: 1, state: "planning",
    behind: [1], behindOwner: [1], wait: { key: "behind:1:o1", n: 1, cause: "quest", at },
    events: [{ what: "waits", cause: "quest", at }] }
}
const cover = held("cover", 2, "Prepare the cover for " + "InternationalEdition".repeat(6))
const index = held("index", 3, "Print the index")
const hidden = { ...held("private-print", 4, "Confidential printing"), project: privateProject.id }
const paper: Quest = { id: "paper", project: workspace.id, n: 5, title: "Order paper", goal: "Choose stock",
  state: "posted", round: 1, at }
const three = [cover.id, source.id, index.id]
const two = [cover.id, source.id]
const draft = "Use the illustrated edition."
const card = `document.querySelector('.ib-item[data-entry="${question.id}"]')`
const field = `${card}?.querySelector('textarea')`
const toggle = `(Array.from(${card}?.querySelectorAll('button,summary,[role=button]') ?? [])
  .find(b => b.textContent.includes('This answer unblocks')))`
const label = (n: number) => `${toggle}?.textContent.trim() === "This answer unblocks ${n} quests"`
const rows = `(() => {
  const button = ${toggle}
  if (!button) return []
  const list = document.getElementById(button.getAttribute("aria-controls")) ?? button.closest("details") ?? button.parentElement
  return [...list.querySelectorAll('a[href*="/quest/"]')].filter(a => a.getClientRects().length)
    .map(a => a.hash).sort()
})()`

async function activate(page: Page, target: string, touch: boolean) {
  const point = await page.eval<[number, number]>(`(() => {
    const el = ${target}
    el.scrollIntoView({ block: "center", behavior: "instant" })
    const r = el.getBoundingClientRect()
    const p = [r.left + r.width / 2, r.top + r.height / 2]
    if (!el.contains(document.elementFromPoint(...p)) || r.height < 44 || r.left < 0 || r.right > innerWidth)
      throw Error("Covered or undersized " + el.tagName + " " + JSON.stringify(r))
    if (!${touch}) el.focus({ preventScroll: true })
    return p
  })()`)
  if (touch) await page.tap(point)
  else if (target === toggle) await page.press("Enter")
}

const missing: number[] = []
for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
  const viewport = { width, height, mobile: width < 500, touch: width < 500 }
  const app = await startIchor({
    docs: [
      { kind: "user", id: reader.id, doc: reader },
      ...[workspace, spare, privateProject].map(doc => ({ kind: "project", id: doc.id, doc })),
      ...[source, cover, index, paper, hidden].map(doc => ({ kind: "quest", id: doc.id, doc })),
    ],
    beforeStart(_, ts) { ts.seedSession({ token: reader.id, user: reader.id, email: reader.email }) },
  })
  try {
    await withPage({ viewport }, async page => {
      async function capture(stage: string) {
        await page.eval("document.fonts.ready.then(() => true)")
        assert.ok(await page.eval(`document.documentElement.scrollWidth <= innerWidth &&
          document.querySelector('.ib-page').scrollWidth <= document.querySelector('.ib-page').clientWidth &&
          !document.querySelector('.ib-page').innerHTML.includes("${hidden.id}") &&
          !document.body.innerText.includes("${hidden.title}")`), width + "px overflow or private quest")
        if (process.env.SHOTS) {
          const path = join(process.env.SHOTS, `inbox-impact-${stage}-${width}.png`)
          await page.shot(path)
          console.log(path)
        }
      }
      async function check(ids: string[], stage: string) {
        await page.waitFor(label(ids.length), { label: width + "px " + stage + " count" })
        const actual = await page.eval<string[]>(rows)
        assert.deepEqual(actual, ids.map(id => `#w/${workspace.id}/quest/${id}`).sort(), stage)
        assert.ok(await page.eval(`${field} === window.editor && document.activeElement === window.editor &&
          window.editor.value === ${JSON.stringify(draft)}`), stage + " changed the active draft")
        console.log(width + "px", stage, actual.length, actual.join(", "), "excluded", hidden.id)
        await capture(stage)
      }
      await page.cdp("Network.setCookie", { name: "ichor", value: reader.id, url: app.url })
      await page.goto(app.url + "/#inbox")
      await page.waitFor(`!!${field} && !document.querySelector('.app > main').getAnimations().length`)
      if (!await page.eval(`!!${toggle}`)) {
        await capture("before")
        console.log(width + "px", question.id, "no impact control for", three.join(", "))
        missing.push(width)
        return
      }
      await page.waitFor(label(3))
      await capture("collapsed")
      await activate(page, toggle, viewport.touch)
      await page.waitFor(`${rows}.length === 3`)
      await capture("expanded")
      await activate(page, field, viewport.touch)
      await page.eval(`window.editor = ${field}; true`)
      await page.cdp("Input.insertText", { text: draft })
      await page.waitFor(`!!${card}?.querySelector('[data-answering]')`)
      await check(three, "three")
      app.ts.seed("quest", { ...index, after: [paper.n] })
      await check(two, "two")
      app.ts.seed("quest", index)
      await check(three, "blocker-removed")
      await page.eval('window.dispatchEvent(new Event("offline"))')
      await page.waitFor(`!!${card}?.querySelector('[data-answer-offline]')`)
      assert.ok(app.ts.remove("quest", index.id))
      await page.eval('window.dispatchEvent(new Event("online"))')
      await page.waitFor(`!!${field} && !document.querySelector('.gt-connection,[data-answer-offline]')`, { timeout: 20_000 })
      await check(two, "reconnected")
      app.ts.seed("quest", { ...source, after: [paper.n] })
      await page.waitFor(`!!${field} && !${toggle} && !${card}.innerText.includes("Prepare the cover")`)
      await capture("zero")
      app.ts.seed("quest", source)
      await page.waitFor(label(2))
      app.ts.seed("project", { ...workspace, members: [], owners: [] })
      await page.waitFor(`!!document.querySelector('.ib-empty') && !${card} && !document.body.innerText.includes("This answer unblocks")`)
      assert.ok(!await page.eval(`document.body.innerText.includes("${source.title}")`))
      app.ts.seed("project", workspace)
      await page.waitFor(label(2))
      await page.reload()
      await page.waitFor(`${field}?.value === ${JSON.stringify(draft)} && ${label(2)} &&
        !document.querySelector(".app > main").getAnimations().length`)
      console.log(width + "px", question.id, "zero matches, access revoked, restored draft after reload")
      await activate(page, toggle, viewport.touch)
      await page.waitFor(`${rows}.length === 2`)
      await activate(page, field, viewport.touch)
      await page.cdp("Input.insertText", { text: " Revised." })
      const revised = await page.eval<string>(`${field}.value`)
      assert.ok(revised.includes("Revised."))
      const key = "ichor:qdraft:" + JSON.stringify([reader.id, question.id])
      await page.waitFor(`sessionStorage.getItem('${key}') === ${JSON.stringify(revised)}`)
      app.ts.seed("quest", { ...source, questions: [{ ...question, state: "answered", by: "owner", answer: "Digital" }] })
      // The active editor stays available for copying until the reader chooses Done.
      const warning = `${card}?.querySelector('.gask-status')`
      await page.waitFor(`${warning}?.textContent.includes("changed or closed") &&
        !${card}.querySelector('[data-inbox-impact]')`)
      assert.equal(await page.eval(`${field}.value`), revised)
      assert.equal(await page.eval(`${field}.form.querySelector('button[type="submit"]')?.disabled`), true)
      await capture("settled")
      await page.eval(`${warning}.querySelector('button').click()`)
      await page.waitFor(`!${card} && !!document.querySelector('.ib-empty')`)
      assert.equal(await page.eval(`sessionStorage.getItem('${key}')`), revised)
      assert.equal(app.ts.get<Quest>("quest", source.id)?.questions?.[0]?.answer, "Digital")
      console.log(width + "px", question.id, "external answer retained, stale card removed, draft preserved")
    })
  } finally {
    await app.close()
  }
}
assert.deepEqual(missing, [], "Missing Inbox impact control at these widths")
