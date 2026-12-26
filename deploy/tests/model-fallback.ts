/** The three choices at a limit, from the radio through the project order to the model actually picked. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Project } from "../../src/types.ts"
import { MODEL_ITEMS, ModelSettings } from "../../src/web/model-settings.tsx"
import { Space } from "../../src/web/settings/row.tsx"
import { findChromium, withPage } from "../page-kit.ts"
import { enter, made, start, stored } from "../settings-kit.ts"
import { size } from "../settings-shots.ts"

function rendered(p: Project, expected: "default" | "ask" | "auto") {
  // Each render needs its own keeper. Server rendering never runs the effect that receives changes.
  const html = renderToStaticMarkup(createElement(Space.Provider, { value: expected }, createElement(ModelSettings, { p })))
  const group = html.split('data-setting="fallback"')[1]?.split('role="radiogroup"')[1]?.split("</div>")[0]
  assert.ok(group, "Missing limit choices")
  const radios = group.match(/<input\b[^>]*type="radio"[^>]*>/g) ?? []
  const value = (tag: string) => tag.match(/value="([^"]+)"/)?.[1]
  assert.deepEqual(radios.map(value), ["default", "ask", "auto"])
  assert.deepEqual(radios.filter(tag => /\schecked(?:=|\s|\/?>)/.test(tag)).map(value), [expected])
  assert.match(group, /Only with a rule<\/b><small>Switch when a rule fits/)
  assert.match(group, /Ask me<\/b><small>Wait for the owner to choose/)
  assert.match(group, /Go on with another<\/b><small>Try the next eligible model automatically/)
  assert.match(MODEL_ITEMS.fallback.help, /busy or out of quota/)
  assert.match(MODEL_ITEMS.fallback.help, /thinking levels share the same quota/)
}

async function policies() {
  const { orders, setProject } = await import("../../src/orders/project.ts")
  const { get } = await import("../../src/store.ts")
  const { pick, spent } = await import("../../src/models.ts")
  const first = "x/first", next = "x/next", leader = "x/leader"
  const { id } = setProject({
    url: "https://example.invalid/limits.git",
    models: { party: first, leader },
    allowed: { party: [next] },
  })
  function read(expected?: Project["fallback"]): Project {
    const p = get("project", id)!
    assert.equal(p.fallback, expected)
    assert.equal(Object.hasOwn(p, "fallback"), expected !== undefined)
    return p
  }
  const fit = { wanted: first, fit: [first] }
  const own = { ...fit, own: { party: first } }
  const asksOwner = (result: ReturnType<typeof pick>) =>
    assert.ok("wait" in result && result.owner === true && result.cause === "owner" && result.wants?.models.some(m => m.until === undefined), JSON.stringify(result))
  const waitsForLimit = (result: ReturnType<typeof pick>) =>
    assert.ok("wait" in result && result.owner === false && result.cause === "limit" && !result.wants?.models.some(m => m.until === undefined), JSON.stringify(result))
  const created = read("auto")
  rendered(created, "auto")
  orders.project({ id, fallback: null })
  const original = read()
  rendered(original, "default")
  spent(first)
  assert.deepEqual(pick(original, "party", fit), { model: next })
  asksOwner(pick(original, "party"))
  asksOwner(pick(original, "party", own))

  orders.project({ id, fallback: "ask" })
  rendered(read("ask"), "ask")
  orders.project({ id, branch: "trunk" })
  const ask = read("ask")
  assert.equal(ask.branch, "trunk")
  asksOwner(pick(ask, "party", fit))
  assert.throws(() => orders.project({ id, fallback: "default" }), /none of the choices/)
  read("ask")

  orders.project({ id, fallback: "auto" })
  const auto = read("auto")
  rendered(auto, "auto")
  assert.deepEqual(pick(auto, "party"), { model: next })
  assert.deepEqual(pick(auto, "party", own), { model: next })
  spent(next)
  waitsForLimit(pick(auto, "party", fit))
  assert.deepEqual(pick({ ...auto, allowed: {} }, "party", fit), { model: leader })

  orders.project({ id, fallback: null })
  const reset = read()
  waitsForLimit(pick(reset, "party", fit))
  waitsForLimit(pick({ ...reset, allowed: {} }, "party", fit))
  console.log("New workspaces switch automatically. All three saved choices match provider limits.")
  return created
}

async function phone(p: Project) {
  if (!findChromium()) return console.log("Ask me tap and reload skipped because Chromium is unavailable.")
  made.project!.push(p)
  const ichor = await start()
  try {
    await withPage({}, async page => {
      await size(page, 390)
      await enter(page, ichor.url, "owner", `w/${p.id}/setup/models`)
      const row = `document.querySelector('.st-main [data-setting="fallback"]')`
      const selected = `${row}?.querySelector('input:checked')?.value`
      await page.waitFor(`${selected} === "auto"`, { label: "Automatic before saving" })
      assert.equal(stored(ichor.home, "project", p.id).fallback, "auto")
      const point = await page.eval<{ x: number; y: number }>(`(() => {
        for (const animation of document.getAnimations()) try { animation.finish() } catch {}
        const ask = ${row}.querySelector('input[value=ask]')
        ask.scrollIntoView({ block: "center", behavior: "instant" })
        const r = ask.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`)
      await page.tap(point)
      await page.waitFor(`${row}?.dataset.state === "saved"`, { label: "Ask me saved" })
      assert.equal(stored(ichor.home, "project", p.id).fallback, "ask")
      await page.reload()
      await page.waitFor(`${selected} === "ask"`, { label: "Ask me after reload" })
      console.log("390 px: tapped Ask me from automatic and reopened with Ask me selected.")
    })
  } finally { await ichor.close() }
}

const home = mkdtempSync(join(tmpdir(), "ichor-model-fallback-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.TS_KEY = ""
try {
  await phone(await policies())
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
