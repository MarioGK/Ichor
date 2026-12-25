/** Two users in two browsers on the same God while it writes: `bun deploy/live-shots.ts OUT`. Pictures and what each page shows. */
import { mkdirSync } from "node:fs"
import { partOf, startLive } from "./live-kit.ts"
import { launchPage, type Page } from "./page-kit.ts"
const out = process.argv[2] ?? "/tmp/ichor-live-shots"
mkdirSync(out, { recursive: true })
const x = await startLive()
if (!x) throw new Error("There is no Python here.")
const late = setTimeout(() => { console.log("FAIL: it took longer than 85 seconds"); for (const [, , p] of pages.filter(Boolean)) void p.close(); void x.close().then(() => process.exit(1)) }, 85_000)
const pages: [string, string, Page][] = []
const text = "The pier stands, and two of its three parts are done.\n\n- The planks are laid, and the lamp works.\n- The rail waits for paint.\n\nThe password: Tr0ub4dor&3xyz is not for this page. I tell you when the rail is dry, and then the boats can come back on Monday morning with the first tide."
try {
  const began = performance.now(), stage = (what: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1)}s ${what}`)
  const views = [["owner-1440", "owner", { width: 1440, height: 900 }], ["member-390", "mem", "phone"], ["member-360", "mem", { width: 360, height: 740, scale: 2, mobile: true, touch: true }]] as const
  await Promise.all(views.map(async ([name, user, view], n) => {
    const p = await launchPage({ viewport: view })
    pages[n] = [name, user, p]
    await p.cdp("Network.setCookie", { name: "ichor", value: user, url: x.url })
    await p.goto(`${x.url}/#w/harbor/chat`)
    await p.waitFor(`!!document.querySelector(".gchat-working")`, { timeout: 40_000 }).catch(async e => { await p.shot(`${out}/${name}-wrong.png`); throw e })
    stage(`${name} is open`)
  }))
  const said = (p: Page) => p.eval<string>(`document.querySelector(".gchat-speaking .gchat-msg-body")?.innerText ?? ""`)
  const times: number[] = []
  let shown = 0
  for (let n = 12; n <= text.length; n += 12) {
    const t = performance.now()
    x.write(partOf(text.slice(0, n)))
    const least = Math.max(0, text.slice(0, n).replace(/\S+$/, "").trim().length - 60)
    for (const [name, , p] of pages) {
      await p.waitFor(`(document.querySelector(".gchat-speaking .gchat-msg-body")?.innerText.length ?? 0) >= ${Math.min(least, 200)}`, { timeout: 5_000, interval: 5 })
      const s = await said(p)
      if (/Tr0ub|xyz|"reply"|\{/.test(s)) throw new Error(`${name} shows what it must not: ${s}`)
    }
    times.push(performance.now() - t)
    if (n > text.length * 0.55 && !shown++) for (const [name, , p] of pages) await p.shot(`${out}/${name}-writing.png`)
  }
  const all = await Promise.all(pages.map(([, , p]) => said(p)))
  console.log("all three pages say the same:", all.every(s => s === all[0]), "| hidden:", all[0]!.includes("(hidden)"))
  times.sort((a, b) => a - b)
  console.log(`a piece is on all three pages after ${times[times.length >> 1]!.toFixed(0)} ms (median), ${times[Math.floor(times.length * 0.95)]!.toFixed(0)} ms (19 of 20)`)
  for (const [name, , p] of pages) {
    console.log(name, await p.eval(`JSON.stringify({ sideways: document.documentElement.scrollWidth > innerWidth, atEnd: (() => { const b = document.querySelector(".gchat-speaking").getBoundingClientRect(); return b.bottom > 0 && b.bottom < innerHeight })() })`))
    await p.shot(`${out}/${name}-end.png`)
  }
} finally { clearTimeout(late); for (const [, , p] of pages.filter(Boolean)) await p.close(); await x.close() }
