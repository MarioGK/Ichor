/** bun deploy/settings-shots.ts OUT [WIDTHS]: a picture of every tab, and what does not fit. Three browsers at most. */
import { mkdirSync } from "node:fs"
import { withPage, type Page } from "./page-kit.ts"
import { enter, populatePeople, start } from "./settings-kit.ts"

const out = process.argv[2]!, widths = (process.argv[3] ?? "360,390,1440").split(",").map(Number)
export const PAGES: [name: string, hash: string][] = [
  ["list", "settings"], ...["you", "notifications", "look", "voice", "teach", "servers", "github", "folder", "skills", "schedules", "archive"].map(t => [`ichor-${t}`, `settings/${t}`] as [string, string]),
  ["god", "w/harbor/setup"], ...["general", "people", "live", "models", "teach", "servers", "memory", "routines", "archive"].map(t => [`god-${t}`, `w/harbor/setup/${t}`] as [string, string]),
  ["long", "w/long/setup/servers"],
]
/** Measure the requested controls, after a lazy tab has replaced its loading placeholder. */
export async function waitForSetting(page: Page, hash: string, width: number, label: string) {
  const tab = /set(?:up|tings)\/(\w+)$/.exec(hash)?.[1]
  const body: Record<string, string> = {
    skills: ' :is([data-skills], a[href="#settings/folder/home"])',
    schedules: " .sched-card",
    folder: " .god-files",
    voice: " [data-setting=words]",
  }
  const selector = tab ? `.st-main[data-tab="${tab}"]${body[tab] ?? ""}` : width < 1000 ? ".st-side" : ".st-main"
  await page.waitFor(`!!document.querySelector(${JSON.stringify(selector)}) && !document.querySelector(".st-main .gk-later")`, { label, timeout: 20_000 })
}

/** What is wrong with what shows now: too wide, too small to tap, letters that make an iPhone zoom. */
export const AUDIT = `(() => {
  // A page glides in: it is measured where it comes to rest. What never ends cannot be finished.
  for (const a of document.getAnimations()) try { a.finish() } catch {}
  const m = document.querySelector("main"), seen = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden" }
  const all = [...m.querySelectorAll("*")].filter(seen), W = innerWidth, bad = []
  if (document.documentElement.scrollWidth > W) bad.push("the page scrolls sideways")
  for (const e of all) if (/auto|scroll/.test(getComputedStyle(e).overflowX) && e.scrollWidth > e.clientWidth + 1) bad.push("scrolls sideways: " + e.className)
  for (const e of all) { const r = e.getBoundingClientRect(); if (r.right > W + 1 && !e.closest("svg")) { bad.push("outside: " + e.tagName + "." + e.className); break } }
  for (const e of all.filter(e => e.matches("button, a, select, textarea, input:not(.sr-only), summary"))) {
    const box = e.matches("input[type=checkbox], input[type=radio]") ? e.closest("label, .st-switch") ?? e : e, r = box.getBoundingClientRect()
    if (r.height < 43.5 || r.width < (e.matches(".habit-day") ? 32 : 43.5)) bad.push("small " + Math.round(r.width) + "x" + Math.round(r.height) + ": " + (e.ariaLabel || e.innerText || e.className || e.tagName).slice(0, 40))
    if (W < 1000 && e.matches("textarea, select, input:not([type=checkbox], [type=radio], [type=range], [type=file])") && parseFloat(getComputedStyle(e).fontSize) < 16) bad.push("small letters: " + (e.ariaLabel || e.id))
  }
  return [...new Set(bad)]
})()`
export const size = (page: Page, w: number) => page.setViewport({ width: w, height: w === 360 ? 740 : w < 1000 ? 844 : 900, scale: w < 1000 ? 2 : 1, mobile: w < 1000, touch: w < 1000 })

if (import.meta.main) {
  mkdirSync(out, { recursive: true })
  // bun deploy/settings-shots.ts OUT 360,390,1440 --people (also works against the previous UI).
  const peopleOnly = process.argv.includes("--people")
  const pages: typeof PAGES = peopleOnly ? [["people", "w/cinder/setup/people"]] : PAGES
  if (peopleOnly) populatePeople(true)
  const ichor = await start()
  let n = 0
  try {
    await Promise.all(widths.map(w => withPage({}, async page => {
      await size(page, w)
      await enter(page, ichor.url, "owner", "settings")
      for (const [name, hash] of pages) {
        await page.eval(`location.hash = ${JSON.stringify(hash)}`)
        await waitForSetting(page, hash, w, `${name} at ${w}`)
        await Bun.sleep(name.includes("github") ? 700 : 200)
        const bad = await page.eval<string[]>(AUDIT)
        if (bad.length) { n += bad.length; console.log(w, name, bad.slice(0, 8)) }
        await page.shot(`${out}/${name}-${w}.png`)
        if (peopleOnly) {
          await page.eval(`document.querySelector('[data-person="invitee"]').scrollIntoView({block:"start", behavior:"instant"})`)
          await page.shot(`${out}/roster-${w}.png`)
        }
      }
    })))
  } finally { await ichor.close() }
  console.log(`${n} things do not fit.`)
  process.exit(n ? 1 : 0)
}
