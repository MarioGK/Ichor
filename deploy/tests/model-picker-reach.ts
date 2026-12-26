/** Shared picker with two routes to each Claude model and a limited current God. */
import { Database } from "bun:sqlite"
import { strict as assert } from "node:assert"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  if (process.env.ICHOR_BROWSER === "1") throw new Error("ICHOR_BROWSER=1 requires Chromium")
  console.log("Chromium not installed; browser step skipped.")
  process.exit(0)
}

const now = Date.now()
const god = "claudeAgent/claude-opus-5-5:medium"
const providers = ["claudeAgent", "antigravity"].map(provider => ({
  id: provider, driver: provider, canRun: true, more: 0,
  models: ["Opus", "Sonnet"].map(family => {
    const id = `claude-${family.toLowerCase()}-5-5`
    return {
      id, key: `${provider}/${id}`, maker: "Anthropic", name: `Claude ${family} 5.5`,
      optionId: provider === "claudeAgent" ? "effort" : "thought_level",
      levels: ["low", "medium", "high", "max"], level: "medium", favorite: provider === "antigravity",
    }
  }),
}))
const srv = await startIchor({
  docs: [
    { kind: "server", id: "gamma", doc: { id: "gamma", ssh: null, on: true } },
    { kind: "settings", id: "main", doc: {
      id: "main", limits: [{ model: god, until: now + 7_200_000 }],
      rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 40, idle_min: 30, delete_days: 7 },
    } },
    { kind: "project", id: "w-forge", doc: {
      id: "w-forge", name: "Forge", url: "https://github.com/acme/forge", branch: "main",
      rule: "any", servers: [], push: "ask", routing: "", fallback: "ask",
      models: { god, leader: god, party: god, judge: god, helper: god },
    } },
    { kind: "message", id: "000000000000000000000001", doc: {
      id: "000000000000000000000001", project: "w-forge", from: "god", text: "Ready.", at: now - 500_000,
    } },
  ],
  beforeStart(home) {
    writeFileSync(join(home, "models.json"), JSON.stringify({
      v: 1, servers: [{ id: "gamma", at: now, goodAt: now, ok: true, more: 0, providers }],
    }), { mode: 0o600 })
  },
})

const head = 'document.querySelector(".mp-head-btn")'
const search = 'document.querySelector(".mp-search")'
const still = 'document.querySelector(".mp-panel")?.getAnimations().length === 0'
const controls = `[".mp-levels", ".mp-foot"].map(s => document.querySelector(s)?.getBoundingClientRect().height || 0)`
const rows = '[...document.querySelectorAll(".mp-row")]'

