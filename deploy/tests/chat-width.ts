/** bun deploy/tests/chat-width.ts — exact widths, including local table and sign overflow. */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { Message } from "../../src/types.ts"
import { withPhoneLifecycle, type PhoneLifecycle } from "../phone-lifecycle.ts"
import { seedPhoneDb } from "../phone-data.ts"
import {
  ChromiumBrowser, WebKitBrowser, startIchor,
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
    const updated = db.run("UPDATE docs SET json = json_set(json, '$.title', ?) WHERE kind = 'quest' AND id = ?", [sign, quest])
    if (updated.changes !== 1) throw new Error("Missing Lantern quest")
    for (const m of messages) {
      db.run("INSERT INTO docs VALUES ('message', ?, ?)", [m.id, JSON.stringify(m)])
    }
  } finally {
    db.close()
  }
  return seeded
}

// Run in the page. Report all failures together so the old revision also prints every viewport.
function measure(width: number, keyboard: boolean, word: string, sign: string, height: number) {
  const overflow: Record<string, string> = {}
  const faults: string[] = []
  const widths: Record<string, string> = {}
  const size = (el: Element) => el.scrollWidth + "/" + el.clientWidth
  const bounds = (el: Element) => {
    const r = el.getBoundingClientRect()
    return [r.left, r.right, r.top, r.bottom].join(",")
  }
  const root = document.documentElement
  const phone = width < 821
  if (keyboard && visualViewport && Math.round(visualViewport.height) !== height) faults.push("Keyboard viewport " + visualViewport.height)
  if (innerHeight !== height) faults.push("Unexpected height " + innerHeight)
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
  fixture('[data-msg="width-word"] .gchat-signs a:nth-child(2)', "")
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
    const id = el.closest("[data-msg]")?.getAttribute("data-msg")
    if (id?.startsWith("width-")) {
      const part = el.matches(".md > p") ? ".md > p" : el.classList.length ? "." + el.classList[0] : el.localName
      const selector = '[data-msg="' + id + '"]' + (el.hasAttribute("data-msg") ? "" : " ") + part
        + (el.matches("a:nth-child(2)") ? ":nth-child(2)" : "")
      if (local && el.scrollWidth > el.clientWidth) overflow[selector] = size(el)
      if (el.matches(".md-table-wrap, .md-chart, .gchat-signs, .md > p, a.gchat-sign")) {
        widths[selector] = size(el)
      }
    }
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
  if (keyboard && document.querySelector<HTMLTextAreaElement>(".say textarea")?.value !== "Ready") faults.push("Draft lost")
  return { widths, overflow, faults }
}

const started = Date.now()
const total = 145_000
let engine = "chromium"
let viewport = "-"
let keyboard = "-"
let detail = ""
let tmp = ""

function context(stage: string) {
  return `engine=${engine} stage=${stage} viewport=${viewport} keyboard=${keyboard} elapsed=${Date.now() - started}ms`
}

// No continuation after a failed stage. The outer finally kills the groups even
// when a protocol request never replies and browser.close itself cannot run.
async function stage<T>(name: string, ms: number, run: () => Promise<T>): Promise<T> {
  const remaining = total - (Date.now() - started)
  let timer: ReturnType<typeof setTimeout> | undefined
  detail = ""
  try {
    if (remaining <= 0) throw new Error("total deadline")
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(remaining <= ms ? "total deadline" : "deadline")), Math.min(ms, remaining))
      }),
      run(),
    ])
  } catch (error) {
    // Never print arbitrary browser stderr, protocol payloads or cookies.
    const reason = String(error).match(/total deadline|deadline|Chromium exited early|Ichor exited before listening|WebKit exited during startup|startup timeout|ENOENT|EACCES|version failed|health check failed|Missing Lantern quest|SyntaxError|TypeError|ReferenceError|connection failed/i)
    throw new Error(`${context(name)} ${reason?.[0] ?? "failed"} ${detail.slice(0, 240)}`)
  } finally {
    clearTimeout(timer)
  }
}

