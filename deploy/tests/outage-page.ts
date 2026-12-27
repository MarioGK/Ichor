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
        await page.waitFor('document.querySelector(".gchat .write textarea")', "workspace composer")
        await page.eval('document.querySelector(".gchat .write textarea").focus()')
        await page.type("Please keep this draft")
        await page.eval('location.hash = "inbox"')
        const approvals = '.ib-item .gl-moves [data-main-button]'
        await page.waitFor(`document.querySelectorAll("${approvals}:enabled").length === 2`, "two approvals")
        assert.doesNotMatch(await page.eval<string>('document.querySelector(".ib-page").innerText'), /0 waiting/)
        await app.stop()
        await page.waitFor('document.querySelector(".gt-connection time")', "last update")
        await page.waitFor(`document.querySelectorAll("${approvals}:disabled").length === 2 && !document.querySelector(".ib-item .gl-moves button:enabled")`, "offline approvals blocked")
        await page.waitFor('document.querySelector(".ib-page")?.innerText.includes("Offline")', "reason")
        const box = await page.eval<{ x: number; y: number }>(`(() => {
          const bar = document.querySelector(".gt-connection")
          const button = bar.querySelector("button")
          const r = button.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
          if (!button.contains(document.elementFromPoint(x, y)) || r.height < 44 || r.width < 44 ||
              bar.getBoundingClientRect().bottom > document.querySelector(".ib-page").getBoundingClientRect().top + 1 ||
              bar.scrollWidth > innerWidth || document.documentElement.scrollWidth > innerWidth) throw Error("connection bar overlap or overflow")
          return { x, y }
        })()`)
        if (process.env.ICHOR_OUTAGE_SHOTS) await page.screenshot(process.env.ICHOR_OUTAGE_SHOTS + "/outage-" + width + ".png")
        if (mobile) {
          // Verify touch hit-testing while the bar is guaranteed up; after restart, auto-reconnect
          // can dismiss the bar mid-tap and shift the decision under these coordinates.
          await page.eval('(() => { window.__retryTapped = false; document.querySelector(".gt-connection button")?.addEventListener("click", () => { window.__retryTapped = true }, { once: true }) })()')
          await page.touchTap(box.x, box.y)
          assert.equal(await page.eval('window.__retryTapped'), true)
        }
        await app.restart()
        await page.eval('document.querySelector(".gt-connection button")?.click()')
        await page.waitFor('!document.querySelector(".gt-connection") && document.querySelectorAll(".ib-item .gl-moves [data-main-button]:enabled").length === 2', "reconnected to fresh approvals", 20_000)
        await page.eval("history.back()")
        await page.waitFor('document.querySelector(".gchat .write textarea")', "back to chat")
        assert.equal(await page.eval('document.querySelector(".gchat .write textarea").value'), "Please keep this draft")
        console.log(`${width}px: 2 approvals, stopped server, reachable retry, restored approvals and draft.`)
      } finally { await page.close() }
    }
  } finally { await browser.close() }
} finally { await app.close() }