async function tap(page: Page, selector: string) {
  const point = await page.waitFor<[number, number]>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return;
    el.scrollIntoView({ block: "nearest" });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (r.height && el.contains(document.elementFromPoint(x, y))) return [x, y];
  })()`, { label: `reachable ${selector}` })
  await page.tap(point)
}

async function checkRows(page: Page, where: string, expected: string[]) {
  const seen = await page.eval<string[]>(`${rows}.map(row => {
    const name = row.querySelector(".mp-name"), via = row.querySelector(".mp-provider");
    if (!via || [name, via].some(el => !el.clientHeight || el.scrollHeight > el.clientHeight + 1 ||
        el.scrollWidth > el.clientWidth || getComputedStyle(el).visibility !== "visible")) return "missing or clipped provider/name";
    const text = name.textContent + " " + via.textContent;
    const star = row.querySelector(".mp-star");
    const action = star.getAttribute("aria-pressed") === "true" ? "Remove " + text + " from favourites" : "Add " + text + " to favourites";
    if (row.getAttribute("aria-label") !== text || row.querySelector(".mp-hist-btn").ariaLabel !== "Details for " + text ||
        star.ariaLabel !== action) return "ambiguous action for " + text;
    return text;
  })`)
  assert.deepEqual(seen.sort(), expected.slice().sort(), where)
  assert(await page.eval<boolean>(`[...document.querySelectorAll(".mp-panel, .mp-body, .mp-row")].every(el => el.scrollWidth <= el.clientWidth + 1)`),
    `${where} scrolls sideways`)
}

async function wholeRows(page: Page, where: string) {
  const bounds = await page.eval<{ top: number; bottom: number; rows: number[][]; count: number }>(`(() => {
    const clip = document.querySelector(".mp-body").getBoundingClientRect();
    const top = Math.max(0, clip.top), bottom = Math.min(innerHeight, clip.bottom);
    const rows = ${rows}.map(el => {
      const r = el.getBoundingClientRect();
      return [r.top, r.bottom];
    });
    return { top, bottom, rows, count: rows.filter(([a,b]) => b > a && a >= top && b <= bottom).length };
  })()`)
  assert(bounds.count >= 2, `${where} needs two complete rows: ${JSON.stringify(bounds)}`)
  console.log(where, bounds)
}

const db = new Database(join(srv.home, "ichor.db"), { readonly: true })
function project() {
  const row = db.query("SELECT json FROM docs WHERE kind='project' AND id='w-forge'").get() as { json: string }
  return JSON.parse(row.json) as { models: { god: string }; allowed?: { god?: string[] } }
}

const all = providers.flatMap(p => p.models.map(m => `${m.name} via ${p.id}`))
const phone = (height: number, width = 360) => ({ width, height, scale: 3, mobile: true, touch: true })

// Measure before any action that could scroll the pane. Tap only the measured centres.
async function visibleChoice(page: Page, where: string) {
  const state = await page.eval<{
    labels: string[]; clipped: string[]; scroll: number[]; points: Record<string, [number, number]>
  }>(`(() => {
    const pane = document.querySelector(".mp-levels");
    const box = pane.getBoundingClientRect();
    const footer = document.querySelector(".mp-foot").getBoundingClientRect();
    const top = Math.max(box.top, visualViewport.offsetTop);
    const bottom = Math.min(box.bottom, footer.top, visualViewport.offsetTop + visualViewport.height);
    const clipped = [], points = {}, labels = [];
    for (const el of pane.querySelectorAll(".mp-levels-head b, .mp-levels-head small, .mp-limit, button")) {
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      const label = el.dataset.level || el.textContent;
      labels.push(label);
      if (r.top < top || r.bottom > bottom || r.left < Math.max(0, box.left) ||
          r.right > Math.min(innerWidth, box.right) || !r.height || !r.width ||
          !el.contains(document.elementFromPoint(x, y)) || el.scrollHeight > el.clientHeight + 1 ||
          el.scrollWidth > el.clientWidth + 1 || (el.matches("button") && (r.height < 44 || r.width < 44))) {
        clipped.push([label, r.toJSON(), top, bottom]);
      }
      points[label] = [x, y];
    }
    return { labels, clipped, points, scroll: [pane.scrollTop, pane.scrollHeight - pane.clientHeight] };
  })()`)
  assert.deepEqual(state.clipped, [], where)
  assert.deepEqual(state.scroll, [0, 0], where)
  assert.match(state.labels[2]!, /^At its limit until /)
  assert.deepEqual(state.labels, ["Claude Opus 5.5 via claudeAgent", "How hard it thinks", state.labels[2],
    "low", "medium", "high", "max", "Use anyway"], where)
  return state.points
}

async function shortChoice(page: Page, allow: string, width: number, enter: boolean) {
  const where = `${width}×420 ${enter ? "Enter" : "tap"}`
  await page.setViewport(phone(740, width))
  await tap(page, allow)
  await page.waitFor(still)
  await tap(page, ".mp-search")
  await page.waitFor(`document.activeElement === ${search}`)
  await page.setViewport(phone(420, width))
  await page.waitFor('innerHeight === 420 && document.querySelector(".mp-sheet").clientHeight <= 420')
  await page.keys("opus claudeagent")
  await page.waitFor(`${rows}.length === 1 && ${controls}.every(h => !h)`)
  const before = await page.eval('[scrollY, document.querySelector(".panel")?.scrollTop]')
  if (enter) await page.press("Enter")
  else await tap(page, ".mp-row .mp-name")
  await page.waitFor(`${controls}.every(h => h > 0) && document.querySelector(".mp-use-btn")?.textContent === "Use anyway"`)
  const points = await visibleChoice(page, where)
  await page.waitFor('document.activeElement.matches(".mp-level-btn[aria-checked=true]")')
  assert.equal(await page.eval(`${search}.value`), "opus claudeagent")
  assert.deepEqual(await page.eval('[scrollY, document.querySelector(".panel")?.scrollTop]'), before)
  await page.tap(points.high!)
  await page.waitFor('document.querySelector(".mp-level-btn[aria-checked=true]")?.dataset.level === "high"')
  if (enter) {
    await page.press("ArrowLeft")
    await page.waitFor(`document.activeElement === ${search} && ${search}.value === "opus claudeagent"`)
    await page.press("Enter")
    await page.waitFor('document.activeElement.matches(".mp-level-btn[aria-checked=true][data-level=high]")')
  }
  const ready = await visibleChoice(page, where)
  assert.equal(project().allowed?.god?.length ?? 0, 0)
  assert.deepEqual(await page.eval("window.allowedWrites"), [])
  await page.tap(ready["Use anyway"]!)
  await page.waitFor('!document.querySelector(".mp-panel") && !!document.querySelector(".ms-chip")')
  const expected = god.replace(":medium", ":high")
  assert.deepEqual(project().allowed?.god, [expected])
  assert.deepEqual(await page.eval("window.allowedWrites"), [[expected]])
  console.log(where, "fully visible, confirmed once", expected)
}

try {
  await withPage({ viewport: { width: 1440, height: 420 }, theme: "dark" }, async page => {
    await srv.signIn(page, "w/w-forge/chat")
    await page.waitFor(`${head}?.textContent.includes("Claude Opus")`, { timeout: 90_000 })
    await page.eval(`${head}.click()`)
    await page.waitFor(`${still} && document.querySelector(".mp-row[data-current][data-limited] .mp-limit")?.clientHeight > 0`)
    await wholeRows(page, "1440×420 with active limit")
    await checkRows(page, "current and favourites", all.filter(s => !s.includes("Sonnet 5.5 via claudeAgent")))
    assert(await page.eval<boolean>(`${controls}.every(h => h > 0) && document.querySelector(".mp-levels .mp-limit").clientHeight > 0`))
    await page.eval(`document.querySelector('.mp-rail-btn[aria-label="Anthropic"]').click()`)
    await page.waitFor(`${rows}.length === 4`)
    await checkRows(page, "maker", all)
    await page.press("Escape")
    await page.waitFor('!document.querySelector(".mp-panel")')

    await page.setViewport(phone(740))
    await tap(page, ".mp-head-btn")
    await page.waitFor(`${still} && ${controls}.every(h => h > 0)`)
    await tap(page, ".mp-search")
    await page.waitFor(`document.activeElement === ${search}`)
    await page.setViewport(phone(420))
    await page.waitFor('innerHeight === 420 && document.querySelector(".mp-sheet").clientHeight <= 420')
    await page.keys("claude")
    await page.waitFor(`${search}.value === "claude" && document.activeElement === ${search} && ${controls}.every(h => !h)`)
    await checkRows(page, "phone search", all)
    await wholeRows(page, "360×420 typing")
    await page.press("Tab")
    await page.waitFor(`${search}.value === "claude" && ${controls}.every(h => h > 0)`)
    await page.press("Tab", { shift: true })
    await page.waitFor(`document.activeElement === ${search} && ${controls}.every(h => !h)`)
    await page.eval(`${search}.setSelectionRange(6, 6)`)
    await page.keys(" sonnet antigravity")
    await page.waitFor(`${rows}.length === 1 && ${controls}.every(h => !h)`)
    await checkRows(page, "single filtered result", ["Claude Sonnet 5.5 via antigravity"])
    await tap(page, ".mp-row .mp-name")
    await page.waitFor(`${search}.value && ${controls}.every(h => h > 0) && document.querySelector(".mp-row[data-current]") !== null`)
    assert.equal(project().models.god, "antigravity/claude-sonnet-5-5:medium")
    await tap(page, '.mp-level-btn[data-level="high"]')
    await page.waitFor(`!document.querySelector(".mp-panel") && ${head}.textContent.toLowerCase().includes("high")`)
    assert.equal(project().models.god, "antigravity/claude-sonnet-5-5:high")

    // A once-only choice must wait for confirmation even when Enter selects the limited result.
    await page.setViewport("phone")
    await page.goto(`${srv.url}/#w/w-forge/setup/models`)
    const allow = '.mp-trigger[aria-label="Allow another model for God"]'
    await page.waitFor(`!!document.querySelector('${allow}')`, { timeout: 45_000 })
    await page.eval(`document.querySelector('${allow}').closest("details").open = true`)
    await tap(page, allow)
    await page.waitFor(still)
    await tap(page, ".mp-search")
    await page.waitFor(`document.activeElement === ${search}`)
    await page.keys("sonnet claudeagent")
    await page.waitFor(`${rows}.length === 1 && ${controls}.every(h => !h)`)
    await page.press("Enter")
    await page.waitFor(`document.activeElement.matches(".mp-level-btn") && document.querySelector(".mp-use-btn")?.textContent === "Use"`)
    assert.equal(project().allowed?.god?.length ?? 0, 0)
    await tap(page, ".mp-clear")
    await page.waitFor(`document.activeElement === ${search} && !${search}.value`)
    await page.keys("opus claudeagent")
    await page.waitFor(`${rows}.length === 1 && ${controls}.every(h => !h)`)
    await page.press("Enter")
    await page.waitFor(`${controls}.every(h => h > 0) && document.activeElement.matches(".mp-level-btn") &&
      document.querySelector(".mp-use-btn")?.textContent === "Use anyway"`)
    assert.equal(project().allowed?.god?.length ?? 0, 0)
    await tap(page, ".mp-use-btn")
    await page.waitFor('!document.querySelector(".mp-panel") && !!document.querySelector(".ms-chip")')
    assert.deepEqual(project().allowed?.god, [god])
    console.log("Saved antigravity Sonnet high and confirmed limited claudeAgent Opus medium.")
    await page.eval(`(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function(data) {
        if (typeof data === "string" && data.startsWith("{")) {
          const msg = JSON.parse(data);
          if (msg.order === "project" && msg.allowed?.god) window.allowedWrites.push(msg.allowed.god);
        }
        return send.call(this, data);
      };
      window.allowedWrites = [];
    })()`)
    for (const width of [360, 390]) {
      for (const enter of [false, true]) {
        await page.setViewport("phone")
        await tap(page, '.ms-chip-btn[title="Remove"]')
        await page.waitFor('!document.querySelector(".ms-chip")')
        await page.eval("window.allowedWrites = []")
        await shortChoice(page, allow, width, enter)
      }
    }
  })
} finally {
  db.close()
  await srv.close()
}
