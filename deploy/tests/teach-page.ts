/**
 * The page "Teach" in real browsers, against a throwaway Ichor: its cards are changed once only with touch and once only with the keyboard,
 * and each change is looked for in what Ichor has stored; a lost connection, a God that differs, a member, and 360, 390 and 1440 px.
 * With --shots OUT it writes pictures of these widths. The list of models is made up in the page, because none can be read here.
 */
import { mkdirSync } from "node:fs"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { enter, made, start, stored } from "../settings-kit.ts"
import { AUDIT, size } from "../settings-shots.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
if (!findChromium()) { console.log("Teach page: no browser here, skipped."); process.exit(0) }
const q = JSON.stringify, out = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : undefined
const MODEL = "codex/teach-me", LEVELS = "codex/teach-levels", GODS = ["harbor", "long", "cinder"]
const LIST = { at: Date.now(), servers: [], models: [{ key: MODEL, name: "Teach Me", maker: "OpenAI", levels: [], star: false, servers: [{ id: "delta", can: true }] },
  { key: LEVELS, name: "Teach Levels", maker: "OpenAI", levels: ["low", "high"], level: "low", star: false, servers: [{ id: "delta", can: true }] }] }

type Ichor = Awaited<ReturnType<typeof start>>
const rulesOf = (ichor: Ichor, god?: string): any[] | undefined => stored(ichor.home, god ? "project" : "settings", god ?? "main").teach
async function until(what: string, f: () => unknown, ms = 15_000) { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40)) if (f()) return void passed++; throw new Error(`Ichor has not stored it: ${what}`) }
/** A page with the made-up list of models. */
async function ready(page: Page, width: number) {
  await size(page, width)
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `{ const real = window.fetch.bind(window); window.fetch = (u, o) => String(u) === "/models" ? Promise.resolve(new Response(${q(q(LIST))}, { headers: { "content-type": "application/json" } })) : real(u, o) }` })
}
const cards = (page: Page) => page.eval<string[]>(`[...document.querySelectorAll(".tc-card")].map(c => c.dataset.rule)`)
const shown = (page: Page) => page.waitFor(`!!document.querySelector(".tc-card")`, { label: "the cards", timeout: 30_000 })
const card = (id: string) => `[data-rule="${id}"]`
const nameOf = (page: Page, id: string) => page.eval<string>(`document.querySelector(${q(`${card(id)} .tc-title b`)}).innerText`)
/** A button by its words or its name, inside a part of the page. */
const button = (words: string, inside = "body") => `[...document.querySelectorAll(${q(`${inside} button`)})].find(b => b.ariaLabel === ${q(words)} || b.innerText.trim() === ${q(words)})`

/** How one reaches and uses the page: only with touch, or only with the keyboard. */
type Way = { press(page: Page, element: string): Promise<void>; write(page: Page, element: string, words: string): Promise<void> }
const touch: Way = {
  async press(page, element) {
    await page.waitFor(`!!(${element})`, { label: element })
    const at = await page.eval<[number, number]>(`(() => { const e = ${element}; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()`)
    await page.tap(at)
  },
  async write(page, element, words) {
    await touch.press(page, element)
    await page.waitFor(`document.activeElement === (${element})`, { label: `the cursor in ${element}` })
    await page.eval(`document.activeElement.select()`)
    await page.keys(words)
  },
}
/** Goes there with Tab, as somebody without a mouse does. */
async function tabTo(page: Page, element: string) {
  await page.waitFor(`!!(${element})`, { label: element })
  for (let i = 0; i < 300; i++) {
    if (await page.eval(`document.activeElement === (${element})`)) return
    await page.press("Tab")
  }
  throw new Error(`Tab does not reach ${element}`)
}
const keyboard: Way = {
  async press(page, element) { await tabTo(page, element); await page.press("Enter") },
  async write(page, element, words) { await tabTo(page, element); await page.eval(`document.activeElement.select()`); await page.keys(words) },
}

