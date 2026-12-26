/**
 * The model picker fits what it shows (quest 85): whole model names on the desktop, the typed field
 * above the phone keyboard, and the whole "good for" sentence in Details.
 * Real seeded Ichor over headless Chromium. All failures are collected and printed with their numbers.
 * Optional `--shots` saves q85-*.png under $HOME/ichor/shots/.
 */
import { writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { goodFor } from "../../src/model-words.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  if (process.env.ICHOR_BROWSER === "1") {
    console.error("ICHOR_BROWSER=1 asks for the browser step, but no Chromium was found.")
    process.exit(1)
  }
  console.log("Chromium not installed; browser step skipped.")
  process.exit(0)
}

// Ichor runs this beside all other tests: a page may then take long to come. What is checked does not depend on these.
const FIRST_WAIT = 90_000
const WAIT = 45_000
const SETTLE = 6_000
const NAMES = ["Claude Opus 5.6", "Claude Sonnet 5.6", "Claude Haiku 5.5", "Gemini Neon"]
const OPUS = "Claude Opus 5.6"
const GOD_TRIGGER = `document.querySelector('.mp-trigger[aria-label^="Model of the God"]')`
const HEAD = `document.querySelector(".mp-head-btn")`

const writeShots = process.argv.includes("--shots")
const shotsDir = join(process.env.HOME || homedir(), "ichor", "shots")
const saveShot = async (page: Page, name: string) => {
  if (writeShots) await page.shot(join(shotsDir, name))
}

const failures: string[] = []
let passed = 0
function check(ok: boolean, what: string) {
  if (ok) passed++
  else failures.push(what)
}

/** Runs one part; a step that cannot be done is a failure and the other parts still run. */
async function part(name: string, run: () => Promise<void>) {
  try {
    await run()
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** Waits for a condition, and says whether it came. */
async function settle(page: Page, expression: string): Promise<boolean> {
  return await page.waitFor(expression, { timeout: SETTLE }).then(() => true, () => false)
}

const rowExpr = (name: string) =>
  `[...document.querySelectorAll(".mp-panel .mp-row")].find(r => r.querySelector(".mp-name")?.textContent?.trim() === ${JSON.stringify(name)})`

async function center(page: Page, find: string, label: string): Promise<[number, number]> {
  return await page.waitFor<[number, number]>(`(() => {
    const el = (${find});
    if (!el) return null;
    let r = el.getBoundingClientRect();
    const clip = el.closest(".mp-body")?.getBoundingClientRect();
    if (r.top < 0 || r.bottom > window.innerHeight || (clip && (r.top < clip.top || r.bottom > clip.bottom))) {
      el.scrollIntoView({ block: "center", inline: "nearest" });
      r = el.getBoundingClientRect();
    }
    return r.width > 0 && r.height > 0 ? [r.left + r.width / 2, r.top + r.height / 2] : null;
  })()`, { label })
}

async function tapEl(page: Page, find: string, label: string) {
  await page.tap(await center(page, find, label))
}

async function mouseTo(page: Page, x: number, y: number) {
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 })
}

async function clickEl(page: Page, find: string, label: string) {
  const [x, y] = await center(page, find, label)
  await mouseTo(page, x, y)
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 })
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 })
}

/** A fresh page, loaded once, so that one part's open picker never reaches the next. */
async function go(page: Page, url: string, ready: string, timeout = WAIT) {
  await page.goto("about:blank", timeout)
  await page.goto(url, timeout)
  await page.waitFor(ready, { label: `${url} ready`, timeout }).catch(async (e: Error) => {
    const seen = await page.eval<string>(`JSON.stringify({ at: location.href, head: ${HEAD}?.textContent ?? null, text: document.body.innerText.slice(0, 200) })`)
    throw new Error(`${e.message}; the page shows ${seen}`)
  })
}

/** Waits until the panel is there and no longer moves. */
async function panelStill(page: Page) {
  await page.waitFor(
    `Boolean(document.querySelector(".mp-panel")) && document.querySelector(".mp-panel").getAnimations().length === 0`,
    { label: "picker open and still" },
  )
}

