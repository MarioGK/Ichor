// bun deploy/atlas-panel-focus.ts
import assert from "node:assert/strict"
import { madeUpWorld } from "./made-up-worlds.ts"
import { startBrowser, startIchor, type BrowserPage, type SeedDoc } from "./page.ts"

const { project, leaders, quests, tasks } = madeUpWorld({ cities: 1, quests: 10 })
const running = quests.find(q => q.state === "working" && !q.behind)!
const delivered = quests.find(q => q.state === "delivered")!
const task = tasks.find(t => t.quest === running.id)!
const now = Date.now()
const docs: SeedDoc[] = [
  { kind: "project", doc: project },
  { kind: "leader", doc: leaders[0]! },
  { kind: "quest", doc: { ...running, at: now - 600_000 } },
  { kind: "quest", doc: { ...delivered, ended: now } },
]
for (let n = 1; n <= 8; n++) {
  docs.push({ kind: "task", doc: {
    ...task, id: `worker-${n}`, n, title: `Work item ${n}`,
    run: { ...task.run!, thread: `thread-${n}`, started: now - (9 - n) * 60_000 },
  } })
}

// Locate by visible content and quest, independently of the restoration keys.
function row(section: string, id: string, work?: string) {
  const buttons = `[...document.querySelectorAll(".atlas-city-panel section")]
    .find(s => s.querySelector("h3").textContent === ${JSON.stringify(section)})
    ?.querySelectorAll('button[data-place="${id}"]')`
  return `Array.from(${buttons} ?? []).find(b => b.textContent.includes(${JSON.stringify(work ?? "")}))`
}

const more = 'document.querySelector(".atlas-city-panel .atlas-dev-more")'
const heading = 'document.querySelector(".atlas-sheet[data-kind=city] h2.atlas-sheet-title")'
const settle = 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'

async function enter(page: BrowserPage, element: string) {
  await page.eval(`(${element}).focus()`)
  assert.ok(await page.eval(`document.activeElement === (${element})`), element)
  await page.key("Enter")
}

async function check(page: BrowserPage, width: number, url: string, key: string) {
  // Deliver a task removal through the real live listener while its panel row is unmounted.
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args)
        if (new URL(this.url).pathname === "/live") window.liveSocket = this
      }
    }
  ` })
  await page.goto(`${url}/open/${encodeURIComponent(key)}`)
  await page.waitFor('document.querySelector(".app") && !document.querySelector(".gate")', "sign in", 15_000)
  await page.eval(`location.hash = "#w/${project.id}/city/interface"`)
  await page.waitFor(`${more} && location.pathname.endsWith("/city/interface")`, "city panel", 15_000)
  await page.eval(settle)
  const route = await page.eval<string>("location.href")

  async function openAndClose(section: string, id: string, work?: string, dismiss = "Escape") {
    const button = row(section, id, work)
    const label = `${width}px ${section} ${work ?? id} via ${dismiss}`
    await enter(page, button)
    await page.waitFor(`document.querySelector('.atlas-sheet[data-kind=quest][data-place="${id}"]')`, label)
    assert.equal(await page.eval("location.href"), route)
    if (dismiss === "remove") {
      await page.eval(`liveSocket.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ kind: "task", gone: "worker-7" })
      }))`)
      await page.eval(settle)
    }
    if (dismiss === "Close details") {
      await enter(page, `document.querySelector('.atlas-sheet button[aria-label="Close details"]')`)
    } else {
      await page.key("Escape")
    }
    await page.waitFor(heading, label)
    await page.eval(settle)
    assert.equal(await page.eval("location.href"), route)
    const expected = dismiss === "remove" ? heading : button
    if (dismiss === "remove") {
      assert.equal(await page.eval(`Boolean(${button})`), false)
      assert.equal(await page.eval(`Boolean(${row("Now", id, "Work item 8")})`), true)
    }
    const result = await page.eval(`(() => {
      const el = ${expected}
      if (!el || document.activeElement !== el) return document.activeElement.outerHTML.slice(0, 180)
      const r = el.getBoundingClientRect()
      const panel = el.closest(".atlas-sheet-body").getBoundingClientRect()
      return r.width > 0 && r.height > 0 && r.top >= Math.max(0, panel.top) - 1
        && r.bottom <= Math.min(innerHeight, panel.bottom) + 1
        && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    })()`)
    assert.equal(result, true, label)
    console.log(label, "focused and visible on", route)
  }

  await openAndClose("Now", running.id, "Work item 2")
  assert.ok(!await page.eval(`Boolean(${row("Now", running.id, "Work item 7")})`))
  await enter(page, more)
  await page.waitFor(row("Now", running.id, "Work item 7"), "expanded workers")
  await openAndClose("Now", running.id, "Work item 7")
  assert.equal(await page.eval(`${more}.getAttribute("aria-expanded")`), "true")
  await openAndClose("Next to go live", running.id)
  await openAndClose("Live today", delivered.id)
  await openAndClose("Now", running.id, "Work item 6", "Close details")
  await openAndClose("Now", running.id, "Work item 7", "remove")
}

const app = await startIchor({ docs })
try {
  const browser = await startBrowser()
  try {
    for (const width of [1440, 1900]) {
      const page = await browser.newPage({ width, height: 760, isolated: true })
      try {
        await check(page, width, app.url, app.key)
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser.close()
  }
} finally {
  await app.close()
}
