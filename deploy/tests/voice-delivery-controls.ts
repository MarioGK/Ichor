/** Per-model voice delivery controls: search, route deduplication, save failure recovery, retry, reset isolation, and reload. */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Project } from "../../src/types.ts"
import { MODEL_ITEMS, ModelSettings } from "../../src/web/model-settings.tsx"
import type { CatalogModel } from "../../src/web/models.tsx"
import { find } from "../../src/web/settings/find.ts"
import { Space } from "../../src/web/settings/row.tsx"
import type { Seen } from "../../src/web/settings/tab.ts"
import { tabs } from "../../src/web/settings/tabs.ts"
import { withPage } from "../page-kit.ts"
import { enter, start, stored } from "../settings-kit.ts"
import { AUDIT, size } from "../settings-shots.ts"

const opusKey = "claudeAgent/claude-opus-5-6"
const proxyOpusKey = "cliProxy/claude-opus-5-6"
const codexKey = "codex/gpt-5.5"
const retiredKey = "oldProvider/retired-model"
const reservedAudioKey = "future/voice-model"

const baseProject = (overrides: Partial<Project> = {}): Project => ({
  id: "vd-test",
  name: "Voice Test",
  url: "https://example.invalid/voice-test.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: {
    god: `${opusKey}:medium`,
    leader: `${opusKey}:high`,
    party: "claudeAgent/claude-sonnet-5-6:medium",
    judge: FLASH_ANGEL,
    helper: "claudeAgent/claude-haiku-5-5:low",
  },
  allowed: {
    party: [`${codexKey}:low`],
  },
  ...overrides,
})

const catalogModels: CatalogModel[] = [
  { key: opusKey, name: "Claude Opus 5.6", maker: "Anthropic", levels: ["low", "medium", "high"], servers: [{ id: "delta", can: true }], star: false },
  { key: proxyOpusKey, name: "Claude Opus 5.6", maker: "CLI Proxy", levels: ["medium", "high"], servers: [{ id: "delta", can: true }], star: false },
  { key: codexKey, name: "GPT 5.5", maker: "OpenAI", levels: ["low", "medium"], servers: [{ id: "delta", can: true }], star: false },
  { key: "claudeAgent/claude-sonnet-5-6", name: "Claude Sonnet 5.6", maker: "Anthropic", levels: ["medium"], servers: [{ id: "delta", can: true }], star: false },
  { key: "claudeAgent/claude-haiku-5-5", name: "Claude Haiku 5.5", maker: "Anthropic", levels: ["low"], servers: [{ id: "delta", can: true }], star: false },
]

const catalogHook = {
  models: catalogModels,
  servers: [],
  at: 0,
  list: undefined,
  loading: false,
  refreshing: false,
  error: "",
  refresh: async () => {},
}

function testSearchAndItemMetadata() {
  const item = MODEL_ITEMS.voiceDelivery
  assert.ok(item, "Missing MODEL_ITEMS.voiceDelivery")
  assert.equal(item.id, "voiceDelivery")
  assert.match(item.help, /Automatic follows existing hearing and transport rules/)
  assert.match(item.help, /Transcript only keeps the recording in Ichor while sending words/)

  const seen = (role: Seen["role"]) =>
    ({ role, live: { project: [], room: [], settings: [], server: [], habit: [] } } as unknown as Seen)
  for (const query of ["voice delivery", "transcript", "opus", "recording"]) {
    const ownerHits = find(tabs, query, seen("owner")).map(h => `${h.tab.id}/${h.item?.id ?? ""}`)
    const memberHits = find(tabs, query, seen("member")).map(h => `${h.tab.id}/${h.item?.id ?? ""}`)
    assert.ok(ownerHits.includes("models/voiceDelivery"), `Owner search for "${query}" missed models/voiceDelivery: ${ownerHits.join(", ")}`)
    assert.ok(memberHits.includes("models/voiceDelivery"), `Member search for "${query}" missed models/voiceDelivery: ${memberHits.join(", ")}`)
  }
}

type VoiceControls = typeof import("../../src/web/voice-delivery-settings.tsx")

function testRouteDeduplicationAndProviders({ voiceRouteOptions }: VoiceControls) {
  const p = baseProject({
    voiceDelivery: {
      [retiredKey]: "transcript",
      [reservedAudioKey]: "audio",
    },
  })
  const routes = voiceRouteOptions(p, catalogModels)
  const keys = routes.map(r => r.key)

  assert.equal(keys.filter(k => k === opusKey).length, 1, "Thinking levels for the same route must be deduplicated")
  const opus = routes.find(r => r.key === opusKey)!
  assert.deepEqual(opus.usedIn, ["God", "Leader"])
  assert.equal(opus.mode, "automatic")
  assert.equal(opus.inCatalog, true)

  assert.ok(keys.includes(proxyOpusKey), "Same model under a different provider must remain a distinct route")
  assert.ok(keys.includes(codexKey), "Allowed alternative models must appear in route options")

  const retired = routes.find(r => r.key === retiredKey)!
  assert.ok(retired, "Stored route missing from catalog must stay accessible for reset")
  assert.equal(retired.stored, true)
  assert.equal(retired.inCatalog, false)
  assert.equal(retired.mode, "transcript")

  const reserved = routes.find(r => r.key === reservedAudioKey)!
  assert.ok(reserved, "Stored reserved audio route must stay accessible for reset")
  assert.equal(reserved.mode, "audio")
}