async function change(way: Way, width: number, mode: string) {
  const ichor = await start()
  try {
    await withPage({}, async page => {
      await ready(page, width)
      await enter(page, ichor.url, "owner", "settings/teach")
      await shown(page)
      const five = await cards(page)
      need(five.length === 5, `${mode}: ${five.length} cards at the start`)
      const titles = await page.eval<string>(`[...document.querySelectorAll(".tc-title b")].map(b => b.innerText).join(" | ")`)
      need([/Neon/i, /Astra/i, /Opus/i, /Sonnet/i, /DeepSeek/i].every(x => x.test(titles)), `${mode}: the starting cards are ${titles}`)
      const first = five[0]!, name = await nameOf(page, first), purpose = `document.querySelector(${q(`${card(first)} textarea[data-field="for"]`)})`
      await way.press(page, `document.querySelector(${q(`${card(first)} .tc-head`)})`)

      await way.write(page, purpose, `Only benchmarks by ${mode}`)
      await until(`${mode}: the purpose`, () => rulesOf(ichor)?.find(r => r.id === first)?.for === `Only benchmarks by ${mode}`)

      const had = rulesOf(ichor)!.find(r => r.id === first).examples.length
      await way.press(page, button("Add an example", card(first)))
      await page.waitFor(`document.activeElement?.dataset.field === "example"`, { label: `${mode}: the cursor in the new example` })
      await page.keys(`Time the start by ${mode}`)
      await until(`${mode}: the example`, () => rulesOf(ichor)?.find(r => r.id === first)?.examples.includes(`Time the start by ${mode}`))
      // Enter adds the next one, and an empty one goes away.
      await page.press("Enter")
      await page.waitFor(`document.activeElement?.dataset.field === "example" && document.activeElement.value === ""`, { label: `${mode}: Enter adds a row` })
      await page.eval(`document.activeElement.blur()`)
      await page.waitFor(`document.querySelectorAll(${q(`${card(first)} textarea[data-field="example"]`)}).length === ${had + 1}`, { label: `${mode}: the empty row goes` })
      await way.press(page, button(`Remove example ${had + 1} of ${name}`, card(first)))
      await until(`${mode}: the example removed`, () => rulesOf(ichor)?.find(r => r.id === first)?.examples.length === had)

      await way.press(page, button(`Move ${name} down`, card(first)))
      await until(`${mode}: moved down`, () => rulesOf(ichor)?.[1]?.id === first)
      await way.press(page, button(`Move ${name} up`, card(first)))
      await until(`${mode}: moved up`, () => rulesOf(ichor)?.[0]?.id === first)

      // Undo goes back to what Ichor had, so it has to have answered first.
      await page.waitFor(`document.querySelector(".tc-status").dataset.state !== "saving"`, { label: `${mode}: saved` })
      await way.press(page, button(`Remove ${name}`, card(first)))
      await until(`${mode}: removed`, () => rulesOf(ichor)?.length === 4)
      await way.press(page, button("Undo", ".tc-status"))
      await until(`${mode}: the removing undone`, () => rulesOf(ichor)?.length === 5 && rulesOf(ichor)![0].id === first)

      await way.press(page, `document.querySelector(".tc-add .mp-trigger")`)
      await way.press(page, button("Another one", ".mp-panel"))
      await page.waitFor(`document.activeElement?.classList.contains("mp-manual-input")`, { label: `${mode}: a field for a model` })
      await page.keys(MODEL)
      await way.press(page, button("Use", ".mp-manual"))
      await until(`${mode}: a model added`, () => rulesOf(ichor)?.[5]?.model === MODEL)
      const added = rulesOf(ichor)![5].id
      await page.waitFor(`document.activeElement === document.querySelector(${q(`${card(added)} textarea[data-field="for"]`)})`, { label: `${mode}: the cursor in its purpose` })
      await page.keys(`Small work by ${mode}`)
      await until(`${mode}: its purpose`, () => rulesOf(ichor)?.[5]?.for === `Small work by ${mode}`)

      await way.press(page, button("Allow it", card(added)))
      await until(`${mode}: allowed in every God`, () => GODS.every(g => stored(ichor.home, "project", g).allowed?.party?.some((m: string) => m.split(":")[0] === MODEL)))
      await page.waitFor(`!(${button("Allow it", card(added))})`, { label: `${mode}: nothing left to allow` })

      // A model and its level are one choice: one card and not two, and one Undo brings the model of before back.
      const row = `[...document.querySelectorAll(".mp-row")].find(r => r.querySelector(".mp-name")?.textContent.trim() === "Teach Levels")`
      const choose = async (trigger: string) => {
        await page.waitFor(`!!(${trigger})`, { label: `${mode}: ${trigger}` })
        await page.eval(`(${trigger}).click()`)
        // It opens with the present model, so the maker of the other one is chosen first.
        await page.waitFor(`!!document.querySelector('.mp-rail-btn[data-rail="maker-OpenAI"]')`, { label: `${mode}: the makers` })
        await page.eval(`document.querySelector('.mp-rail-btn[data-rail="maker-OpenAI"]').click()`)
        await page.waitFor(`!!(${row})`, { label: `${mode}: the model with levels` })
        await page.eval(`(${row}).click()`)
        await page.waitFor(`!!document.querySelector('.mp-level-btn[data-level="high"]')`, { label: `${mode}: its levels` })
        await Bun.sleep(300)
        need(!rulesOf(ichor)!.some(r => r.model?.startsWith(LEVELS)), `${mode}: the model is stored before its level is chosen`)
        await page.eval(`document.querySelector('.mp-level-btn[data-level="high"]').click()`)
      }
      await choose(`document.querySelector(${q(`${card(added)} .tc-model .mp-trigger`)})`)
      await until(`${mode}: another model`, () => rulesOf(ichor)?.[5]?.model === `${LEVELS}:high`)
      await page.waitFor(`document.querySelector(".tc-status").dataset.state !== "saving"`, { label: `${mode}: the other model saved` })
      await page.waitFor(`!!(${button("Undo", ".tc-status")})`, { label: `${mode}: Undo for the model` })
      await page.eval(`(${button("Undo", ".tc-status")}).click()`)
      await until(`${mode}: the model of before`, () => rulesOf(ichor)?.[5]?.model === MODEL)
      await page.waitFor(`document.querySelector(".tc-status").dataset.state !== "saving"`, { label: `${mode}: the undoing saved` })
      await choose(`document.querySelector(".tc-add .mp-trigger")`)
      await until(`${mode}: one more card`, () => rulesOf(ichor)?.[6]?.model === `${LEVELS}:high`)
      await Bun.sleep(300)
      need(rulesOf(ichor)!.length === 7, `${mode}: one choice added ${rulesOf(ichor)!.length - 6} cards`)
    })
  } finally { await ichor.close() }
}