async function desktopNames(page: Page, where: string, trigger: string, shot: string) {
  await clickEl(page, trigger, `${where} trigger`)
  await panelStill(page)
  await page.waitFor(`document.activeElement === document.querySelector(".mp-popover input.mp-search")`, { label: `${where}: search focused` })
  await page.waitFor(`Boolean(document.querySelector(".mp-popover .mp-row"))`, { label: `${where}: models loaded`, timeout: WAIT })

  const measure = async (name: string, how: string) => {
    const m = await page.eval<{ sw: number; cw: number } | null>(`(() => {
      const el = (${rowExpr(name)})?.querySelector(".mp-name");
      return el ? { sw: el.scrollWidth, cw: el.clientWidth } : null;
    })()`)
    check(!!m && m.sw <= m.cw, `1440 ${where}, ${how}: "${name}" ${m ? `is cut, gets ${m.cw} of ${m.sw} px` : "is not in the opening list"}`)
  }

  await mouseTo(page, 1, 1)
  for (const name of NAMES) await measure(name, "at rest")
  await saveShot(page, shot)
  for (const name of NAMES) {
    await part(`1440 ${where}, hover ${name}`, async () => {
      const [x, y] = await center(page, rowExpr(name), `row ${name}`)
      await mouseTo(page, x - 2, y)
      await mouseTo(page, x, y)
      await page.waitFor(`(${rowExpr(name)})?.hasAttribute("data-active")`, { label: `${name} active under the mouse` })
      await measure(name, "with the mouse on the row")
    })
  }

  const side = await page.eval<{ panel: number; body: number }>(`(() => {
    const p = document.querySelector(".mp-popover"), b = p.querySelector(".mp-body");
    return { panel: p.scrollWidth - p.clientWidth, body: b.scrollWidth - b.clientWidth };
  })()`)
  check(side.panel <= 0 && side.body <= 0, `1440 ${where}: scrolls sideways (panel ${side.panel} px, list ${side.body} px)`)

  await mouseTo(page, 1, 1)
  let reached = false
  for (let i = 0; i < 12 && !reached; i++) {
    await page.press("Tab")
    reached = await page.eval<boolean>(`Boolean(document.activeElement?.matches(".mp-popover .mp-hist-btn"))`)
  }
  check(reached && await settle(page, `getComputedStyle(document.activeElement).opacity === "1"`),
    `1440 ${where}: Tab from the search does not reach a shown Details button`)
  await page.press("Escape")
  await page.waitFor(`!document.querySelector(".mp-popover")`, { label: `${where}: popover closed` })
}

