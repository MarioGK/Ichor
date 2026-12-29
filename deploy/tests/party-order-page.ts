/** Auto and Configured order in Settings -> Models -> Party: touch, keyboard, focus, failure recovery, persistence, and member isolation. */
import assert from "node:assert/strict"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Project } from "../../src/types.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Party order page check skipped (no Chromium).")
  process.exit(0)
}

const now = Date.now()
const H = 3_600_000
const LONG_MODEL = "opencode-enterprise-account/deepseek-v4.1-flash-experimental-very-long-route-name-for-wrapping:high"
const LONG_KEY = "opencode-enterprise-account/deepseek-v4.1-flash-experimental-very-long-route-name-for-wrapping"
const astra = "codex/gpt-6.3-astra"
const opus = "claudeAgent/claude-opus-5-6"
const widths = [360, 390, 1440]

const provider = (key: string, name: string, maker: string, levels: string[] = ["low", "medium", "high"]) => {
  const driver = key.split("/")[0]!
  return {
    id: driver,
    driver,
    more: 0,
    canRun: true,
    models: [{ key, name, maker, id: key.slice(driver.length + 1), levels, favorite: false }],
  }
}

const users = [
  { id: "owner", name: "Olive", email: "o@example.invalid", role: "owner", at: 1 },
  { id: "mem", name: "Mika", email: "mika@example.invalid", role: "guest", at: 1 },
]

const app = await startIchor({
  docs: [
    ...users.map(u => ({ kind: "user", id: u.id, doc: u })),
    { kind: "server", id: "beta-gods", doc: { on: true, only: "gods", ssh: null } },
    { kind: "server", id: "husk", doc: { on: true, ssh: null } },
    ...widths.map(width => ({
      kind: "project",
      id: "party" + width,
      doc: {
        name: "Party " + width,
        url: "https://github.com/acme/party-" + width,
        branch: "main",
        rule: "any",
        servers: [],
        push: "ask",
        members: ["mem"],
        models: { ...BALANCED, god: astra, leader: opus, party: LONG_MODEL, judge: FLASH_ANGEL, helper: astra },
        allowed: width === 360 ? {} : { party: [opus, astra], god: [opus] },
        fallback: "ask",
      },
    })),
  ],
  env: { ICHOR_TEST: "1", ICHOR_OWNER: "o@example.invalid" },
  async beforeStart(home, ts) {
    for (const u of users) {
      ts.seedSession({ token: u.id, user: u.id, email: u.email, until: now + 10 * H })
    }
    await Bun.write(home + "/models.json", JSON.stringify({
      v: 1,
      servers: ["beta-gods", "husk"].map(id => ({
        id,
        at: now,
        ok: true,
        more: 0,
        providers: [
          provider(astra, "GPT-6.3 Astra", "OpenAI"),
          provider(opus, "Claude Opus 5.6", "Anthropic"),
          provider(FLASH_ANGEL, "DeepSeek V4.1 Flash", "DeepSeek"),
          provider(LONG_KEY, "DeepSeek V4.1 Flash Long Enterprise Account Route", "DeepSeek"),
        ],
      })),
    }))
  },
})

