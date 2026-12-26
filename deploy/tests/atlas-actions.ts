import assert from "node:assert/strict"
import type { Quest } from "../../src/types.ts"
import { leaders, project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage } from "../page.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  // The full suite also runs on hosts without browsers. A focused proof must run Chromium.
  if (process.env.ICHOR_TEST === "1") {
    console.log("Atlas actions skipped (no Chromium found).")
    process.exit(0)
  }
  throw new Error("Atlas actions require Chromium. Set ICHOR_CHROME to its executable.")
}

const quests: Quest[] = Array.from({ length: 10 }, (_, i) => ({
  id: `request-${i + 1}`,
  n: i + 1,
  project: project.id,
  hero: leaders[0]!.id,
  title: `Repair ${i + 1} — Restore the complete delivery history for every workspace after reconnecting to a slow server`,
  goal: "Recover all entries.",
  state: "stuck",
  round: 1,
  at: Date.now(),
}))

async function measure(page: BrowserPage, width: number) {
  return page.eval<{ x: number; y: number; heights: number[] }>(`(async () => {
    await document.fonts.ready
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    function check(ok, message) {
      if (!ok) throw new Error("${width}px: " + message)
    }
    check(innerWidth === ${width}, "wrong viewport")
    for (const selector of ["html", "body", "main.atlas", ".atlas-head", ".atlas-needs-bar", ".atlas-needs-list", ".atlas-needs .atlas-need"]) {
      const el = document.querySelector(selector)
      check(el.scrollWidth <= el.clientWidth, selector + " overflows horizontally")
    }

    const buttons = [...document.querySelectorAll(".atlas-head-icon, .atlas-needs .atlas-need-act, .atlas-needs-more")]
    check(buttons.length === 4, "expected four controls")
    const names = ["All Gods", "Settings of the workspace", "Try again", "+9 more"]
    const boxes = buttons.map((button, i) => {
      const name = names[i]
      const r = button.getBoundingClientRect()
      check(button.matches("button:enabled") && button.checkVisibility({opacityProperty: true, visibilityProperty: true}), name + " hidden or disabled")
      check(r.height >= 44 && r.width >= 44, name + " measures " + r.width + " × " + r.height)
      check(r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, name + " outside viewport")
      for (const dy of [0.5, r.height / 2, r.height - 0.5]) {
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + dy)
        check(button.contains(hit), name + " obstructed at " + dy)
      }
      if (i < 2) {
        check(button.getAttribute("aria-label") === name, "missing " + name)
      } else {
        const label = button.querySelector(".gk-btn-label")
        check(label.textContent === name, "expected accessible text " + name + ", got " + label.textContent)
        check(label.innerText === name.toUpperCase(), "expected visible " + name.toUpperCase() + ", got " + label.innerText)
        const range = document.createRange()
        range.selectNodeContents(label)
        const text = range.getBoundingClientRect()
        const box = label.getBoundingClientRect()
        check(text.width > 0 && text.height > 0 && range.getClientRects().length === 1, name + " missing or wrapped")
        check(label.scrollWidth <= label.clientWidth && label.scrollHeight <= label.clientHeight &&
          text.left >= box.left - 0.5 && text.right <= box.right + 0.5 &&
          box.left >= r.left && box.right <= r.right && box.top >= r.top && box.bottom <= r.bottom,
          name + " clipped: " + text.width + "px in " + box.width + "px")
      }
      return r
    })
    for (const [i, a] of boxes.entries()) {
      for (const b of boxes.slice(i + 1)) {
        check(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, "overlapping controls")
      }
    }
    const [, , action, more] = boxes
    check(action.right <= more.left && Math.abs(action.top - more.top) < 1, "actions must sit side by side")
    check(document.querySelector(".atlas-need-title").clientWidth >= 44, "title squeezed out")
    check(document.querySelector(".atlas-stage").clientHeight > 0, "map squeezed out")
    return { x: more.left + more.width / 2, y: more.top + more.height / 2, heights: boxes.map(r => r.height) }
  })()`)
}

const app = await startIchor({
  docs: [
    { kind: "project", doc: project },
    { kind: "leader", doc: leaders[0]! },
    ...quests.map(doc => ({ kind: "quest", doc })),
  ],
})
try {
  const browser = await startBrowser({ chromeBin })
  try {
    for (const [width, height] of [[360, 640], [390, 844], [1440, 900]] as const) {
      const mobile = width !== 1440
      const page = await browser.newPage({ width, height, mobile })
      try {
        await page.goto(`${app.url}/open/${encodeURIComponent(app.key)}`)
        await page.waitFor('document.querySelector(".app") && !document.querySelector(".gate")', "sign-in", 15_000)
        await page.eval(`location.hash = "#w/${project.id}"`)
        await page.waitFor('document.querySelector(".atlas-citadel") && document.querySelector(".atlas-needs-more")', "Atlas requests", 15_000)
        const { x, y, heights } = await measure(page, width)
        if (mobile) await page.touchTap(x, y)
        else await page.mouseClick(x, y)
        await page.waitFor(`(() => {
          const rows = document.querySelectorAll(".atlas-needs-sheet-list .atlas-need-open")
          if (rows.length !== 10) return false
          const r = rows[0].getBoundingClientRect()
          return rows[0].contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
        })()`, "ten requests with the first reachable")
        const titles = await page.eval<string[]>(`[...document.querySelectorAll(".atlas-needs-sheet-list .atlas-need-title")].map(el => el.textContent)`)
        assert.deepEqual(titles, quests.map(q => q.title).reverse())
        console.log(`Chromium ${width}×${height}: heights ${heights.join(", ")}px, Try again and +9 more fit, no overflow, ${mobile ? "tap" : "click"} opened 10 requests.`)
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