async function typedField(page: Page, url: string, width: number, height: number, low: number, pick: { spec: string; name: string }) {
  const at = `${width}x${low}`
  await page.setViewport({ width, height, scale: 3, mobile: true, touch: true })
  await go(page, url, `Boolean(${HEAD}?.textContent?.includes("Claude"))`)
  await tapEl(page, HEAD, "chat head")
  await panelStill(page)
  await tapEl(page, `document.querySelector(".mp-sheet .mp-another-toggle")`, "Another one")
  const field = `document.querySelector(".mp-sheet .mp-manual-input")`
  await page.waitFor(`document.activeElement === ${field}`, { label: `${at}: typed field focused` })

  // The keyboard opens: the window gets lower after the field has focus.
  await page.setViewport({ width, height: low, scale: 3, mobile: true, touch: true })
  await page.waitFor(`window.innerHeight === ${low} && document.querySelector(".mp-sheet").getBoundingClientRect().height <= ${low}`, { label: `${at}: low window` })

  const state = `(() => {
    const sheet = document.querySelector(".mp-sheet");
    const f = sheet.querySelector(".mp-manual-input").getBoundingClientRect();
    const b = sheet.querySelector(".mp-body").getBoundingClientRect();
    const shown = s => { const el = sheet.querySelector(s); return !!el && el.getClientRects().length > 0 };
    return {
      top: Math.round(f.top), bottom: Math.round(f.bottom),
      from: Math.round(Math.max(0, b.top)), to: Math.round(Math.min(window.innerHeight, b.bottom)),
      inside: f.height > 0 && f.top >= Math.max(0, b.top) - 1 && f.bottom <= Math.min(window.innerHeight, b.bottom) + 1,
      levels: shown(".mp-levels"), foot: shown(".mp-foot"),
    };
  })()`
  const look = async (when: string) => {
    await settle(page, `(() => { const s = ${state}; return s.inside && !s.levels && !s.foot })()`)
    const s = await page.eval<{ top: number; bottom: number; from: number; to: number; inside: boolean; levels: boolean; foot: boolean }>(state)
    check(s.inside, `${at}, ${when}: typed field at ${s.top}-${s.bottom} px, the list shows ${s.from}-${s.to} px`)
    check(!s.levels && !s.foot, `${at}, ${when}: still shown:${s.levels ? " .mp-levels" : ""}${s.foot ? " .mp-foot" : ""}`)
  }

  await look("before the first letter")
  await page.press("a")
  await page.waitFor(`${field}.value === "a"`, { label: `${at}: letter typed` })
  await look("after typing 'a'")
  await saveShot(page, `q85-${width}-typed.png`)

  await page.press("Backspace")
  await page.keys(pick.spec)
  await page.waitFor(`${field}.value === ${JSON.stringify(pick.spec)}`, { label: `${at}: model typed` })
  await tapEl(page, `document.querySelector(".mp-sheet .mp-manual button")`, "Use")
  check(await settle(page, `!document.querySelector(".mp-sheet")`), `${at}: tapping Use does not close the sheet`)
  check(await settle(page, `Boolean(${HEAD}?.textContent?.includes(${JSON.stringify(pick.name)}))`), `${at}: the head does not show "${pick.name}" after Use`)
}

async function details(page: Page, width: number, open: () => Promise<void>, press: () => Promise<void>) {
  await open()
  await panelStill(page)
  await press()
  await page.waitFor(`Boolean(document.querySelector(".mp-panel .mp-hist-box"))`, { label: `${width}: Details open` })
  const got = await page.eval<{ text: string; sw: number; cw: number; sh: number; ch: number } | null>(`(() => {
    const el = document.querySelector(".mp-panel .mp-hist-good");
    return el ? { text: el.textContent, sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight } : null;
  })()`)
  const want = goodFor("claudeAgent/claude-opus-5-6")
  check(!!got, `${width}: Details of ${OPUS} has no .mp-hist-good with the whole sentence`)
  if (got) {
    check(got.text === want, `${width}: Details says "${got.text}", expected "${want}"`)
    check(got.sw <= got.cw && got.sh <= got.ch + 1, `${width}: the sentence is cut (${got.cw} of ${got.sw} px wide, ${got.ch} of ${got.sh} px high)`)
  }
  if (width === 390) await saveShot(page, "q85-390-details.png")
}

