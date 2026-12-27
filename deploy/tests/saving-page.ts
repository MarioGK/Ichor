/** Preview, cancel and apply Saving with real settings orders and a temporary workspace. */
import assert from "node:assert/strict"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import { GLM_53_FAST, OPEN_CODE_GLM } from "../../src/model-list.ts"
import type { Project } from "../../src/types.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Saving preview skipped (no Chromium).")
  process.exit(0)
}
const astra = "codex/gpt-6.3-astra", opus = "claudeAgent/claude-opus-5-6"
const helper = "custom/keep-this-helper"
const widths = [360, 390, 1440]
const expected = { god: astra, leader: astra, party: FLASH_ANGEL, judge: FLASH_ANGEL, helper }
const allowed = { god: [opus], leader: [opus, OPEN_CODE_GLM], party: [astra, opus], judge: [GLM_53_FAST], helper: [astra] }
const provider = (key: string, name: string, maker: string) => {
  const driver = key.split("/")[0]!
  return { id: driver, driver, more: 0, canRun: true, models: [
    { key, name, maker, id: key.slice(driver.length + 1), levels: [], favorite: false },
  ] }
}
const app = await startIchor({
  docs: [
    { kind: "server", id: "beta-gods", doc: { on: true, only: "gods", ssh: null } },
    { kind: "server", id: "husk", doc: { on: true, ssh: null } },
    ...widths.map(width => ({ kind: "project", id: "forge" + width, doc: {
      name: "Forge " + width, url: "https://github.com/acme/forge", branch: "main", rule: "any", servers: [], push: "ask",
      models: width === 390 ? expected : { ...BALANCED, judge: opus, helper },
      allowed: { ...allowed, judge: [astra], party: [opus] }, fallback: "ask",
    } })),
  ],
  async beforeStart(home) {
    await Bun.write(home + "/models.json", JSON.stringify({ v: 1, servers: ["beta-gods", "husk"].map(id => ({
      id, at: Date.now(), ok: true, more: 0, providers: [
        provider(astra, "GPT-6.3 Astra", "OpenAI"), provider(opus, "Claude Opus 5.6", "Anthropic"),
        provider(FLASH_ANGEL, "DeepSeek V4.1 Flash", "DeepSeek"),
        id === "beta-gods" ? provider(GLM_53_FAST, "GLM 5.3 Fast", "Z.ai") : provider(OPEN_CODE_GLM, "GLM 5.4", "Z.ai"),
      ],
    })) }))
  },
})
try {
  await withPage({ viewport: "phone" }, async page => {
    async function tap(selector: string) {
      const point = await page.eval<[number, number]>(`(() => {
        const el = document.querySelector('${selector}')
        el.scrollIntoView({block:"center", behavior:"instant"})
        const r = el.getBoundingClientRect()
        if (r.height < 44 || el.disabled) throw Error(el.textContent)
        return [r.x+r.width/2, r.y+r.height/2]
      })()`)
      await page.tap(point)
    }
    for (const width of widths) {
      const id = "forge" + width
      const saved = () => app.ts.get<Project>("project", id)!
      await page.setViewport({ width, height: width === 360 ? 740 : 900, mobile: width < 600, touch: true })
      await app.signIn(page, "w/" + id + "/setup/models")
      const saving = ".ms-set-btn:nth-child(3)"
      const preview = "document.querySelector('.ms-preview')"
      await page.waitFor(`!!document.querySelector('${saving}')`, { label: "Saving" })
      const before = structuredClone(saved())
      await tap(saving)
      await page.waitFor(`${preview}?.innerText.includes('GLM 5.3 Fast')`, { label: "Angel backup" })
      assert.equal(await page.eval("document.documentElement.scrollWidth <= innerWidth"), true)
      await page.eval(`${preview}.scrollIntoView({block:"center",behavior:"instant"})`)
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/saving-" + width + ".png")
      await tap(".ms-preview .quiet")
      await page.waitFor(`!${preview}`, { label: "cancel" })
      assert.deepEqual(saved(), before)
      await tap(saving)
      await page.waitFor(`!!${preview}`, { label: "reopen preview" })
      await tap(".ms-preview .go")
      for (let i = 0; i < 100 && saved().allowed?.judge?.[0] !== GLM_53_FAST; i++) await Bun.sleep(50)
      assert.deepEqual(saved().models, expected)
      assert.deepEqual(saved().allowed, allowed)
      assert.equal(saved().fallback, "ask")
      await page.reload()
      await page.waitFor(`!!document.querySelector('${saving}')`, { label: "reloaded" })
      await tap(saving)
      await page.waitFor("document.querySelector('.ms-preview .go')?.disabled", { label: "already applied" })
      console.log(width, "px: preview, cancel, apply and reload passed", width === 390 ? "(alternatives only)" : "")
    }
  })
} finally { await app.close() }