// The proof home has no login environment. Playwright's full Chrome also
// links CUPS, which may be installed outside the system nix-ld library set.
async function chromiumLibraries() {
  const lib = "/run/current-system/sw/share/nix-ld/lib"
  if (!existsSync(join(lib, "ld.so"))) return
  process.env.NIX_LD ||= join(lib, "ld.so")
  const paths = new Set((process.env.NIX_LD_LIBRARY_PATH || lib).split(":"))
  paths.add(lib)
  if (![...paths].some(path => existsSync(join(path, "libcups.so.2")))) {
    const cups = (await readdir("/nix/store")).find(name =>
      name.includes("-cups-") && existsSync(join("/nix/store", name, "lib/libcups.so.2")))
    if (cups) paths.add(join("/nix/store", cups, "lib"))
  }
  process.env.NIX_LD_LIBRARY_PATH = [...paths].join(":")
}

async function discover(life: PhoneLifecycle, kind: "chromium" | "webkit") {
  const explicit = kind === "chromium" && process.env.ICHOR_CHROME?.trim()
  // The shared finders use synchronous version probes. Keep those off the
  // watchdog's event loop, with probes in the helper's owned process group.
  const helper = `import {findChromium, findWebKit} from ${JSON.stringify(resolve(import.meta.dir, "../phone.ts"))};
    console.log(JSON.stringify(${kind === "chromium" ? "findChromium()" : "findWebKit().bin"} ?? null))`
  if (explicit) {
    await chromiumLibraries()
    life.check()
    const proc = Bun.spawn([resolve(explicit), "--version"], { detached: true, stdout: "ignore", stderr: "ignore" })
    const stop = life.child(proc.pid, proc.exited)
    if (await proc.exited !== 0) throw new Error("version failed")
    await stop()
    return resolve(explicit)
  }
  const proc = Bun.spawn([process.execPath, "-e", helper], { detached: true, stdout: "pipe", stderr: "ignore" })
  const stop = life.child(proc.pid, proc.exited)
  const output = new Response(proc.stdout).text()
  if (await proc.exited !== 0) throw new Error("version failed")
  await stop()
  return JSON.parse(await output) as string | null
}

// Only require markup common to both revisions. A clipped fixture is still ready.
function missing(word: string, sign: string) {
  const root = document.querySelector(".chatpane")
  if (!root) return ["chatpane"]
  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-msg^="width-"] .gchat-fold-btn[aria-expanded=false]')) {
    button.click()
  }
  const absent: string[] = []
  const needs = (selector: string, text = "") => {
    if (!root.querySelector(selector)?.textContent?.includes(text)) absent.push(selector)
  }
  needs('[data-msg="width-word"] .md p', word)
  needs('[data-msg="width-word"] .gchat-signs a[href]', "Quest")
  needs('[data-msg="width-word"] .gchat-signs a[href]:nth-child(2)')
  needs('[data-msg="width-table"] a.gchat-sign[href]', sign)
  needs('[data-msg="width-table"] tbody tr:first-child td:last-child', "Ready")
  needs('[data-msg="width-table"] tbody tr:last-child td:nth-child(6)', "Cached")
  needs('[data-msg="width-chart"] svg .md-chart-bar')
  needs('[data-msg="width-chart"] svg .md-chart-label', "North")
  needs('[data-msg="width-chart"] svg g:last-of-type .md-chart-label', "South")
  needs(".say textarea")
  needs(".say .send")
  return absent
}

const fixtures = [word, sign].map(x => JSON.stringify(x)).join(",")
async function ready(page: PageHandle) {
  while (Date.now() - started < total) {
    const absent = await page.eval<string[]>(`(${missing})(${fixtures})`)
    if (!absent.length) return
    detail = "waiting for " + absent.join(", ")
    await Bun.sleep(80)
  }
  throw new Error("total deadline")
}

async function settle(page: PageHandle) {
  let previous = ""
  let stable = 0
  while (stable < 3) {
    const sample = await page.eval<string>(`document.fonts.status === "loaded" && !document.querySelector(".chat[data-placing]")
      ? JSON.stringify([innerWidth, innerHeight, visualViewport?.height, document.documentElement.clientWidth,
          ...[".gchat-stream", ".say", ".md-chart", ".md-table-wrap"].map(s => document.querySelector(s)?.getBoundingClientRect().toJSON())])
      : ""`)
    stable = sample && sample === previous ? stable + 1 : 0
    previous = sample
    detail = sample || "fonts or chat placement"
    await Bun.sleep(60)
  }
}

