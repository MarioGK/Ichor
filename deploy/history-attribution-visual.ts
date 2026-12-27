/** Run independently with bun deploy/history-attribution-visual.ts. Uses only the page kit's temporary store. */
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { expected, forbidden, records } from "./history-attribution-fixtures.ts"
import { findChromium, startIchor, withPage } from "./page-kit.ts"

const chromeBin = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium")
assert(chromeBin, "Set ICHOR_CHROME to Chrome on the review host")
const app = await startIchor({
  env: { ICHOR_TEST: "1", ICHOR_OWNER: "global@example.invalid" },
  beforeStart(home, ts) {
    writeFileSync(join(home, "automation-paused"), "")
    const { projects, users, messages, quests } = records()
    for (const p of projects) ts.seed("project", p)
    for (const u of users) {
      ts.seed("user", u)
      ts.seedSession({ token: u.id, user: u.id, email: u.email, via: "ts", until: Date.now() + 3_600_000 })
    }
    for (const m of messages) ts.seed("message", m)
    for (const q of quests) ts.seed("quest", q)
  },
})

try {
  for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
    const mobile = width < 760
    for (const viewer of ["global", "member"]) {
      await withPage({ chromeBin, viewport: { width, height, mobile }, theme: "dark" }, async page => {
        await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
        await page.cdp("Network.setCookie", { name: "ichor", value: viewer, url: app.url })
        await page.goto(app.url + "/#w/lantern/history")
        async function activate(selector: string, touch = false) {
          const el = 'document.querySelector(' + JSON.stringify(selector) + ')'
          await page.waitFor('!!' + el)
          const point = await page.eval<{ x: number; y: number; h: number; ready: boolean }>(`(async () => {
            await document.fonts.ready
            const e = ${el}
            e.focus()
            e.scrollIntoView({ block: "center", behavior: "instant" })
            const r = e.getBoundingClientRect(), x = r.left+r.width/2, y = r.top+r.height/2
            return { x, y, h:r.height, ready:document.activeElement === e && e.contains(document.elementFromPoint(x,y)) }
          })()`)
          assert(point.ready, selector + " unreachable " + JSON.stringify(point))
          if (touch) {
            assert(point.h >= 44, selector + " tap height " + point.h)
            await page.tap(point)
          } else await page.press("Enter")
        }
        await activate('a[href="#hist-quests-head"]')
        await page.waitFor('document.activeElement.id === "hist-quests-head"')
        const tabs = '[aria-label="Filter quests"] [role="tab"]'
        await activate(tabs + ':first-child')
        await page.press("ArrowRight")
        await page.waitFor('document.querySelectorAll(".hist-row").length === 1 && !!document.querySelector("#hist-row-reports")')
        await page.press("ArrowLeft")
        await page.waitFor('document.querySelectorAll(".hist-row").length === 6')

        for (const id of ["reports", "exports"]) {
          const toggle = "#hist-row-" + id + " .hist-toggle"
          const list = "#hist-detail-" + id + " .gq-attrib"
          await activate(toggle, mobile && id === "exports")
          await page.waitFor(`document.querySelector("${toggle}").ariaExpanded === "true" && !!document.querySelector("${list}")`)
          const result = await page.eval<{ width: number; overflow: number; clipped: string[]; rows: string[][] }>(`(async () => {
            const list = document.querySelector("${list}")
            await document.fonts.ready
            list.scrollIntoView({block:"center", behavior:"instant"})
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
            const clipped = []
            let overflow = document.documentElement.scrollWidth - innerWidth
            for (let el = list; el && el !== document.body; el = el.parentElement) {
              overflow = Math.max(overflow, el.scrollWidth - el.clientWidth)
            }
            const rows = [...list.children].map(row => {
              for (const item of row.children) {
                const r = item.getBoundingClientRect()
                if (!r.height || r.left < -1 || r.right > innerWidth+1 || r.top < 0 || r.bottom > innerHeight ||
                    item.scrollWidth > item.clientWidth+1 || item.scrollHeight > item.clientHeight+1 ||
                    !item.contains(document.elementFromPoint(r.left+r.width/2, r.top+r.height/2))) clipped.push(item.textContent)
              }
              return [row.dataset.role, row.querySelector(".gq-attrib-name").innerText, row.querySelector("time").dateTime]
            })
            return { width:innerWidth, overflow, clipped, rows }
          })()`)
          assert.equal(result.width, width)
          assert.deepEqual(result.rows, expected(id, viewer === "global").map(r => [r.role, r.name, r.iso]))
          assert(result.overflow <= 1 && !result.clipped.length, JSON.stringify(result))
          const html = await page.eval<string>('document.querySelector(".hist-page").outerHTML')
          const blocked = forbidden(viewer === "global")
          for (const value of blocked) assert(!html.includes(value), "History disclosed " + value)
          const file = join(homedir(), "ichor", "shots", `history-attribution-${viewer}-${id}-${width}.png`)
          await page.shot(file)
          console.log(file, JSON.stringify(result))
          await activate(toggle)
          await page.waitFor(`document.querySelector("${toggle}").ariaExpanded === "false" && !document.querySelector("${list}")`)
        }
        await activate("#hist-row-exports .hist-quest-link")
        await page.waitFor('!!document.querySelector(\'main[data-quest="exports"][data-state="delivered"]\')')
        await page.eval("history.back()")
        await page.waitFor('!!document.querySelector("#hist-row-exports .hist-quest-link")')
      })
    }
  }
} finally {
  await app.close()
}