/** A lost connection, a God that differs, a member, and what fits. */
async function rest() {
  const ichor = await start()
  try {
    await withPage({}, async page => {
      await ready(page, 390)
      await enter(page, ichor.url, "owner", "settings/teach")
      await shown(page)
      const first = (await cards(page))[0]!, purpose = `document.querySelector(${q(`${card(first)} textarea[data-field="for"]`)})`
      await touch.press(page, `document.querySelector(${q(`${card(first)} .tc-head`)})`)

      await page.setNetwork("offline"); await page.eval(`dispatchEvent(new Event("offline"))`)
      await touch.write(page, purpose, "Written at sea")
      await page.waitFor(`["saving", "waiting"].includes(document.querySelector(".tc-status").dataset.state)`, { label: "it waits" })
      need(!rulesOf(ichor)?.some(r => r.for === "Written at sea"), "It is stored without a connection.")
      await page.eval(`location.hash = "settings/look"`); await page.waitFor(`!!document.querySelector('.st-main[data-tab="look"]')`, { label: "another tab" })
      await page.setNetwork("online"); await page.eval(`dispatchEvent(new Event("online"))`)
      await until("what was written without a connection", () => rulesOf(ichor)?.[0]?.for === "Written at sea", 30_000)

      await page.eval(`location.hash = "w/cinder/setup/teach"`); await shown(page)
      await page.waitFor(`document.querySelector(".tc").innerText.includes("These hold for all Gods")`, { label: "the rules of all" })
      need(await page.eval(`!document.querySelector(".tc textarea, .tc-add") && !!document.querySelector('.tc a[href="#settings/teach"]')`), "The rules of all can be written here.")
      await touch.press(page, button("Let this God differ", ".tc"))
      await until("its own rules", () => rulesOf(ichor, "cinder")?.length === 5)
      await page.waitFor(`!!document.querySelector(".tc-add")`, { label: "its own cards" })
      await touch.press(page, `document.querySelector(${q(`${card(first)} .tc-head`)})`)
      await touch.write(page, purpose, "Cinder differs")
      await until("the God's purpose", () => rulesOf(ichor, "cinder")?.[0]?.for === "Cinder differs")
      need(rulesOf(ichor)![0].for === "Written at sea", "A God changed the rules of all.")
      await touch.press(page, button("Use the rules of all Gods again", ".tc"))
      await until("the rules of all again", () => !rulesOf(ichor, "cinder"))
      await touch.press(page, button("Undo", ".tc-whose"))
      await until("its own rules back", () => rulesOf(ichor, "cinder")?.[0]?.for === "Cinder differs")

      // Very long words, and a picture of one open card at each width.
      await page.eval(`location.hash = "settings/teach"`); await shown(page)
      const long = "Benchmarks, timing and every comparison of two ways with a very long explanation ".repeat(3).trim(), word = "Supercalifragilistic".repeat(5)
      // The page was left and opened again, so that no card is open.
      await touch.press(page, `document.querySelector(${q(`${card(first)} .tc-head`)})`)
      await touch.write(page, purpose, long)
      await until("a long purpose", () => rulesOf(ichor)?.[0]?.for === long)
      await touch.press(page, button("Add an example", card(first)))
      await page.waitFor(`document.activeElement?.dataset.field === "example"`, { label: "the cursor in the example" })
      await page.keys(word)
      await until("a long example", () => rulesOf(ichor)?.[0]?.examples.includes(word))
      for (const width of [360, 390, 1440]) {
        await size(page, width)
        await page.reload(); await shown(page)
        await page.eval(`document.querySelector(${q(`${card(first)} .tc-head`)}).click()`)
        await page.waitFor(`!!(${purpose})`, { label: "an open card" })
        await Bun.sleep(200)
        const bad = await page.eval<string[]>(AUDIT)
        need(!bad.length, `At ${width} px: ${bad.slice(0, 6).join("; ")}`)
        if (out) { mkdirSync(out, { recursive: true }); await page.shot(`${out}/teach-${width}.png`) }
      }
    })
    await withPage({}, async page => {
      await size(page, 390)
      await enter(page, ichor.url, "mem", "settings/teach")
      await page.waitFor(`!!document.querySelector(".st-side")`, { label: "the list", timeout: 30_000 })
      need(await page.eval(`!document.querySelector(".tc")`), "A member finds the page of all Gods.")
      await page.eval(`location.hash = "w/harbor/setup/teach"`); await Bun.sleep(500)
      need(await page.eval(`!document.querySelector(".tc")`), "A member finds the page of a God.")
    })
  } finally { await ichor.close() }
}

