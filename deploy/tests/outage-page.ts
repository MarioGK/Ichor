/** Reproduce TerraScale's two approvals and a stopped Ichor without touching any real quest. */
import assert from "node:assert/strict"
import { project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor } from "../page.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Outage page skipped (no Chromium installed).")
  process.exit(0)
}
const p = { ...project, name: "TerraScale", live: undefined }
const docs = [99, 194].map(n => ({ kind: "quest" as const, doc: {
  project: p.id, id: "ready" + n, n, at: Date.now(), round: 1, state: "push?" as const,
  title: n === 194 ? "Small things left from quest 83" : "Make deleting projects work and feel quick", goal: "Approval test",
} }))
const app = await startIchor({ docs: [{ kind: "project", doc: p }, ...docs] })
try {
  const browser = await startBrowser({ chromeBin })
  try {
    for (const [width, height] of [[360, 640], [390, 844], [1440, 900]] as const) {
      const mobile = width < 500
      const page = await browser.newPage({ width, height, mobile })
      try {
        await page.goto(app.url + "/open/" + app.key)
        await page.waitFor('document.querySelector(".app")', "sign-in")
        await page.eval(`location.hash = "#w/${p.id}"`)
        await page.waitFor('document.querySelector(".atlas-need-open")', "two approvals")
        const head = await page.eval<string>('document.querySelector(".atlas-head small").textContent')
        assert.match(head, /2 need you/)
        assert.doesNotMatch(head, /0 waiting/)
        await page.eval('document.querySelector(".atlas-need-open").click()')
        await page.waitFor('document.querySelector(".atlas-sheet [data-main-button]")', "approval")
        await page.eval('document.querySelector(".atlas textarea").focus()')
        await page.type("Please keep this draft")
        await app.stop()
        await page.waitFor('document.querySelector(".gt-connection time")', "last update")
        await page.waitFor('!document.querySelector(".atlas-need-act:enabled") && !document.querySelector(".atlas-sheet [data-main-button]")', "offline approvals blocked")
        await page.waitFor('document.querySelector(".atlas-sheet .nownext-you")?.textContent.includes("Reconnect")', "reason")
        const box = await page.eval<{ x: number; y: number }>(`(() => {
          const bar = document.querySelector(".gt-connection")
          const button = bar.querySelector("button")
          const r = button.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
          if (!button.contains(document.elementFromPoint(x, y)) || r.height < 44 || r.width < 44 ||
              bar.getBoundingClientRect().bottom > document.querySelector(".atlas-head").getBoundingClientRect().top + 1 ||
              bar.scrollWidth > innerWidth || document.documentElement.scrollWidth > innerWidth) throw Error("connection bar overlap or overflow")
          return { x, y }
        })()`)
        if (process.env.ICHOR_OUTAGE_SHOTS) await page.screenshot(process.env.ICHOR_OUTAGE_SHOTS + "/outage-" + width + ".png")
        if (mobile) {
          // Verify touch hit-testing while the bar is guaranteed up; after restart, auto-reconnect
          // can dismiss the bar mid-tap and shift .atlas-progress under these coordinates.
          await page.eval('(() => { window.__retryTapped = false; document.querySelector(".gt-connection button")?.addEventListener("click", () => { window.__retryTapped = true }, { once: true }) })()')
          await page.touchTap(box.x, box.y)
          assert.equal(await page.eval('window.__retryTapped'), true)
        }
        await app.restart()
        await page.eval('document.querySelector(".gt-connection button")?.click()')
        await page.waitFor('!document.querySelector(".gt-connection") && document.querySelector(".atlas-sheet [data-main-button]")', "reconnected to fresh approvals", 20_000)
        assert.equal(await page.eval('document.querySelector(".atlas textarea").value'), "Please keep this draft")
        console.log(`${width}px: 2 approvals, stopped server, reachable retry, restored approvals and draft.`)
      } finally { await page.close() }
    }
  } finally { await browser.close() }
} finally { await app.close() }
