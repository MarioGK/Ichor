/** Isolated Servers page with a fake Agent 37. Verify retired bookmarks, protected credentials,
 * per-machine diagnostics and owner-only recovery at 360, 390 and 1440 pixels. */
import { mkdirSync } from "node:fs"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { enter, made, start, stored } from "../settings-kit.ts"
import { AUDIT, size } from "../settings-shots.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
if (!findChromium()) { console.log("Rented machines page: no browser here, skipped."); process.exit(0) }

const GOOD = "good-key-for-cinder-1", NEXT = "good-key-for-cinder-2"
let mute = false
const away = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(r) {
  if (new URL(r.url).pathname.endsWith("/exec")) return Response.json({ exit_code: 0, stdout: "Machine responded. token=secret-value-123", stderr: "" })
  const key = r.headers.get("authorization")?.slice(7) ?? ""
  if (mute) { await Bun.sleep(150); return Response.json({ error: { code: "down", message: key } }, { status: 500 }) }
  if (![GOOD, NEXT, "shared-key-000"].includes(key)) return Response.json({ error: { code: "invalid_api_key", message: key } }, { status: 401 })
  return Response.json({ data: [], balance_usd: 12.5, past_due: false, memory_limit_gb: 40, instances: [] })
} })
const now = Date.now(), H = 3_600_000, big = { type: "performance", cpu: 8, memory_gb: 32, disk_gb: 40 }
const long = "It is kept: harbor-with-a-long-name: it could not be pushed: remote: Ichor: GitHub refused a-very-long-owner/a-very-long-repository-name-without-any-space (403)."
made.server!.push(
  { id: "a37-one111", ssh: null, on: true, load: { at: now, online: true, cores: 8, load1: 5, freeGb: 20, totalGb: 32, diskGb: 30 }, rented: { instance: "i1", state: "awake", made: now - H, project: "harbor", size: big, shop: true, job: "Test of quest 12 and 14", used: { today: 0.82, now: 0.9, tests: 14, usd: 0.21 }, net: { ip: "100.101.102.103", at: now } } } as never,
  { id: "a37-two222", ssh: null, on: false, rented: { instance: "i2", state: "asleep", made: now - 9 * H, idle_since: now - 5 * H, project: "long", size: { type: "default", cpu: 4, memory_gb: 8, disk_gb: 20 }, why: long } } as never)
Object.assign(made.settings![0]!, { rent: { on: false, most: 2, day_usd: 4, month_usd: 30, ...big, idle_min: 10, delete_days: 3 },
  rent_images: { shared: { use: "ichor-tools@3", tested: now - 2 * H, tools: [{ name: "T3 Code", version: "0.1.18-nightly.20261225.6761" }, { name: "Browser (Chromium)", version: "153.0.8010.12" }, { name: "Agent: Neon (OpenCode)", why: "did not do its small task: the model is away for a while" }] } },
  rent_state: { at: now, balance_usd: 29.65, day_usd: 0.42, month_usd: 1.9, memory_gb: 40 },
  rents: { long: { own: { day_usd: 0.5 }, key: { own: true, old: 1, why: "Agent 37 refuses the older key, so Ichor cannot end i2. End it at Agent 37, then remove it here." }, state: { at: now, day_usd: 0.5, month_usd: 1.2, why: "This workspace has used the limit for one day (0.5 USD) for rented machines. It goes on tomorrow.", limit: "day" } } } })