/** Example catalogs only. The real Teach orders still go to a throwaway store. */
async function deepseek() {
  const at = Date.now(), later = at + 3_600_000
  const key = "one/deepseek/" + "flash-long-name-".repeat(4) + "v4"
  const other = key.replace("one/", "two/")
  const limited = "one/deepseek-pro", old = "one/deepseek-retired", narrow = "one/deepseek/v4-narrow"
  const silent = "opencode/cliproxy/deepseek-silent", pending = "opencode/cliproxy/deepseek-pending", answered = "opencode/cliproxy/deepseek-answered"
  const ids = ["delta", "gamma", "stale", "failed", "unknown", "partial", "empty", "off", "away", "reserved", "unread", "rented"]
  const load = { at, online: true, cores: 8, load1: 1, freeGb: 10, totalGb: 20, diskGb: 100 }
  const model = (key: string, servers: object[]) => ({
    key, name: "DeepSeek Flash", maker: "DeepSeek", levels: ["low", "high"], level: "low", star: false, servers,
  })
  const list = {
    at,
    servers: ids.filter(id => id !== "unread").map(id => ({
      id, at, ok: id !== "failed", more: id === "partial" ? 4 : 0,
      goodAt: id === "unknown" ? undefined : id === "stale" ? at - 3_600_000 : at,
    })),
    models: [
      model(key, ids.filter(id => !["partial", "unread"].includes(id)).map(id => ({
        id, can: true, listed: id !== "empty", until: id === "gamma" ? at + 45_000 : at - 100,
      }))),
      model(other, [{ id: "delta", can: true }, { id: "gamma", can: true }]),
      ...[silent, pending, answered].map(k => model(k, [{ id: "rented", can: true }])),
      model(limited, [{ id: "delta", can: true }]),
      {
        key: narrow, name: "DeepSeek Narrow", maker: "DeepSeek", levels: ["low", "high"], level: "high", star: false,
        servers: [
          { id: "delta", can: true, listed: true, levels: ["low"], level: "low" },
          { id: "stale", can: true, listed: true, levels: ["low", "high"], level: "high" },
        ],
      },
      model("one/deepseek-locked", [{ id: "delta", can: false, why: "Not signed in" }]),
    ],
    deepseekWork: [
      { server: "delta", model: key + ":high", ended: at - 120_000, elapsedMs: 12340, tries: 2, result: "done" },
      { server: "empty", model: old, ended: at - 360_000, elapsedMs: 700, tries: 1, result: "done" },
    ],
  }
  const original = { server: made.server!, settings: made.settings! }
  made.server = ids.map(id => ({
    rented: id === "rented" ? { instance: "example", state: "awake", made: at, project: "harbor", answers: { [silent]: 0, [answered]: at } } : undefined,
    id, on: id !== "off", only: id === "reserved" ? "gods" : undefined, ssh: null, load: { ...load, online: id !== "away" },
  }))
  made.settings = made.settings!.map(s => ({ ...s, limits: [{ model: limited + ":high", until: later }, { model: other, until: at - 100 }] }))
  const ichor = await start().finally(() => Object.assign(made, original))
  try {
    await withPage({}, async page => {
      await size(page, 390)
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `{
        const real = window.fetch.bind(window)
        Date.now = () => ${at}
        window.fetch = (u, o) => String(u) === "/models" ? Promise.resolve(Response.json(${q(list)}))
          : String(u) === "/models/refresh" ? Promise.resolve(new Response("", {status: 400})) : real(u, o)
      }` })
      const server = (id: string) => `.tc-deep [data-server="${id}"]`
      const offer = (id: string, model: string) => `${server(id)} [data-offer="${model}"]`
      const text = (selector: string) => page.eval<string>(`document.querySelector(${q(selector)})?.innerText ?? ""`)
      const open = async () => {
        await shown(page)
        await touch.press(page, 'document.querySelector(".tc-deep button")')
        await page.waitFor(`!!document.querySelector(${q(offer("delta", key))})`, { label: "DeepSeek catalog" })
      }
      const permissions = () => [...GODS, "rest"].map(id => {
        const { models, allowed } = stored(ichor.home, "project", id)
        return { models, allowed: allowed ?? {} }
      })
      const before = permissions()
      await enter(page, ichor.url, "owner", "w/long/setup/teach")
      await open()
      need(await page.eval('!document.querySelector(".tc-deep select")'), "inherited rules cannot be overwritten here")
      need((await text(server("gamma"))).includes("Outside workspace rules"), "long only uses delta")
      await touch.press(page, button("Let this God differ", ".tc"))
      await page.waitFor('!!document.querySelector(".tc-add")', { label: "local rules" })
      const originalRules = rulesOf(ichor, "long")!
      for (const local of [true, false]) {
        const god = local ? "long" : undefined
        if (!local) {
          await page.eval('location.hash = "settings/teach"')
          await page.waitFor('!!document.querySelector(".tc") && !document.querySelector(".tc-whose")', { label: "global rules" })
          await open()
          for (const [k, reason] of [[silent, "Model did not answer"], [pending, "Not checked yet"]] as const) {
            const row = offer("rented", k)
            need((await text(row)).includes(reason), k + " needs " + reason)
            need(!await page.eval(`!!document.querySelector(${q(row + " button")})`), k + " cannot be chosen")
          }
          const ready = offer("rented", answered)
          need(await page.eval(`!!document.querySelector(${q(ready + " button")})`), "answered rented model can be chosen")
          need((await text(ready)).includes("No recorded completion"), "a rented server check is not completed work")
        }
        const delta = offer("delta", key)
        const proof = await text(delta)
        need(proof.includes(key + ":high") && proof.includes("12.34 s") && proof.includes("2 tries"), proof)
        need(await page.eval(`document.querySelector(${q(delta + " time")}).dateTime === ${q(new Date(at - 120_000).toISOString())}`), "completion date")
        need((await text(offer("delta", other))).includes("No recorded completion"), "provider attribution")
        need((await text(offer("gamma", key))).includes("No recorded completion"), "server attribution")
        need((await text(offer("delta", limited))).includes("Limited until"), "global model limit")
        need((await text(offer("delta", other))).includes("Available"), "expired global limit")
        need((await text(delta)).includes("Available"), "expired server limit")
        if (!local) need((await text(offer("gamma", key))).includes("Limited until"), "only gamma is limited")
        need((await text(server("empty"))).includes(old) && !(await text(server("empty"))).includes(key), "past work survives, listed:false is absent")
        for (const [id, word] of Object.entries({ stale: "Stale catalog", failed: "Refresh failed", unknown: "read unknown",
          partial: "Incomplete", empty: "No DeepSeek offers", off: "Disabled", away: "Offline", reserved: "Gods only", unread: "Catalog unread" })) {
          need((await text(server(id))).includes(word), id + " needs " + word)
          need(!await page.eval(`!!document.querySelector(${q(server(id) + " button")})`), id + " cannot be chosen")
        }
        need((await text(server("delta"))).includes("Not signed in"), "provider constraints")
        need((await text(".ds-tools")).includes(local ? "this workspace only" : "all active workspaces"), "permission scope")
        for (const width of [1440, 360, 390]) {
          await size(page, width)
          await page.eval('document.querySelector(".ds-tools").scrollIntoView({block:"start"})')
          await Bun.sleep(200)
          const bad = await page.eval<string[]>(AUDIT)
          need(!bad.length, `DeepSeek ${god ?? "all"} at ${width}: ${bad.join("; ")}`)
          if (out) {
            mkdirSync(out, { recursive: true })
            await page.shot(`${out}/teach-deepseek-example-${god ?? "all"}-${width}.png`)
            await page.eval(`document.querySelector(${q(server("stale"))}).scrollIntoView({block:"center"})`)
            await page.shot(`${out}/teach-deepseek-unavailable-example-${god ?? "all"}-${width}.png`)
          }
        }
        if (!local) {
          await page.eval(`{ const level = document.querySelector(${q(offer("delta", other) + " select")})
            level.value = "high"; level.dispatchEvent(new Event("change", { bubbles: true })) }`)
        }
        const expected = local ? key + ":high" : other + ":high"
        const prior = permissions()
        await touch.press(page, button("Use in rule 5", offer("delta", local ? key : other)))
        await until("exact DeepSeek choice", () => rulesOf(ichor, god)?.find(r => r.id === "everyday")?.model === expected)
        await page.waitFor(`document.querySelector('${card("everyday")} .tc-spec')?.textContent === ${q(expected)}`, { label: "exact choice in the open editor" })
        const content = (rows: any[]) => rows.map(({ id, examples, for: purpose }) => [id, examples, purpose])
        need(q(content(rulesOf(ichor, god)!)) === q(content(originalRules)), "rule order, purposes and examples")
        need(q(permissions()) === q(prior), "choosing changed permissions")
        need(local ? !rulesOf(ichor) : rulesOf(ichor, "long")?.[4]?.model === key + ":high", "other scope kept its rules")
        await touch.press(page, button("Allow it", card("everyday")))
        const after = prior.map((g, i) => (local ? GODS[i] === "long" : !!GODS[i])
          ? { models: g.models, allowed: { ...g.allowed, party: [...(g.allowed.party ?? []), expected] } } : g)
        await until("Party permission only in intended workspaces", () => q(permissions()) === q(after))
      }
      need(q(before[3]) === q(permissions()[3]), "archived workspace unchanged")
      // Server-specific levels: fresh delta offering only low must not inherit high from stale server's union.
      const narrowOpts = await page.eval<string[]>(`[...document.querySelectorAll(${q(offer("delta", narrow) + " select option")})].map(o => o.value)`)
      need(narrowOpts.join(",") === "low", `delta narrow offer inherited non-local levels: ${narrowOpts.join(",")}`)
      const beforeNarrowPerms = permissions()
      await touch.press(page, button("Use in rule 5", offer("delta", narrow)))
      await until("server-specific low level saved", () => rulesOf(ichor)?.find(r => r.id === "everyday")?.model === narrow + ":low")
      need(q(permissions()) === q(beforeNarrowPerms), "choosing server-specific narrow model changed permissions")
      await page.eval(`Date.now = () => ${at + 46_000}; void 0`)
      await page.waitFor(`!!document.querySelector(${q(offer("gamma", key) + " button")})`, { label: "server limit expired while open" })
      await touch.press(page, button("Refresh", ".tc-deep"))
      await page.waitFor('document.querySelector(".ds-tools").innerText.includes("Refresh failed") && !document.querySelector("[data-offer] button")', { label: "failed refresh disables cached choices" })
      await page.eval(`Date.now = () => ${at + 1_800_001}; void 0`)
      await page.waitFor(`document.querySelector(${q(server("delta"))}).innerText.includes("Stale catalog")`, { label: "catalog aged while open" })
    })
  } finally { await ichor.close() }
}

const failed: string[] = []
await Promise.all(Object.entries({ touch: () => change(touch, 390, "touch"), keyboard: () => change(keyboard, 1440, "keyboard"), rest }).map(([name, f]) => f().catch(e => { failed.push(`${name}: ${e instanceof Error ? e.message : e}`) })))
await deepseek().catch(e => failed.push("DeepSeek: " + e))
if (failed.length) { console.error(failed.join("\n")); process.exit(1) }
console.log(`Teach in the browser: ${passed} checks.`)
process.exit(0)
