/** bun deploy/tests/chat-width.ts — exact widths, including local table and sign overflow. */
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Message } from "../../src/types.ts"
import { seedPhoneDb } from "../phone-data.ts"
import {
  ChromiumBrowser, WebKitBrowser, findChromium, findWebKit, startIchor,
  type PageHandle, type RunningIchor,
} from "../phone.ts"

const word = "LanternReadingSession".repeat(6)
const sign = "WeeklyReadingMilestone".repeat(3) + "Updates"
const table = [
  "| Region | First paint | Previous | Current | Change | Status |",
  "| --- | --- | --- | --- | --- | --- |",
  "| North | 412 ms | 130 KB | 121 KB | -7% | Ready |",
  "| South | 380 ms | 145 KB | 132 KB | -9% | Cached |",
].join("\n")
const chart = ["```chart", "bar First paint", "North: 412 ms", "South: 380 ms", "```"].join("\n")

function seed(ichorHome: string) {
  const seeded = seedPhoneDb(ichorHome, "little")
  const { workspace: project, quest } = seeded.placeholders
  const at = Date.now() - 5_000
  const messages: Message[] = [
    { id: "width-word", project, at, from: "you", by: "owner", text: word, note: "done", became: { kind: "quest", quest } },
    { id: "width-table", project, at: at + 1, from: "god", text: table, quest },
    { id: "width-chart", project, at: at + 2, from: "god", text: chart },
  ]
  const db = new Database(join(ichorHome, "ichor.db"))
  try {
    db.run("UPDATE docs SET json = json_set(json, '$.title', ?) WHERE kind = 'quest' AND id = ?", [sign, quest])
    for (const m of messages) {
      db.run("INSERT INTO docs VALUES ('message', ?, ?)", [m.id, JSON.stringify(m)])
    }
  } finally {
    db.close()
  }
  return seeded
}

// Run in the page. Report all failures together so the old revision also prints every viewport.
function measure(width: number, keyboard: boolean, word: string, sign: string) {
  const faults: string[] = []
  const widths: Record<string, string> = {}
  const size = (el: Element) => el.scrollWidth + "/" + el.clientWidth
  const bounds = (el: Element) => {
    const r = el.getBoundingClientRect()
    return [r.left, r.right, r.top, r.bottom].join(",")
  }
  const root = document.documentElement
  const phone = width < 821
  if (root.clientWidth !== width) faults.push("Unexpected viewport " + root.clientWidth)
  for (const selector of ["html", "body", ".chatpane", ".chatpane .scroller", ".chatpane .chat", ".gchat-stream"]) {
    const el = document.querySelector(selector)
    if (!el) {
      faults.push("Missing " + selector)
      continue
    }
    widths[selector] = size(el)
    const r = el.getBoundingClientRect()
    if (!r.width || el.scrollWidth !== el.clientWidth || r.left < 0 || r.right > width) {
      faults.push(selector + " " + size(el) + " bounds " + bounds(el))
    }
  }

  function fixture(selector: string, value: string) {
    const el = document.querySelector(selector)
    if (!el?.textContent?.includes(value) || !el.getBoundingClientRect().width || getComputedStyle(el).visibility !== "visible") {
      faults.push("Missing or hidden fixture " + selector + " " + value)
    }
  }
  fixture('[data-msg="width-word"] .md p', word)
  fixture('[data-msg="width-word"] .gchat-signs a', "Quest")
  fixture('[data-msg="width-table"] a.gchat-sign', sign)
  fixture('[data-msg="width-table"] .md-table-wrap td:last-child', "Ready")
  fixture('[data-msg="width-table"] tr:last-child td:nth-child(6)', "Cached")
  fixture('[data-msg="width-chart"] svg .md-chart-bar', "")
  fixture('[data-msg="width-chart"] svg .md-chart-label', "North")
  fixture('[data-msg="width-chart"] svg g:last-of-type .md-chart-label', "South")

  const headings = document.querySelectorAll('[data-msg="width-table"] :is(th, .md-cell-heading)')
  if (![...headings].some(el => el.textContent === "Status" && el.getBoundingClientRect().width)) {
    faults.push("Missing visible Status heading")
  }

  const parts = [
    ".gchat-item-msg", ".gchat-msg", ".gchat-msg-body", ".gchat-msg-meta", ".gchat-signs",
    ".gchat-sign", ".gchat-sign > span:not(.gchat-sign-dot)", ".md", ".md > p", ".md-table-wrap",
    ".md-table", ".md-table :is(th, td)", ".md-table td > span", ".md-chart", ".md-chart-title",
    ".md-chart-svg", ".md-chart-svg text",
  ]
  for (const el of document.querySelectorAll(parts.join(","))) {
    const r = el.getBoundingClientRect()
    if (!r.width) continue
    const parent = el.matches("svg text") ? el.closest("svg")! : el.parentElement!
    const box = parent.getBoundingClientRect()
    const css = getComputedStyle(parent)
    const left = box.left + parseFloat(css.borderLeftWidth) + parseFloat(css.paddingLeft)
    const right = box.right - parseFloat(css.borderRightWidth) - parseFloat(css.paddingRight)
    const local = el instanceof HTMLElement && el.clientWidth && el.scrollWidth !== el.clientWidth
    const small = phone && el.matches("a.gchat-sign") && (r.height < 44 || r.width < 44)
    if (el.matches(".md-table-wrap, .md-chart, .gchat-signs")) widths[el.classList[0]!] = size(el)
    if (local || small || r.left < 0 || r.right > width || r.left < left - 0.02 || r.right > right + 0.02) {
      faults.push(el.tagName + "." + el.getAttribute("class") + " " + size(el) + " bounds " + bounds(el)
        + " parent " + parent.getAttribute("class") + " content " + left + "," + right)
    }
  }

  for (const selector of [".say", ".say textarea", ".say .send"]) {
    const el = document.querySelector(selector)
    if (!el) {
      faults.push("Missing " + selector)
      continue
    }
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > width || !el.contains(hit)
      || (phone && (r.height < 44 || r.width < 44))) {
      faults.push(selector + " covered or undersized " + bounds(el) + " hit " + hit?.tagName)
    }
  }
  if (keyboard && !document.activeElement?.matches(".say textarea")) faults.push("Composer lost focus")
  if (keyboard && !document.querySelector(".say .send:enabled")) faults.push("Cannot send draft")
  return { widths, faults }
}