// The loop would clear away the made-up machines, because the made-up Agent 37 does not have them.
const at = `http://127.0.0.1:${away.port}/v1`
const ichor = await start({ AGENT37_URL: at, AGENT37_EXEC_URL: at, AGENT37_KEY: "shared-key-000", ICHOR_EMPTY: "1" })
const q = JSON.stringify
const row = (id: string) => `document.querySelector("${id === "key" ? ".srp-keys" : id === "machines" ? ".sv-machines" : ".srp-panel"}")`
const main = () => stored(ichor.home, "settings", "main"), rents = (id = "cinder") => main().rents?.[id]
async function until(what: string, f: () => unknown, ms = 15_000) { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40)) if (f()) return void passed++; throw new Error(`Ichor has not kept: ${what} ${JSON.stringify([main().rent, main().rents])}`) }
async function open(page: Page) {
  await page.waitFor(`location.pathname === "/servers" && !!${row("account")} && !!${row("machines")}?.querySelector(".st-console")`, { label: "Automatic rentals in Servers", timeout: 25_000 })
  need(!await page.eval(`!!document.querySelector('[data-tab="rent"], .srp-panel input, [href*="setup/rent"], [href*="settings/rent"]')`), "Retired settings or credential entry visible on arrival")
  await page.eval(`${row("account")}.querySelector("summary").click()`)
  await page.waitFor(`!!${row("key")}?.querySelector("select") && !!document.querySelector(".srp-services")`, { label: "Usage, service status and workspace key selector" })
}
const put = (sel: string, v: string, type = "input") => `(() => { const e = ${sel}; if (!e) return false; e.focus(); Object.getOwnPropertyDescriptor(e.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype, "value").set.call(e, ${q(v)}); e.dispatchEvent(new Event("${type}", { bubbles: true })); return true })()`
const choose = (page: Page, id: string) => page.waitFor(put(`${row("key")}?.querySelector("select")`, id, "change"), { label: "Workspace for the key" })
const press = (page: Page, id: string, words: string) => page.waitFor(`(() => { const e = [...(${row(id)}?.querySelectorAll("button:not(.gk-tip-btn)") ?? [])].find(e => !e.disabled && (e.textContent || e.type || "").trim().startsWith(${q(words)})); if (!e) return false; e.click(); return true })()`, { label: `${id}: ${words}` })
const says = (page: Page, id: string, words: string) => page.waitFor(`${row(id)}?.innerText.toLowerCase().includes(${q(words.toLowerCase())})`, { label: `${id} says ${words}` }).then(() => { passed++ })

const everything = () => withPage({}, async page => {
  await size(page, 390)
  await enter(page, ichor.url, "owner", "settings/rent")
  const original = JSON.stringify(main().rent)
  await open(page)
  await says(page, "account", "Agent 37")
  await says(page, "account", "$29.65")
  await says(page, "machines", "Harbor")
  await says(page, "machines", "$0.16/h")
  await says(page, "machines", "90 % of its processors at work now · 82 % today while awake · 14 tests today, $0.015 each")
  need(!await page.eval(`/Wake now|Size, limits|Adaptive scheduling/.test(document.body.innerText)`), "A manual control was offered")
  await page.eval(`${row("machines")}.querySelector(".st-console summary").click()`)
  await says(page, "machines", "100.101.102.103")
  await page.cdp("Browser.grantPermissions", { origin: await page.eval("location.origin"), permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] })
  await press(page, "machines", "Copy IP")
  await says(page, "machines", "IP copied")
  await press(page, "machines", "Diagnostics")
  await says(page, "machines", "Machine responded")
  need(!await page.eval(`${row("machines")}.innerText.includes("secret-value-123")`), "A credential appeared in the output.")
  await press(page, "machines", "Clear output")
  await press(page, "machines", "Recent logs")
  await says(page, "machines", "Machine responded")
  await page.eval(`(() => {const e=${row("machines")}.querySelector("textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(e,"pwd");e.dispatchEvent(new Event("input",{bubbles:true}))})()`)
  await press(page, "machines", "Clear output")
  await press(page, "machines", "Run command")
  await press(page, "machines", "Run on this machine")
  await says(page, "machines", "Machine responded")
  await press(page, "machines", "Sleep after work")
  need(stored(ichor.home, "server", "a37-one111").on, "Sleep without confirmation.")
  await press(page, "machines", "Yes, sleep when idle")
  await until("Stop assigning work", () => !stored(ichor.home, "server", "a37-one111").on)
  await page.waitFor('!document.querySelector(".sv-machines .st-console")', { label: "No console after draining" })
  need(JSON.stringify(main().rent) === original, "A per-machine action changed a spending limit")
  await choose(page, "long")
  await says(page, "key", "One machine still runs with an older key.")
  await says(page, "key", "I ended i2 there")
  await choose(page, "cinder")
  // --- Its key ---
  const type = (k: string) => page.waitFor(put(`${row("key")}?.querySelector("input")`, k), { label: "the field of the key" })
  await says(page, "key", "This God uses the shared key."); await press(page, "key", "Use a key of its own")
  const field = await page.eval<Record<string, string>>(`(() => { const e = ${row("key")}.querySelector("input"); return { type: e.type, auto: e.autocomplete, size: getComputedStyle(e).fontSize } })()`)
  need(field.type === "password" && field.auto === "off" && parseFloat(field.size!) >= 16, `The field of the key: ${JSON.stringify(field)}`)
  need(await page.eval(`${row("key")}.querySelector("select").disabled`), "A draft key could be retargeted")
  await type("a-wrong-key-123"); await press(page, "key", "Try and use it"); await says(page, "key", "Agent 37 does not know this key. Nothing was saved.")
  need(await page.eval(`${row("key")}.querySelector("input").value`) === "a-wrong-key-123", "What one wrote is gone after a refusal.")
  mute = true; await type(GOOD); await press(page, "key", "Try and use it"); await says(page, "key", "Agent 37 does not answer right now. Nothing was saved."); mute = false
  await press(page, "key", "Try and use it"); await says(page, "key", "This God uses its own key."); await until("that it has one", () => rents()?.key?.own === true)
  // The page may hear of the key live a moment before the answer to its own order is there.
  await page.waitFor(`!${row("key")}.querySelector("input")`, { label: "The field stays open" }); passed++
  await press(page, "key", "Replace the key"); await type(NEXT); await press(page, "key", "Try and use it"); await says(page, "key", "The key works and is used from now on.")
  await press(page, "key", "Remove"); need(rents()?.key?.own === true, "It is removed without asking."); await press(page, "key", "Yes, erase it"); await says(page, "key", "This God uses the shared key."); await until("that it has none", () => !rents()?.key)
  const everywhere = await page.eval<string>(`document.documentElement.outerHTML + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href + [...document.querySelectorAll("input")].map(e => e.value).join()`)
  need(![GOOD, NEXT, "a-wrong-key-123"].some(k => everywhere.includes(k) || JSON.stringify(main()).includes(k)), "A key stands in the page, in its storage or in a document.")
  // Without a connection nothing is lost and nothing stays busy.
  await press(page, "key", "Use a key of its own"); await type(GOOD)
  await page.cdp("Network.enable"); await page.cdp("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
  await page.eval(`dispatchEvent(new Event("offline"))`)
  mute = true; await press(page, "key", "Try and use it"); await page.waitFor(`/still here|Nothing was saved|does not answer/.test(${row("key")}.innerText)`, { label: "no connection is said", timeout: 30_000 }); mute = false
  need(await page.eval(`${row("key")}.querySelector("input").value`) === GOOD && await page.eval(`![...${row("key")}.querySelectorAll("button")].some(b => /Trying/.test(b.innerText))`), "Without a connection the key is lost, or the button stays busy.")
})

