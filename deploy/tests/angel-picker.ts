/** Choose a reviewer from the workspace and confirm the choice survives reload. */
import assert from "node:assert/strict"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Project } from "../../src/types.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Angel model picker skipped (no Chromium).")
  process.exit(0)
}
const now = Date.now()
const second = "codex/gpt-6.3-astra"
function provider(key: string, name: string, maker: string) {
  const driver = key.split("/")[0]!
  return { id: driver, driver, canRun: true, more: 0, models: [
    { id: key.slice(driver.length + 1), key, name, maker, levels: [], favorite: false },
  ] }
}
const app = await startIchor({
  docs: [
    { kind: "server", id: "beta-gods", doc: { on: true, only: "gods", ssh: null } },
    { kind: "server", id: "husk", doc: { on: true, ssh: null } },
    { kind: "project", id: "forge", doc: {
      name: "Forge", url: "https://github.com/acme/forge", branch: "main", rule: "any", servers: [], push: "ask",
      models: { ...BALANCED, god: second }, fallback: "auto",
    } },
  ],
  async beforeStart(home) {
    await Bun.write(home + "/models.json", JSON.stringify({ v: 1, servers: [
      { id: "beta-gods", at: now, goodAt: now, ok: true, more: 0, providers: [
        provider(FLASH_ANGEL, "DeepSeek V4.1 Flash", "DeepSeek"), provider(second, "GPT 6.3 Astra", "OpenAI"),
      ] },
      { id: "husk", at: now, goodAt: now, ok: true, more: 0, providers: [
        provider("opencode/zai-coding-plan/glm-5.4", "GLM 5.4", "Z.ai"),
      ] },
    ] }))
  },
})
try {
  await withPage({ chromeBin, viewport: "phone" }, async page => {
    const angel = 'document.querySelector(\'.mp-trigger[aria-label^="Model of the Angel"]\')'
    const current = () => app.ts.get<Project>("project", "forge")!.models.judge
    async function click(target: string) {
      await page.waitFor(`!!(${target})`, { label: target, timeout: 3000 })
      const point = await page.eval<[number,number]>(`(() => {
        const el = ${target}
        el.scrollIntoView({block:"center", behavior:"instant"})
        const b = el.getBoundingClientRect()
        return [b.x+b.width/2,b.y+b.height/2]
      })()`)
      await page.tap(point)
    }
    for (const width of [360, 390, 1440]) {
      await page.setViewport({ width, height: width === 360 ? 740 : 900, mobile: width < 600, touch: true })
      await app.signIn(page, "w/forge/setup/models")
      await page.waitFor("!!document.querySelector('.ms-sets-grid .ms-set-btn')", { label: "model catalogue" })
      assert.ok(await page.eval(`!!${angel}`), "Flash must be an editable Angel choice")
      const flash = current() === FLASH_ANGEL
      const next = flash ? second : FLASH_ANGEL
      await click(angel)
      await page.waitFor("!!document.querySelector('.mp-rail-btn')", { label: "reviewer choices" })
      await Bun.sleep(240)
      assert.equal(await page.eval(`!!document.querySelector('.mp-rail-btn[aria-label="Z.ai"]')`), false, "Worker-only GLM offered for Angel")
      await click(`document.querySelector('.mp-rail-btn[aria-label="${flash ? "OpenAI" : "DeepSeek"}"]')`)
      const row = `[...document.querySelectorAll('.mp-row')].find(r=>r.textContent.includes('${flash ? "Astra" : "Flash"}'))`
      await page.waitFor(`!!${row}`, { label: "other reviewer" })
      assert.equal(await page.eval("document.documentElement.scrollWidth <= innerWidth"), true)
      await Bun.sleep(160)
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/angel-" + width + ".png")
      await click(row)
      for (let i = 0; i < 60 && current() !== next; i++) await Bun.sleep(50)
      assert.equal(current(), next)
      await page.reload()
      await page.waitFor(`${angel}?.textContent.includes('${flash ? "Astra" : "Flash"}')`, { label: "saved Angel on reload" })
      console.log(width, "px Angel saved and reloaded", next)
    }
  })
} finally { await app.close() }