async function inspect(page: PageHandle, server: RunningIchor, width: number) {
  const height = width === 360 ? 640 : width === 390 ? 844 : 900
  await page.setViewport(width, height, "dark")
  await page.setCookie("ichor", server.seeded.ownerToken, server.url)
  await page.navigate(server.url + "/#w/" + server.seeded.placeholders.workspace + "/chat")
  await page.waitFor(`document.querySelector('.chat:not([data-placing]) [data-msg="width-chart"] .gchat-msg-body')
    && document.querySelector('.say textarea') && document.fonts.status === "loaded"`, "Lantern chat")
  await page.eval(`document.querySelector('[data-msg="width-chart"] .gchat-fold-btn[aria-expanded=false]')?.click()`)
  await page.waitFor(`document.querySelector('[data-msg="width-chart"] svg.md-chart-svg')`, "rendered bar chart")
  let failed = false
  for (const keyboard of width === 1440 ? [false] : [false, true]) {
    const h = keyboard ? height - 300 : height
    if (keyboard) {
      await page.eval(`(() => {
        const field = document.querySelector(".say textarea")
        field.focus()
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Ready")
        field.dispatchEvent(new Event("input", { bubbles: true }))
      })()`)
      await page.setViewport(width, h, "dark")
      await page.setFakeVisualViewport?.(h)
    }
    await page.waitFor(`innerHeight === ${h} && document.fonts.status === "loaded"`, "viewport and fonts")
    const args = [width, keyboard, word, sign].map(x => JSON.stringify(x)).join(",")
    const result = await page.eval<ReturnType<typeof measure>>(`(${measure})(${args})`)
    console.log(page.engine, width + "x" + h, "keyboard=" + (keyboard ? "open" : "closed"),
      "scrollWidth/clientWidth", JSON.stringify(result))
    if (result.faults.length) failed = true
  }
  return failed
}

async function check(browser: ChromiumBrowser | WebKitBrowser, server: RunningIchor) {
  let failed = false
  try {
    for (const width of [390, 360, 1440]) {
      const page = await browser.newPage()
      try {
        if (await inspect(page, server, width)) failed = true
      } catch (error) {
        console.error(page.engine, width, error)
        failed = true
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser.close()
  }
  return failed
}

const tmp = mkdtempSync(join(tmpdir(), "ichor-chat-width-"))
try {
  const ichorHome = join(tmp, "ichor")
  const homeDir = join(tmp, "home")
  mkdirSync(homeDir)
  const server = await startIchor({ ichorHome, homeDir, seeded: seed(ichorHome) })
  try {
    const chrome = findChromium()
    const webkit = findWebKit()
    let failed = false
    if (!chrome) console.log("Chromium unavailable")
    if (!webkit.bin) console.log("WebKit unavailable", webkit.why)
    if (!chrome && !webkit.bin) throw new Error("No browser available for chat widths")
    if (chrome && await check(await ChromiumBrowser.launch(chrome, tmp), server)) failed = true
    if (webkit.bin && await check(await WebKitBrowser.launch(webkit.bin), server)) failed = true
    if (failed) throw new Error("Lantern chat width regression")
  } finally {
    await server.stop()
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