function testStaticRenderNoDirectAudioChoice({ VoiceDeliverySettings }: VoiceControls) {
  const p = baseProject({
    voiceDelivery: {
      [opusKey]: "transcript",
      [retiredKey]: "transcript",
      [reservedAudioKey]: "audio",
    },
  })
  const opusHtml = renderToStaticMarkup(
    createElement(VoiceDeliverySettings, {
      p,
      item: MODEL_ITEMS.voiceDelivery,
      catalog: catalogHook,
      initialRoute: opusKey,
    }),
  )
  const radios = (html: string) => (html.match(/<input\b[^>]*type="radio"[^>]*>/g) ?? [])
    .map(tag => ({ value: tag.match(/value="([^"]+)"/)?.[1], checked: /\schecked(?:=|\s|\/?>)/.test(tag) }))

  assert.deepEqual(radios(opusHtml), [
    { value: "automatic", checked: false },
    { value: "transcript", checked: true },
  ])
  assert.match(opusHtml, /Automatic<\/b><small>Follows existing hearing and transport rules\./)
  assert.match(opusHtml, /Transcript only<\/b><small>Keeps the recording in Ichor while sending words\./)
  assert.match(opusHtml, /Reset to Automatic/)
  assert.match(opusHtml, new RegExp(retiredKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  assert.ok(!/value="audio"/.test(opusHtml), "Direct audio choice must not be exposed")

  const codexHtml = renderToStaticMarkup(
    createElement(VoiceDeliverySettings, {
      p,
      item: MODEL_ITEMS.voiceDelivery,
      catalog: catalogHook,
      initialRoute: codexKey,
    }),
  )
  assert.deepEqual(radios(codexHtml), [
    { value: "automatic", checked: true },
    { value: "transcript", checked: false },
  ])
  assert.ok(!/Reset to Automatic/.test(codexHtml), "Unconfigured route should not show Reset to Automatic")

  const reservedHtml = renderToStaticMarkup(
    createElement(VoiceDeliverySettings, {
      p,
      item: MODEL_ITEMS.voiceDelivery,
      catalog: catalogHook,
      initialRoute: reservedAudioKey,
    }),
  )
  assert.deepEqual(radios(reservedHtml), [
    { value: "automatic", checked: false },
    { value: "transcript", checked: false },
  ])
  assert.match(reservedHtml, /Direct audio is already saved for this route/)
  assert.match(reservedHtml, /Reset to Automatic/)

  const modelHtml = renderToStaticMarkup(
    createElement(Space.Provider, { value: "vd-test" }, createElement(ModelSettings, { p })),
  )
  assert.match(modelHtml, /data-setting="voiceDelivery"/)
  assert.match(modelHtml, /DeepSeek V4\.1 Flash/)
}

// The Settings browser suite has the installed web dependencies. Use a separate
// fixture because its concurrent editing checks change Harbor's model routes.
export async function testVoiceDeliveryInteractions() {
  const ichor = await start()
  try {
    await withPage({}, async page => {
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
        source: `
          (() => {
            window.__voiceOrders = [];
            window.__failNextVoiceOrder = false;
            const origSend = WebSocket.prototype.send;
            WebSocket.prototype.send = function (data) {
              try {
                const msg = JSON.parse(data);
                if (msg && msg.order === "project" && msg.voiceDelivery) {
                  window.__voiceOrders.push({ id: msg.id, voiceDelivery: msg.voiceDelivery });
                  if (window.__failNextVoiceOrder) {
                    window.__failNextVoiceOrder = false;
                    const ws = this;
                    setTimeout(() => {
                      ws.dispatchEvent(new MessageEvent("message", {
                        data: JSON.stringify({ ack: msg.ack, wrong: "Simulated failure" }),
                      }));
                    }, 10);
                    return;
                  }
                }
              } catch {}
              return origSend.call(this, data);
            };
          })();
        `,
      })

      await size(page, 390)
      await enter(page, ichor.url, "owner", "w/harbor/setup/models")

      const row = `document.querySelector('.st-main [data-setting="voiceDelivery"]')`
      const select = `${row}.querySelector('select')`
      const radio = (v: string) => `${row}.querySelector('input[type="radio"][value="${v}"]')`
      const modelsBefore = JSON.stringify(stored(ichor.home, "project", "harbor").models)
      const allowedBefore = JSON.stringify(stored(ichor.home, "project", "harbor").allowed)

      await page.waitFor(`!!${row}`, { label: "Voice delivery row rendered" })
      const audit390 = await page.eval<string[]>(AUDIT)
      assert.deepEqual(audit390, [], `390 px audit failed: ${audit390.join("; ")}`)

      // Verify only two radio choices exist (no direct audio choice).
      const values = await page.eval<string[]>(`[...${row}.querySelectorAll('input[type="radio"]')].map(e => e.value)`)
      assert.deepEqual(values, ["automatic", "transcript"])

      // Select Opus 5.6 route and verify failed save restores saved choice and allows retry.
      await page.eval(`(() => {
        const s = ${select};
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '${opusKey}');
        s.dispatchEvent(new Event('change', { bubbles: true }));
        window.__failNextVoiceOrder = true;
      })()`)
      await page.eval(`(() => { ${radio("transcript")}.scrollIntoView({ block: 'center', behavior: 'instant' }); ${radio("transcript")}.click() })()`)
      await page.waitFor(`${row}.innerText.includes("Not saved. Simulated failure")`, { label: "Failure banner shown" })
      assert.equal(await page.eval<boolean>(`${radio("automatic")}.checked`), true, "Saved choice (Automatic) must be restored after failure")
      assert.equal(stored(ichor.home, "project", "harbor").voiceDelivery?.[opusKey], undefined, "Failed save must not persist")

      // Retry succeeds and persists Transcript only.
      await page.eval(`(() => { const b = [...${row}.querySelectorAll('button')].find(x => x.textContent.trim() === 'Try again'); b.click() })()`)
      await page.waitFor(`${row}.innerText.includes("Saved Transcript only.")`, { label: "Retry succeeded" })
      assert.equal(stored(ichor.home, "project", "harbor").voiceDelivery?.[opusKey], "transcript")

      // Payload sent exact normalized route key and mode.
      const orders = await page.eval<{ id: string; voiceDelivery: { model: string; mode: string } }[]>(`window.__voiceOrders`)
      assert.deepEqual(orders.at(-1), { id: "harbor", voiceDelivery: { model: opusKey, mode: "transcript" } })

      // Another route stays independent (Automatic).
      await page.eval(`(() => {
        const s = ${select};
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '${codexKey}');
        s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
      assert.equal(await page.eval<boolean>(`${radio("automatic")}.checked`), true, "Other route must stay Automatic")

      // Also set second route so we can verify isolated reset.
      await page.eval(`${radio("transcript")}.click()`)
      await page.waitFor(`${row}.innerText.includes("Saved Transcript only.")`, { label: "Second route saved" })
      assert.equal(stored(ichor.home, "project", "harbor").voiceDelivery?.[codexKey], "transcript")

      // Reload preserves both independent settings.
      await page.reload()
      await page.waitFor(`!!${row}`, { label: "Voice delivery row after reload" })
      await page.eval(`(() => {
        const s = ${select};
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '${opusKey}');
        s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
      assert.equal(await page.eval<boolean>(`${radio("transcript")}.checked`), true, "Opus 5.6 must stay Transcript only after reload")

      // Reset removes ONLY Opus 5.6 and preserves the other route.
      await page.eval(`(() => { const b = [...${row}.querySelectorAll('button')].find(x => x.textContent.trim() === 'Reset to Automatic'); b.click() })()`)
      await page.waitFor(`${row}.innerText.includes("Saved Automatic.")`, { label: "Opus 5.6 reset" })
      assert.equal(stored(ichor.home, "project", "harbor").voiceDelivery?.[opusKey], undefined)
      assert.equal(stored(ichor.home, "project", "harbor").voiceDelivery?.[codexKey], "transcript")

      // Role selections and allowed alternatives remain untouched.
      assert.equal(JSON.stringify(stored(ichor.home, "project", "harbor").models), modelsBefore)
      assert.equal(JSON.stringify(stored(ichor.home, "project", "harbor").allowed), allowedBefore)

      // Check 360 px and 1440 px layout audits.
      await size(page, 360)
      await page.waitFor(`!!${row}`, { label: "Voice delivery at 360 px" })
      const audit360 = await page.eval<string[]>(AUDIT)
      assert.deepEqual(audit360, [], `360 px audit failed: ${audit360.join("; ")}`)

      await size(page, 1440)
      await page.waitFor(`!!${row}`, { label: "Voice delivery at 1440 px" })
      const audit1440 = await page.eval<string[]>(AUDIT)
      assert.deepEqual(audit1440, [], `1440 px audit failed: ${audit1440.join("; ")}`)

      console.log("Voice delivery browser controls passed at 360, 390, and 1440 px.")
    })
  } finally {
    await ichor.close()
  }
}

if (import.meta.main) {
  // The original Models page must fail the setting assertion before loading the new component.
  testSearchAndItemMetadata()
  const controls = await import("../../src/web/voice-delivery-settings.tsx")
  testRouteDeduplicationAndProviders(controls)
  testStaticRenderNoDirectAudioChoice(controls)
  console.log("Voice delivery search, model routes and rendered controls passed.")
  process.exit(0)
}
