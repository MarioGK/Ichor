// bun deploy/atlas-panel-type.ts
import assert from "node:assert/strict"
import type { Quest, Task } from "../src/types.ts"
import { cityPath } from "../src/web/routes.ts"
import { madeUpWorld } from "./made-up-worlds.ts"
import { startBrowser, startIchor, type BrowserPage, type SeedDoc } from "./page.ts"

// A single quest in each city lets a phone tap open the transient sheet directly.
const { project, leaders, quests, tasks } = madeUpWorld({ cities: 3, quests: 3 })
const docs: SeedDoc[] = [{ kind: "project", doc: project }]
const fixtures = [14, 57, 115].map((n, i) => {
  const leader = leaders[i]!
  const id = `mw-q-${n}`
  const title = quests[i]!.title
  const quest: Quest = {
    ...quests[0]!, id, n, hero: leader.id, title, goal: `Build ${title} for phones and desktops.`,
    events: quests[0]!.events!.map(event => event.what === "leader" ? { ...event, who: leader.id } : event),
  }
  const builder = tasks[0]!
  const running: Task = {
    ...builder, id: `${id}-1`, quest: id, title: `Build ${title}`, brief: quest.goal,
    run: { ...builder.run!, thread: `th-${id}-1` },
  }
  const waiting: Task = {
    id: `${id}-2`, quest: id, n: 2, title: "Verify the result", brief: "Check on a phone.",
    after: [1], state: "waiting", tries: 0,
  }
  docs.push({ kind: "leader", doc: leader }, { kind: "quest", doc: quest },
    { kind: "task", doc: running }, { kind: "task", doc: waiting })
  return { n, id, key: leader.field.toLowerCase() }
})

const sheet = '.atlas-sheet[data-kind="quest"]'

async function openQuest(page: BrowserPage, fixture: typeof fixtures[number], mobile: boolean) {
  const { n, id, key } = fixture
  if (mobile) {
    const city = `document.querySelector('button.atlas-city[data-place="city:${key}"]')`
    await page.waitFor(`${city}?.getBoundingClientRect().width > 0`, `city for #${n}`)
    const [x, y] = await page.eval<[number, number]>(`(async () => {
      await document.fonts.ready
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const r = ${city}.getBoundingClientRect()
      return [r.left + r.width / 2, r.top + r.height / 2]
    })()`)
    await page.touchTap(x, y)
  } else {
    await page.eval(`location.hash = ${JSON.stringify(cityPath(project.id, key))}`)
    const row = `document.querySelector('.atlas-city-panel button[data-place="${id}"]')`
    await page.waitFor(`!!${row}`, `city panel row for #${n}`)
    await page.eval(`${row}.focus()`)
    await page.key("Enter")
  }
  await page.waitFor(`document.querySelector('${sheet}[data-place="${id}"] .atlas-sheet-num')?.textContent === "#${n}"`,
    `quest sheet #${n}`)
}

type Measurement = { label: string; count: string; labelPx: number; countPx: number; fits: boolean }

async function measure(page: BrowserPage, section: string) {
  return page.eval<Measurement>(`(async () => {
    await document.fonts.ready
    const sheet = document.querySelector('${sheet}')
    const body = sheet.querySelector('.atlas-sheet-body')
    const head = body.querySelector('.${section} > .gk-section-head')
    const label = head?.querySelector(':scope > span:not(.gk-num)')
    const count = head?.querySelector(':scope > span.gk-num')
    if (!label || !count) throw new Error('Missing ${section} label or count')
    head.scrollIntoView({ block: 'center', behavior: 'instant' })
    const row = head.getBoundingClientRect()
    const area = body.getBoundingClientRect()
    const inside = (r, box) => r.width > 0 && r.height > 0 &&
      r.left >= box.left - 0.5 && r.right <= box.right + 0.5 &&
      r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5
    const fits = inside(row, area) && row.left >= 0 && row.right <= innerWidth &&
      row.top >= 0 && row.bottom <= innerHeight && body.scrollWidth <= body.clientWidth &&
      [head, label, count].every(el =>
        el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
        inside(el.getBoundingClientRect(), row) &&
        el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)
    return {
      label: label.textContent.trim(), count: count.textContent.trim(), fits,
      labelPx: parseFloat(getComputedStyle(label).fontSize),
      countPx: parseFloat(getComputedStyle(count).fontSize),
    }
  })()`)
}

const failures: string[] = []
const app = await startIchor({ docs })
try {
  const browser = await startBrowser()
  try {
    for (const [width, height] of [[360, 640], [390, 844], [1440, 900]] as const) {
      const mobile = width < 600
      const page = await browser.newPage({ width, height, mobile })
      try {
        await page.goto(`${app.url}/open/${encodeURIComponent(app.key)}`)
        await page.waitFor('document.querySelector(".app") && !document.querySelector(".gate")', "sign-in", 15_000)
        await page.eval(`location.hash = "#w/${project.id}"`)
        await page.waitFor('document.querySelectorAll("button.atlas-city").length === 3', "Atlas world")
        assert.equal(await page.eval("innerWidth"), width)
        for (const fixture of fixtures) {
          await openQuest(page, fixture, mobile)
          for (const [section, expected] of [["gk-now", "At work"], ["gk-left", "Left"]] as const) {
            const m = await measure(page, section)
            const line = `${width}px #${fixture.n} ${m.label} ${m.labelPx}px / ${m.count} ${m.countPx}px fits=${m.fits}`
            console.log(line)
            if (m.label !== expected || !/^[1-9]\d*\b/.test(m.count) || !m.fits ||
                !(m.labelPx >= 12 && m.countPx >= 12)) failures.push(line)
          }
          await page.key("Escape")
          await page.waitFor(`!document.querySelector('${sheet}')`, "closed quest sheet")
        }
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
assert.equal(failures.length, 0, failures.join("\n"))
