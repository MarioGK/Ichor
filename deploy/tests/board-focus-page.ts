/** An action must be in reach, and leaving a filtered row must keep its unsent words. */
import assert from "node:assert/strict"
import { fakeLive } from "../fake-live.ts"
import { byKey, leaders, NOW, project, tasks } from "../made-up.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  if (process.argv.includes("--require-browser")) throw Error("Board interaction checks need Chromium")
  console.log("Board interaction checks unproven. Chromium is unavailable.")
  process.exit(0)
}

const choice = byKey.question_choices!
const release = byKey.push_ask!
const running = byKey.working_tasks!
const older = { ...byKey.delivered_3!, at: NOW - 3 * 86_400_000, ended: NOW - 2 * 86_400_000 }
const row = (id: string) => `.gb-row[data-quest="${id}"]`
const tab = (state: string) => `.gb-ftab[data-group="${state}"]`
const get = (css: string) => `document.querySelector(${JSON.stringify(".gb-root " + css)})`
const change = row(release.id) + ' [data-move="change"]'
const editor = row(release.id) + ' textarea[aria-label="What to change"]'
const draft = "Keep the page number visible while reading."

async function exercise(page: Page, width: number) {
  const phone = width < 760
  const height = width === 360 ? 740 : phone ? 844 : 900
  const offset = Date.now() - NOW
  const quests = [choice, release, running, older]
  const live = await fakeLive(JSON.parse(JSON.stringify({
    project: [project], leader: leaders, quest: quests, task: tasks.filter(t => quests.some(q => q.id === t.quest)),
  }, (_, v) => typeof v === "number" && v > 1e12 && v < 2e12 ? v + offset : v)))
  const ready = (css: string) => page.waitFor(`!!${get(css)}?.getClientRects().length`, { label: css })
  const activate = async (css: string) => {
    await ready(css)
    await page.eval(`${get(css)}.scrollIntoView({block:"center",behavior:"instant"})`)
    const point = await page.waitFor<{ x: number; y: number }>(`(() => {
      const el = ${get(css)}, box = el.getBoundingClientRect()
      const x = box.left + box.width / 2, y = box.top + box.height / 2
      return box.height >= 44 && el.contains(document.elementFromPoint(x, y)) && {x, y}
    })()`, { label: css + " visible and in reach" })
    if (phone) await page.tap(point)
    else {
      await page.eval(`${get(css)}.focus()`)
      await page.press("Enter")
    }
  }
  const openChange = async () => {
    await activate(row(release.id) + " .gb-row-main")
    await activate(change)
    await ready(editor)
  }
  const type = async (css: string, text: string) => {
    await page.eval(`${get(css)}.focus()`)
    await page.cdp("Input.insertText", { text })
    await page.waitFor(`${get(css)}.value === ${JSON.stringify(text)}`, { label: css + " has text" })
  }
  try {
    await page.setViewport({ width, height, scale: 1, mobile: phone, touch: phone })
    await page.goto(live.url + "/lantern/board")
    const question = row(choice.id) + " .gqopt-btn"
    await ready(question)
    await page.eval("document.fonts.ready.then(() => true)")
    const first = await page.eval<{ bottom: number; boundary: number; overflow: number; covered: boolean; badTargets: string[]; unreadableCounts: string[] }>(`(() => {
      const el = ${get(question)}, rect = el.getBoundingClientRect()
      const panel = el.closest(".gb-panel"), bar = document.querySelector(".mn-phonebar")
      const root = el.closest(".gb-shell")
      const badTargets = [...root.querySelectorAll("summary,button,input,textarea,select,a")].filter(t => {
        const h = t.getBoundingClientRect().height
        return h && (h < 44 || (t.matches("input,textarea,select") && parseFloat(getComputedStyle(t).fontSize) < 16))
      }).map(t => t.className)
      const unreadableCounts = [...root.querySelectorAll(".gb-state-tabs .gb-ftab-n")].filter(n => {
        const style = getComputedStyle(n)
        return !n.textContent.trim() || style.color === style.backgroundColor || n.scrollWidth > n.clientWidth + 1
      }).map(t => t.textContent)
      return { bottom: Math.ceil(rect.bottom), boundary: bar?.offsetHeight ? bar.getBoundingClientRect().top : innerHeight,
        overflow: Math.max(panel.scrollWidth - panel.clientWidth, document.documentElement.scrollWidth - innerWidth),
        covered: !el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
        badTargets, unreadableCounts }
    })()`)
    assert.deepEqual(first.badTargets, [])
    assert.deepEqual(first.unreadableCounts, [])
    assert.ok(first.bottom <= first.boundary && !first.covered, "the first answer should be visible on arrival")
    assert.equal(first.overflow, 0)
    assert.equal(await page.eval(`${get(row(choice.id))}.innerText.split(${JSON.stringify(choice.title)}).length - 1`), 1)
    assert.equal(await page.eval(`${get(row(choice.id))}.querySelectorAll("a.gb-open-link").length`), 2)

    await activate(tab("done"))
    await ready(row(older.id))
    assert.equal(await page.eval(`!!${get(".gb-done-toggle")}`), false, "Done already shows all matches")
    await activate(tab("run"))
    await ready(row(running.id))
    await page.waitFor(`!${get(row(choice.id))}`)
    const reset = ".gb-filter-inputs .gk-btn"
    assert.equal(await page.eval(`!!${get(reset)}`), false)
    await type(".gb-search", "weekly")
    await ready(reset)
    await activate(".gb-search-clear")
    await ready(tab("run") + '[aria-pressed="true"]')
    await page.waitFor(`!${get(reset)}`)
    await type(".gb-search", "no-such-quest")
    await ready(".gk-empty button")
    assert.equal(await page.eval(`!!${get(reset)}`), false)
    await activate(".gk-empty button")
    await ready(tab("all") + '[aria-pressed="true"]')
    assert.equal(await page.eval(`${get(".gb-search")}.value`), "")

    await openChange()
    await type(editor, draft)
    await activate(tab("run"))
    await page.waitFor(`!${get(row(release.id))}`)
    await activate(tab("all"))
    await openChange()
    assert.equal(await page.eval(`${get(editor)}.value`), draft)
    await page.reload()
    await openChange()
    assert.equal(await page.eval(`${get(editor)}.value`), draft)
    const writes = () => live.orders.filter(o => o.order === "quest" || o.order === "answer")
    assert.deepEqual(writes(), [], "opening or filtering cannot release work or answer a question")
    await activate(row(release.id) + ' .gb-inline-form button[type="submit"]')
    await page.waitFor(`!${get(editor)}`)
    await activate(change)
    await ready(editor)
    assert.equal(await page.eval(`${get(editor)}.value`), "", "a sent change must not return")
    assert.deepEqual(writes().map(o => [o.id, o.what, o.text]), [[release.id, "say", draft]])

    const longName = "SableOfTheWesternLakes".repeat(4)
    live.change("leader", release.hero!, { name: longName })
    await activate(".gb-progress > summary")
    await page.waitFor(`${get(".gb-progress[open]")}?.innerText.includes(${JSON.stringify(longName)})`)
    assert.ok(await page.eval(`(() => {
      const panel = document.querySelector(".gb-panel")
      return panel.scrollWidth === panel.clientWidth && document.documentElement.scrollWidth === innerWidth
    })()`), "long specialty pushed the progress panel past the edge")
    await activate(".gb-progress > summary")

    const limited = byKey.working_wants!
    live.say("quest", {
      ...limited, wants: { ...limited.wants!, models: [{ model: "foundry/A-Really-Long-Model-Name-40-Characters-Loud:high" }] },
    })
    const model = row(limited.id)
    await ready(model + " [data-main-button]")
    await page.eval(`${get(model)}.scrollIntoView({ block: "center", behavior: "instant" })`)
    await page.waitFor(`(() => {
      const card = ${get(model)}, title = card.querySelector(".gb-row-title"), label = card.querySelector("[data-main-button] .gk-btn-label")
      return title.clientWidth >= 120 && title.scrollHeight <= title.clientHeight + 1 && label.scrollWidth <= label.clientWidth + 1
    })()`, { label: "readable quest title and long model action" })
    console.log(width, "px", JSON.stringify(first), "filters, long names, draft after filtering and reload, one explicit change, no approval")
  } catch (error) {
    console.error(width, await page.eval(`document.querySelector(".gb-root")?.innerText.slice(0, 860) || document.body.innerText.slice(0, 180)`))
    throw error
  } finally { live.close() }
}

await withPage(async page => {
  for (const width of [360, 390, 1440]) await exercise(page, width)
})
