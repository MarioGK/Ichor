/** Independent Details proof. Run on the review host to keep all six PNGs in its shots folder. */
import assert from "node:assert/strict"
import { homedir } from "node:os"
import { join } from "node:path"
import { NOW, project } from "./made-up.ts"
import { findChromium, startIchor, withPage } from "./page-kit.ts"

const chromeBin = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium") ?? Bun.which("chromium-browser")
assert(chromeBin, "Details screenshots require Chrome on the review worker. Set ICHOR_CHROME to its executable.")
const names = ["Ada Lovelace", "Grace Hopper", "Alexandria Bartholomew-Montgomery-Fitzgerald"]
const states = ["working", "delivered"] as const
const times = [NOW - 180000, NOW - 120000, NOW - 60000]
const app = await startIchor({
  beforeStart(_, ts) {
    ts.seed("project", { ...project, members: names.map((_, i) => "person" + i) })
    names.forEach((name, i) => ts.seed("user", {
      id: "person" + i, name, email: "person" + i + "@example.invalid", role: "guest", at: 1,
    }))
    for (const [index, state] of states.entries()) {
      const id = "credit-" + state, wish = "Show who requested each report.", text = "Include the date of each update."
      const source = (by: number, at: number, words: string) => {
        const mid = id + "-" + by
        ts.seed("message", { id: mid, from: "you", by: "person" + by, project: project.id, at, text: words, note: "done" })
        return mid
      }
      ts.seed("quest", {
        id, n: 93 + index, state, project: project.id, round: 1, title: "Report authors", goal: wish, wish,
        at: times[1], notes: [source(0, times[0]!, wish)], posting: { notes: 1, creator: "person1" },
        better: [{ at: times[2], by: "person2", notes: [source(2, times[2]!, text)], words: text, text }],
        ...(state === "delivered" && { ended: NOW, built: "Reports show their authors and update dates." }),
      })
    }
  },
})

try {
  for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
    const mobile = width < 760
    await withPage({ chromeBin, viewport: { width, height, mobile }, theme: "dark" }, async page => {
      await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
      await app.signIn(page)
      for (const state of states) {
        const id = "credit-" + state
        await page.goto(app.url + "/#w/" + project.id + "/quest/" + id)
        await page.waitFor(`document.querySelector('main[data-quest="${id}"][data-state="${state}"]') !== null`)
        const control = state === "delivered"
          ? `[...document.querySelectorAll("summary")].find(s => s.textContent.includes("Parts, plan & history"))`
          : `document.querySelector('.gq-page [role="tab"][data-tab="quest"]')`
        await page.waitFor(`!!(${control})`)
        const target = await page.eval<{ x: number; y: number; height: number; focused: boolean }>(`(async () => {
          const el = ${control}
          await document.fonts.ready
          el.focus()
          el.scrollIntoView({block:"center", behavior:"instant"})
          const r = el.getBoundingClientRect(), x = r.left + r.width/2, y = r.top + r.height/2
          return { x, y, height:r.height, focused:document.activeElement === el && el.contains(document.elementFromPoint(x,y)) }
        })()`)
        assert(target.focused && target.height >= 44, JSON.stringify({ width, state, target }))
        if (mobile) await page.tap(target)
        else await page.press("Enter")
        await page.waitFor(`[...document.querySelectorAll(".gq-asked")].some(el => el.offsetHeight)`)
        const result = await page.eval<{ width: number; overflow: number; clipped: string[]; rows: string[][] }>(`(async () => {
          const section = [...document.querySelectorAll(".gq-asked")].find(el => el.offsetHeight)
          const list = section.querySelector('ul[aria-label="Attribution"]')
          const scroll = section.closest(".gq-scroll")
          await document.fonts.ready
          ;(list || section).scrollIntoView({block:"center", behavior:"instant"})
          await new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok)))
          const clipped = []
          const rows = [...section.querySelectorAll(".gq-attrib-row")].map(row => {
            for (const item of row.children) {
              const r = item.getBoundingClientRect()
              if (!r.height || r.left < 0 || r.right > innerWidth + 1 || item.scrollWidth > item.clientWidth + 1 ||
                  item.scrollHeight > item.clientHeight + 1 || !item.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)))
                clipped.push(item.textContent)
            }
            return [row.dataset.role, row.querySelector(".gq-attrib-name").textContent, row.querySelector("time").dateTime]
          })
          return { width:innerWidth, overflow:Math.max(document.documentElement.scrollWidth-innerWidth, scroll.scrollWidth-scroll.clientWidth), clipped, rows }
        })()`)
        assert.deepEqual(result.rows, ["requester", "creator", "contributor"].map((role, i) =>
          [role, names[i], new Date(times[i]!).toISOString()]), state + " Details at " + width)
        assert.equal(result.width, width)
        assert(result.overflow <= 1 && !result.clipped.length, JSON.stringify(result))
        const file = join(homedir(), "ichor", "shots", `quest-attribution-${state}-${width}.png`)
        await page.shot(file)
        console.log(file, JSON.stringify({ target, ...result }))
      }
    })
  }
} finally {
  await app.close()
}