const now = Date.now()
const opus = "claudeAgent/claude-opus-5-6:medium"
const model = (provider: string, id: string, name: string, maker: string) => ({
  id, key: `${provider}/${id}`, name, maker, optionId: "effort", levels: ["low", "medium", "high", "max"], level: "medium", favorite: true,
})
const srv = await startIchor({
  docs: [
    { kind: "server", id: "gamma", doc: { id: "gamma", ssh: null, on: true } },
    {
      kind: "project",
      id: "w-forge",
      doc: {
        id: "w-forge", name: "Forge", url: "https://github.com/acme/forge", branch: "main", rule: "any", servers: [], push: "ask",
        models: { god: opus, leader: opus, party: opus, judge: opus, helper: opus },
        routing: "", fallback: "ask",
      },
    },
    { kind: "message", id: "000000000000000000000001", doc: { id: "000000000000000000000001", project: "w-forge", from: "god", text: "Ready when you are.", at: now - 500_000 } },
  ],
  beforeStart(ichorHome) {
    writeFileSync(join(ichorHome, "models.json"), JSON.stringify({
      v: 1,
      servers: [{
        id: "gamma", at: now - 60_000, ok: true, more: 0, goodAt: now - 60_000,
        providers: [
          {
            id: "claudeAgent", driver: "claudeAgent", canRun: true, more: 0,
            models: [
              model("claudeAgent", "claude-opus-5-6", OPUS, "Anthropic"),
              model("claudeAgent", "claude-sonnet-5-6", "Claude Sonnet 5.6", "Anthropic"),
              model("claudeAgent", "claude-haiku-5-5", "Claude Haiku 5.5", "Anthropic"),
            ],
          },
          { id: "antigravity", driver: "antigravity", canRun: true, more: 0, models: [model("antigravity", "gemini-4-neon", "Gemini Neon", "Google")] },
        ],
      }],
    }), { mode: 0o600 })
  },
})

try {
  await withPage({ viewport: "phone", theme: "dark" }, async page => {
    await srv.signIn(page)
    const chat = `${srv.url}/#w/w-forge/chat`
    const settings = `${srv.url}/#w/w-forge/setup/models`
    const headReady = `Boolean(${HEAD}?.textContent?.includes("Claude"))`
    const desktop = () => page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false, touch: false })

    await desktop()
    // The first load of a new server and browser is the slowest.
    await part("first load", () => go(page, chat, headReady, FIRST_WAIT))
    await part("1440 head", async () => {
      await go(page, chat, headReady)
      await desktopNames(page, "God's head", HEAD, "q85-1440-head.png")
    })
    await part("1440 settings", async () => {
      // Open before the model list arrives. Search must still get focus.
      await page.cdp("Network.enable", {})
      await page.cdp("Network.emulateNetworkConditions", { offline: false, latency: 250, downloadThroughput: -1, uploadThroughput: -1 })
      await go(page, settings, `Boolean(${GOD_TRIGGER}?.textContent?.includes("Claude"))`)
      await desktopNames(page, "settings", GOD_TRIGGER, "q85-1440-settings.png")
    })
    await part("1440 Details", async () => {
      await go(page, chat, headReady)
      await details(page, 1440, () => clickEl(page, HEAD, "chat head"), async () => {
        // The button shows, and moves into the row, only once the mouse is on the row.
        const [x, y] = await center(page, rowExpr(OPUS), `row ${OPUS}`)
        await mouseTo(page, x, y)
        await page.waitFor(`(${rowExpr(OPUS)})?.hasAttribute("data-active")`, { label: `${OPUS} active under the mouse` })
        await clickEl(page, `document.querySelector('.mp-popover button.mp-hist-btn[aria-label="Details for ${OPUS}"]')`, "Details")
      })
    })

    await part("390 Details", async () => {
      await page.setViewport("phone")
      await go(page, chat, headReady)
      await details(page, 390, () => tapEl(page, HEAD, "chat head"),
        () => tapEl(page, `document.querySelector('.mp-sheet button.mp-hist-btn[aria-label="Details for ${OPUS}"]')`, "Details"))
    })

    // Last, because these choose another model for the God.
    await part("390x460 typed", () => typedField(page, chat, 390, 844, 460, { spec: "claudeAgent/claude-haiku-5-5", name: "Claude Haiku 5.5" }))
    await part("360x340 typed", () => typedField(page, chat, 360, 640, 340, { spec: "claudeAgent/claude-sonnet-5-6", name: "Claude Sonnet 5.6" }))
  })
} finally {
  await srv.close()
}

if (failures.length) {
  console.error(`model-picker-fit: ${failures.length} failed, ${passed} passed\n- ${failures.join("\n- ")}`)
  process.exit(1)
}
console.log(`All model-picker-fit checks passed (${passed} assertions${writeShots ? ", screenshots saved" : ""}).`)
process.exit(0)