async function inspect(page: PageHandle, server: RunningIchor, width: number, height: number) {
  await stage("viewport", 5_000, () => page.setViewport(width, height, "dark"))
  await stage("cookie", 4_000, () => page.setCookie("ichor", server.seeded.ownerToken, server.url))
  const url = server.url + "/#w/" + server.seeded.placeholders.workspace + "/chat"
  await stage("navigation", 12_000, async () => {
    await page.navigate(url)
    // The hash is replaced by a readable address once the first snapshot arrives.
    const loaded = 'location.origin === ' + JSON.stringify(new URL(url).origin) + ' && document.readyState !== "loading"'
    while (!await page.eval<boolean>(loaded).catch(() => false)) await Bun.sleep(50)
  })
  await stage("fixtures", 18_000, () => ready(page))
  let failed = false
  for (const open of width === 1440 ? [false] : [false, true]) {
    const h = open ? height - 300 : height
    viewport = width + "x" + h
    keyboard = open ? "open" : "closed"
    if (open) {
      await stage("draft", 4_000, () => page.eval(`(() => {
        const field = document.querySelector(".say textarea")
        field.focus()
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Ready")
        field.dispatchEvent(new Event("input", { bubbles: true }))
      })()`))
      await stage("keyboard-viewport", 5_000, async () => {
        await page.setViewport(width, h, "dark")
        await page.setFakeVisualViewport?.(h)
      })
    }
    await stage("fonts-geometry", 7_000, () => settle(page))
    const result = await stage("measurement", 5_000, async () => {
      const reading = await page.eval<ReturnType<typeof measure>>(`(${measure})(${width},${open},${fixtures},${h})`)
      if (!reading?.widths || !Array.isArray(reading.faults)) throw new Error("Invalid measurement")
      return reading
    })
    console.log(context("measurement"), "scrollWidth/clientWidth", JSON.stringify(result))
    if (result.faults.length) failed = true
  }
  return failed
}

async function check(browser: ChromiumBrowser | WebKitBrowser, server: RunningIchor) {
  let failed = false
  for (const [width, height] of [[390, 844], [360, 640], [1440, 900]] as const) {
    viewport = width + "x" + height
    keyboard = "closed"
    const page = await stage("page-create", 10_000, () => browser.newPage())
    if (await inspect(page, server, width, height)) failed = true
    await stage("page-close", 4_000, () => page.close())
  }
  await stage("browser-close", 5_000, () => browser.close())
  console.log(engine, failed ? "layout failure" : "passed")
  return failed
}

async function run(life: PhoneLifecycle) {
  tmp = life.temp("ichor-chat-width-")
  const chrome = await stage("discovery", 6_000, () => discover(life, "chromium"))
  const ichorHome = join(tmp, "ichor")
  const homeDir = join(tmp, "home")
  mkdirSync(homeDir)
  const seeded = await stage("seed", 5_000, async () => seed(ichorHome))
  const server = await stage("server-health", 20_000, () => startIchor({ ichorHome, homeDir, seeded }, life))
  let failed = false
  if (chrome) {
    const chromium = await stage("browser-launch", 10_000, () => ChromiumBrowser.launch(chrome, tmp, life))
    failed = await check(chromium, server)
  } else console.log("chromium unavailable")
  engine = "webkit"
  viewport = keyboard = "-"
  const bin = await stage("discovery", 12_000, () => discover(life, "webkit"))
  if (bin) {
    const webkit = await stage("browser-launch", 16_000, () => WebKitBrowser.launch(bin, life))
    if (await check(webkit, server)) failed = true
  } else console.log("webkit unavailable")
  if (!bin && !chrome) throw new Error(context("discovery") + " No browser available")
  engine = "server"
  viewport = keyboard = "-"
  await stage("server-stop", 5_000, server.stop)
  return failed
}

console.log("Physical iPhone Safari untested")
let code = 2
try {
  const failed = await withPhoneLifecycle(async life => {
    try {
      return await run(life)
    } finally {
      // Independent grace period even when the total work deadline expired.
      const guard = setTimeout(() => {
        console.error("infrastructure", context("teardown"), "deadline")
        if (tmp) rmSync(tmp, { force: true, recursive: true })
        process.exit(2)
      }, 6_000)
      try { await life.dispose() } finally { clearTimeout(guard) }
    }
  })
  code = failed ? 1 : 0
} catch (error) {
  console.error("infrastructure", error instanceof Error && error.message.startsWith("engine=")
    ? error.message : context("teardown") + " failed")
}
// A stalled CDP socket or a helper's pending timeout must not keep Bun alive.
process.exit(code)