try {
  await withPage({ viewport: "phone" }, async page => {
    const enter = async (user: "owner" | "mem", hash: string) => {
      await page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true })
      await page.cdp("Network.setCookie", { name: "ichor", value: user, url: app.url })
      await page.goto(`${app.url}/#${hash}`)
      await page.waitFor(`!!document.querySelector('[data-setting="party"]')`, { label: "Party row", timeout: 40_000 })
    }

    const tap = async (selector: string) => {
      const point = await page.eval<[number, number]>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) throw new Error("Missing element: " + ${JSON.stringify(selector)})
        el.scrollIntoView({ block: "center", behavior: "instant" })
        const r = el.getBoundingClientRect()
        if (r.height < 44) throw new Error("Touch target smaller than 44px: " + r.height + " for " + ${JSON.stringify(selector)})
        return [r.x + r.width / 2, r.y + r.height / 2]
      })()`)
      await page.tap(point)
    }

    const noHorizontalOverflow = async (label: string) => {
      const info = await page.eval<{ scroll: number; inner: number; clipped: boolean }>(`(() => {
        const row = document.querySelector('[data-setting="party"]')
        const box = row.querySelector('.ms-party-order')
        const rr = row.getBoundingClientRect()
        const br = box.getBoundingClientRect()
        return {
          scroll: document.documentElement.scrollWidth,
          inner: window.innerWidth,
          clipped: br.right > rr.right + 1 || br.left < rr.left - 1,
        }
      })()`)
      assert.equal(info.scroll <= info.inner, true, `${label}: horizontal scroll ${info.scroll} > ${info.inner}`)
      assert.equal(info.clipped, false, `${label}: party order content overflows Party row`)
    }

    const installOneShotFail = async () => {
      await page.eval(`(() => {
        if (window.__partyOrderFailInstalled) return
        window.__partyOrderFailInstalled = true
        window.__failNextPartyOrder = true
        const orig = WebSocket.prototype.send
        WebSocket.prototype.send = function(data) {
          if (window.__failNextPartyOrder && typeof data === "string") {
            try {
              const msg = JSON.parse(data)
              if (msg.order === "project" && "partyOrder" in msg) {
                window.__failNextPartyOrder = false
                setTimeout(() => {
                  this.dispatchEvent(new MessageEvent("message", {
                    data: JSON.stringify({ ack: msg.ack, wrong: "Simulated save failure." }),
                  }))
                }, 15)
                return
              }
            } catch {}
          }
          return orig.call(this, data)
        }
      })()`)
    }

    const partyGroup = '[data-setting="party"] [role="radiogroup"]'
    const cfgLabel = `${partyGroup} label:has(input[value="configured"])`
    const autoInput = `${partyGroup} input[value="auto"]`
    const cfgInput = `${partyGroup} input[value="configured"]`

    for (const width of widths) {
      const id = "party" + width
      const saved = () => app.ts.get<Project>("project", id)!
      await page.setViewport({ width, height: width === 360 ? 740 : 900, mobile: width < 600, touch: true })
      await enter("owner", `w/${id}/setup/models`)

      // Visible without opening alternatives (details.st-fold starts closed).
      const initial = await page.eval<{
        foldOpen: boolean
        autoChecked: boolean
        cfgChecked: boolean
        text: string
        labelHeights: number[]
      }>(`(() => {
        const row = document.querySelector('[data-setting="party"]')
        const fold = row.querySelector('details.st-fold')
        const labels = [...row.querySelectorAll('.ms-party-order [role="radiogroup"] label')]
        return {
          foldOpen: !!fold?.open,
          autoChecked: !!document.querySelector('${autoInput}')?.checked,
          cfgChecked: !!document.querySelector('${cfgInput}')?.checked,
          text: row.innerText,
          labelHeights: labels.map(el => el.getBoundingClientRect().height),
        }
      })()`)
      assert.equal(initial.foldOpen, false, `${width}px: alternatives fold must start closed`)
      assert.equal(initial.autoChecked, true, `${width}px: Auto must be default`)
      assert.equal(initial.cfgChecked, false, `${width}px: Configured order must not start checked`)
      assert.equal(initial.labelHeights.every(h => h >= 44), true, `${width}px: touch targets must be >= 44px (${initial.labelHeights})`)
      assert.match(initial.text, /Configured preference \(not observed execution\)/)
      assert.match(initial.text, new RegExp(LONG_KEY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      assert.match(initial.text, /Effort:\s*High/)
      assert.match(initial.text, /Explicit quest choices come first/i)
      assert.match(initial.text, /Teach cards/i)
      assert.match(initial.text, /quota limits or busy capacity/i)
      assert.match(initial.text, /Incompatible models wait/i)
      await noHorizontalOverflow(`${width}px initial`)

      const beforeModels = structuredClone(saved().models)
      const beforeAllowed = structuredClone(saved().allowed)
      const beforeFallback = saved().fallback

      // Simulate one save failure: previous choice, focus, alternatives, and presets must be preserved.
      await installOneShotFail()
      await tap(cfgLabel)
      await page.waitFor(`!!document.querySelector('[data-setting="party"] .ms-party-order [role="alert"]')`, { label: `${width}px failure alert` })
      const afterFail = await page.eval<{
        autoChecked: boolean
        cfgChecked: boolean
        alertText: string
        focusedValue: string | null
      }>(`(() => ({
        autoChecked: !!document.querySelector('${autoInput}')?.checked,
        cfgChecked: !!document.querySelector('${cfgInput}')?.checked,
        alertText: document.querySelector('[data-setting="party"] .ms-party-order [role="alert"]')?.textContent ?? "",
        focusedValue: document.activeElement?.getAttribute("value") ?? null,
      }))()`)
      assert.equal(afterFail.autoChecked, true, `${width}px: Auto must remain checked after failure`)
      assert.equal(afterFail.cfgChecked, false, `${width}px: Configured order must not stick on failure`)
      assert.match(afterFail.alertText, /Not saved\. Simulated save failure\./)
      assert.match(afterFail.alertText, /Previous choice kept: Auto/)
      assert.equal(afterFail.focusedValue === "configured" || afterFail.focusedValue === "auto", true, `${width}px: focus must stay in Party order radiogroup after failure`)
      assert.equal(saved().partyOrder ?? "auto", "auto", `${width}px: store must remain auto after failure`)

      // Retry succeeds and persists.
      await tap('[data-setting="party"] .ms-party-order [role="alert"] button')
      for (let i = 0; i < 100 && saved().partyOrder !== "configured"; i++) await Bun.sleep(50)
      assert.equal(saved().partyOrder, "configured", `${width}px: retry must save configured`)
      assert.deepEqual(saved().models, beforeModels, `${width}px: models preserved`)
      assert.deepEqual(saved().allowed, beforeAllowed, `${width}px: allowed preserved`)
      assert.equal(saved().fallback, beforeFallback, `${width}px: fallback preserved`)

      await page.waitFor(`!!document.querySelector('${cfgInput}')?.checked`, { label: `${width}px configured checked` })

      // Reload confirms persistence.
      await page.reload()
      await page.waitFor(`!!document.querySelector('${cfgInput}')?.checked`, { label: `${width}px persisted after reload` })
      await noHorizontalOverflow(`${width}px reloaded`)

      // Keyboard focus on Configured order for screenshot evidence.
      await page.eval(`(() => {
        const input = document.querySelector('${cfgInput}')
        input.scrollIntoView({ block: "center", behavior: "instant" })
        input.focus()
      })()`)
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/party-order-" + width + ".png")

      // Keyboard ArrowUp moves back to Auto and saves it.
      if (width === 1440) {
        await page.press("ArrowUp")
        for (let i = 0; i < 100 && saved().partyOrder !== "auto"; i++) await Bun.sleep(50)
        assert.equal(saved().partyOrder, "auto", `${width}px: ArrowUp must switch back to auto`)
        await page.waitFor(`!!document.querySelector('${autoInput}')?.checked`, { label: "keyboard switched back to auto" })
      }
      console.log(`${width}px: default, failure recovery, retry, reload, keyboard/touch, and layout passed`)
    }

    // Member projects omit partyOrder. Never present the owner's default as a saved value.
    await page.setViewport({ width: 390, height: 844, mobile: true, touch: true })
    await enter("mem", "w/party390/setup/models")
    const memberState = await page.eval<{
      hasRadiogroup: boolean
      hasInputs: boolean
      mode: string | null
      text: string
    }>(`(() => {
      const box = document.querySelector('[data-setting="party"] .ms-party-order')
      return {
        hasRadiogroup: !!box?.querySelector('[role="radiogroup"]'),
        hasInputs: !!box?.querySelector('input, button'),
        mode: box?.getAttribute('data-party-order') ?? null,
        text: box?.innerText ?? "",
      }
    })()`)
    assert.equal(memberState.hasRadiogroup, false, "Member must not see Party order radiogroup")
    assert.equal(memberState.hasInputs, false, "Member must not see interactive Party order controls")
    assert.equal(memberState.mode, null)
    assert.doesNotMatch(memberState.text, /Saved mode:/i)
    assert.match(memberState.text, /Only the global owner can see or change the saved mode/)
    await noHorizontalOverflow("member 390px")
    console.log("member isolation passed")
  })
} finally {
  await app.close()
}