const member = () => withPage({}, async page => {
  await size(page, 390)
  await enter(page, ichor.url, "mem", "w/harbor/setup/rent")
  await page.waitFor('!!document.querySelector(".st-side") && !location.pathname.includes("/rent")', { label: "Member redirects to workspace settings" })
  need(!await page.eval(`!!document.querySelector('.st-main[data-tab="rent"]') || /Rented machines|Agent 37/.test(document.querySelector("main")?.innerText ?? "")`), "A member finds what a God rents.")
  await page.eval('location.hash = "servers"')
  await page.waitFor('!!document.querySelector("[data-servers]")', { label: "Member can check machines" })
  need(!await page.eval('!!document.querySelector(".srp-panel, .st-console, .srp-recovery, .srp-keys")'), "A member found owner-only controls on Servers.")
})
/** Check the expanded account, key form and terminal together, including the long workspace name. */
const looks = () => withPage({}, async page => {
  const dir = process.env.RENT_SHOTS
  if (dir) mkdirSync(dir, { recursive: true })
  await enter(page, ichor.url, "owner", "w/long/setup/rent")
  await open(page)
  await choose(page, "long")
  await press(page, "key", "Replace the key")
  await page.eval(`${row("machines")}.querySelector(".st-console summary").click()`)
  await says(page, "machines", "Diagnostics")
  for (const w of [360, 390, 1440]) {
    await size(page, w)
    for (const [name, selector] of [["account", ".srp-panel"], ["key", ".srp-keys"], ["console", ".st-console"]] as const) {
      await page.eval(`document.querySelector("${selector}").scrollIntoView({block:"center", behavior:"instant"})`)
      await Bun.sleep(150)
      const bad = await page.eval<string[]>(AUDIT)
      need(!bad.length, `${name} at ${w}: ${bad.slice(0, 6).join("; ")}`)
      if (dir) await page.shot(`${dir}/${name}-${w}.png`)
    }
  }
})

let code = 0
try {
  await member()
  await looks()
  await everything()
  console.log(`Rented machines page: ${passed} checks passed.`)
} catch (e) { console.error(e); code = 1 } finally { await ichor.close(); away.stop(true) }
process.exit(code)
