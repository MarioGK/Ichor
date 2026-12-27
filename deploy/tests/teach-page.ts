/**
 * The page "Teach" in real browsers, against a throwaway Ichor: its cards are changed once only with touch and once only with the keyboard,
 * and each change is looked for in what Ichor has stored; a lost connection, a God that differs, a member, and 360, 390 and 1440 px.
 * With --shots OUT it writes pictures of these widths. The list of models is made up in the page, because none can be read here.
 */
import { mkdirSync } from "node:fs"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { enter, made, start, stored } from "../settings-kit.ts"
import { checkTeachCards } from "../teach-card-checks.ts"
import { AUDIT, size } from "../settings-shots.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
const cardOnly = process.argv.includes("--card-limits"), voiceOnly = process.argv.includes("--voice-limits")
if (cardOnly && voiceOnly) throw new Error("Choose one focused Teach check or omit both flags for the full suite.")
if (!findChromium()) {
  if (cardOnly || voiceOnly) throw new Error("Chromium is required for the focused Teach browser checks.")
  console.log("Teach page: no browser here, skipped.")
  process.exit(0)
}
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
const button = (words: string, inside = "body") => `[...document.querySelectorAll(${q(`${inside} button`)})].find(b => b.ariaLabel === ${q(words)} || b.textContent.trim() === ${q(words)})`

/** How one reaches and uses the page: only with touch, or only with the keyboard. */
type Way = { press(page: Page, element: string): Promise<void>; write(page: Page, element: string, words: string): Promise<void> }
const touch: Way = {
  async press(page, element) {
    const at = await page.waitFor<[number, number]>(`(() => {
      const field = ${element};
      if (!field) return false;
      field.scrollIntoView({ block: "center", behavior: "instant" })
      const r = field.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      return field.contains(document.elementFromPoint(x, y)) && [x, y];
    })()`, { label: element })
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
      // The phone sheet rises 24 px, enough to move the button clear of the measured tap.
      await page.waitFor(`document.querySelector(".mp-panel")?.getAnimations().length === 0`,
        { label: `${mode}: model picker open and still` })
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
      const first = (await cards(page))[0]!, purpose = element(card(first) + ' textarea[data-field="for"]')
      const openFirst = async () => {
        if (!await page.eval(`!!${purpose}`)) await touch.press(page, element(card(first) + " .tc-head"))
        await page.waitFor(`!!${purpose}`, { label: "the purpose field in " + await page.eval("location.pathname") })
      }

      await page.setNetwork("offline")
      await page.eval(`dispatchEvent(new Event("offline"))`)
      // The offline banner moves the page down. Wait for it before tapping the card or field.
      await page.waitFor(`document.querySelector(".gt-connection")?.innerText.includes("This device is offline.")`, { label: "the offline banner" })
      await openFirst()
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
      await openFirst()
      await touch.write(page, purpose, "Cinder differs")
      await until("the God's purpose", () => rulesOf(ichor, "cinder")?.[0]?.for === "Cinder differs")
      need(rulesOf(ichor)![0].for === "Written at sea", "A God changed the rules of all.")
      await touch.press(page, button("Use the rules of all Gods again", ".tc"))
      await until("the rules of all again", () => !rulesOf(ichor, "cinder"))
      await touch.press(page, button("Undo", ".tc-whose"))
      await until("its own rules back", () => rulesOf(ichor, "cinder")?.[0]?.for === "Cinder differs")

      // Very long words, and a picture of one open card at each width.
      await page.eval(`location.hash = "settings/teach"`)
      await page.waitFor(`!!document.querySelector(".tc-card") && !document.querySelector(".tc-whose")`, { label: "the rules for all Gods" })
      const long = "Benchmarks, timing and every comparison of two ways with a very long explanation ".repeat(3).trim(), word = "Supercalifragilistic".repeat(5)
      await openFirst()
      await touch.write(page, purpose, long)
      await until("a long purpose", () => rulesOf(ichor)?.[0]?.for === long)
      await touch.press(page, button("Add an example", card(first)))
      await page.waitFor(`document.activeElement?.dataset.field === "example"`, { label: "the cursor in the example" })
      await page.keys(word)
      await until("a long example", () => rulesOf(ichor)?.[0]?.examples.includes(word))
      for (const width of [360, 390, 1440]) {
        await size(page, width)
        await page.reload(); await shown(page)
        await openFirst()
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
  const silent = "codex/deepseek-silent", pending = "codex/deepseek-pending", answered = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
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
          partial: "Incomplete", empty: "No DeepSeek offers", off: "Disabled", away: "Offline", reserved: "Gods and Angels only", unread: "Catalog unread" })) {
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

/** Keep real audio capture, speech processing and card saves. Only the microphone source,
 * speech services and the order that would launch a Leader are replaced. */
const microphone = `{
  navigator.mediaDevices.getUserMedia = async () => {
    const ctx = new AudioContext(), sink = ctx.createMediaStreamDestination()
    const source = ctx.createBufferSource(), buffer = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
    const data = buffer.getChannelData(0)
    for (let i = 0; i < data.length; i++) {
      const t = i / ctx.sampleRate, phase = 2 * Math.PI * 160 * t * (1 + .08 * Math.sin(2 * Math.PI * t))
      data[i] = (.14 + .1 * Math.sin(8 * Math.PI * t)) *
        (.55 * Math.sin(phase) + .35 * Math.sin(2 * phase + .3) + .26 * Math.sin(4 * phase + .8) + .16 * Math.sin(7 * phase + 1.1))
    }
    source.buffer = buffer
    source.loop = true
    source.connect(sink)
    source.start()
    await ctx.resume()
    const track = sink.stream.getAudioTracks()[0], stop = track.stop.bind(track)
    track.stop = () => { stop(); source.stop(); void ctx.close() }
    return sink.stream
  }
  window.triesSent = []
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function(data) {
    const msg = typeof data === "string" && data.startsWith("{") && JSON.parse(data)
    if (msg.order !== "teach.try") return send.call(this, data)
    window.triesSent.push(msg.wish)
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ ack: msg.ack }) }))
  }
}`
const element = (s: string) => `document.querySelector(${q(s)})`
const wish = element(".teach-try-input")
const notice = `document.getElementById(${wish}.getAttribute("aria-describedby"))?.innerText || ""`
const wishLimit = `/wish/i.test(${notice}) && /1000/.test(${notice})`

async function wishLimits(page: Page) {
  const full = "short word".repeat(100)
  const draft = (text: string) => `${wish}.value === ${q(text)} && localStorage.getItem("text teach.try") === ${q(text)}`
  const submit = async () => {
    await page.eval(`${wish}.focus()`)
    await page.press("Enter", { ctrl: true })
    await page.eval(`${wish}.form.requestSubmit(); document.querySelector(".teach-try-again button").click()`)
    need(await page.eval("triesSent.length === 0"), "An invalid or stale wish was submitted")
  }
  await page.eval(`localStorage.setItem("ichor.teach.try.god", "cinder"); localStorage.setItem("text teach.try", ${q(full + "xy")})`)
  await page.reload()
  await shown(page)
  await page.waitFor(`${draft(full + "xy")} && ${wishLimit}`, { label: "the entire oversized restored wish and its limit" })
  await submit()
  await page.eval(`${wish}.focus(); ${wish}.setSelectionRange(1002, 1002)`)
  await page.press("Backspace")
  need(await page.eval(draft(full + "x")), "The old wish cannot be shortened gradually")
  await page.eval(`${wish}.select()`)
  await page.cdp("Input.insertText", { text: full.slice(0, -1) })
  await page.keys("d")
  need(await page.eval(`${draft(full)} && !(${notice})`), "Typing exactly 1000 characters")
  await page.keys("x")
  await page.waitFor(`${draft(full)} && ${wishLimit}`, { label: "typing beyond 1000" })
  await submit()
  await page.cdp("Browser.grantPermissions", { origin: await page.eval("location.origin"), permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] })
  const paste = async (text: string) => {
    await page.eval(`navigator.clipboard.writeText(${q(text)})`)
    await page.press("v", { ctrl: true })
  }
  await page.eval(`${wish}.select()`)
  await paste("left right")
  await page.waitFor(draft("left right"), { label: "correcting by paste" })
  await page.eval(`${wish}.setSelectionRange(5, 5)`)
  await paste("p".repeat(991))
  await page.waitFor(`${draft("left right")} && ${wishLimit}`, { label: "oversized paste leaves both sides intact" })
  await submit()
  const corrected = "left " + "p".repeat(990) + "right"
  await page.eval(`${wish}.focus(); ${wish}.setSelectionRange(5, 5)`)
  await paste("p".repeat(990))
  await page.waitFor(`${draft(corrected)} && !(${notice})`, { label: "paste to exactly 1000" })
  await page.press("Enter", { ctrl: true })
  await page.waitFor(`triesSent.length === 1 && triesSent[0] === ${q(corrected)}`, { label: "only the corrected wish sent" })
  await page.eval(`triesSent.length = 0; ${wish}.select()`)
  await page.press("Backspace")
}

async function microphones(page: Page, ichor: Ichor, speech: { text: string; calls: number }) {
  const id = (await cards(page))[0]!, rule = card(id)
  const purpose = element(rule + ' textarea[data-field="for"]')
  const examples = `[...document.querySelectorAll(${q(rule + ' textarea[data-field="example"]')})].map(e => e.value)`
  const open = async () => {
    await touch.press(page, element(rule + " .tc-head"))
    await page.waitFor(`!!${purpose}`, { label: "purpose field" })
  }
  const say = async (field: string, words: string) => {
    const box = field === wish ? element(".teach-try-form") : `${field}.closest(".tc-field")`
    const mic = `${box}.querySelector(".dictation")`
    const button = `${mic}.querySelector(".voice-btn")`
    const checkButton = async () => {
      need(await page.eval(`(() => {
        const button = ${button}, style = getComputedStyle(button), bounds = button.getBoundingClientRect();
        return style.backgroundColor === "rgba(0, 0, 0, 0)" && style.borderTopWidth === "0px"
          && style.boxShadow === "none" && bounds.width >= 44 && bounds.height >= 44;
      })()`), "Dictation needs an unframed, 44px control in " + field)
    }
    await checkButton()
    const calls = speech.calls
    speech.text = words
    await touch.press(page, button)
    await page.waitFor(`${mic}?.dataset.state === "on"`, { label: "recording in " + field })
    await checkButton()
    await Bun.sleep(1700)
    await touch.press(page, button)
    await page.waitFor(`${mic}?.dataset.state === "done" && !${mic}.innerText.includes("Tidying up")`, { label: "finished recording in " + field })
    need(speech.calls > calls, "No audio reached local speech for " + field)
  }
  await open()
  const before = await page.eval<string[]>(examples)
  const example = element(rule + ` textarea[data-field="example"][data-row="${before.length}"]`)
  const purposeWords = "Compare rendering times.", exampleWords = "Measure the first frame.", wishWords = "Speed up the gallery."
  const expected = [...before, exampleWords]
  const matches = (rows: string[], text: string) =>
    `${purpose}.value === ${q(purposeWords)} && JSON.stringify(${examples}) === ${q(q(rows))} && ${wish}.value === ${q(text)}`
  await touch.press(page, purpose)
  await page.eval(`${purpose}.select()`)
  await page.press("Backspace")
  await say(purpose, purposeWords)
  await page.waitFor(matches(before, ""), { label: "only the purpose changed" })
  await touch.press(page, element(rule + " .tc-add-example"))
  await page.waitFor(`document.activeElement === ${example} && !${example}.value`, { label: "new empty example focused" })
  await say(example, exampleWords)
  await page.waitFor(matches(expected, ""), { label: "only the new example changed" })
  const saved = () => rulesOf(ichor)?.find(r => r.id === id)
  await until("dictated purpose and examples", () => saved()?.for === purposeWords && q(saved()?.examples) === q(expected))
  await page.eval('localStorage.setItem("ichor.voice.autoSend", "1")')
  await touch.press(page, wish)
  need(await page.eval('!document.querySelector(".teach-try .voice-auto") && !triesSent.length'), "Expected an unsent wish without an automatic send switch")
  await say(wish, wishWords)
  await page.waitFor(`${matches(expected, wishWords)} && localStorage.getItem("text teach.try") === ${q(wishWords)}`, { label: "only the wish draft changed" })
  await Bun.sleep(150)
  need(await page.eval("!triesSent.length"), "Stop sent the wish using a retired preference")
  await say(wish, "Much longer words ".repeat(60))
  await page.waitFor(wishLimit, { label: "wish voice limit" })
  await Bun.sleep(150)
  need(await page.eval(`${matches(expected, wishWords)} && !triesSent.length && localStorage.getItem("text teach.try") === ${q(wishWords)}`), "Voice overflow replaced or sent the draft")
  for (const [field, name, limit] of [[purpose, "Purpose", 300], [example, "Example", 160]] as const) {
    await touch.press(page, field)
    await say(field, ("More " + name + " words ").repeat(22))
    await page.waitFor(`${field}.value.length <= ${limit} && document.body.innerText.split("\\n").some(line =>
      /${name}/i.test(line) && line.includes("${limit}"))`, { label: name + " voice limit" })
    const original = field === purpose ? purposeWords : exampleWords
    if (await page.eval(`${field}.value !== ${q(original)}`)) await touch.write(page, field, original)
  }
  await page.eval("document.activeElement.blur()")
  await until("saved card after voice limits", () => saved()?.for === purposeWords && q(saved()?.examples) === q(expected))
  await page.reload()
  await shown(page)
  await open()
  need(await page.eval(matches(expected, wishWords)), "Dictated edits did not survive reload")
}

async function limits(voice: boolean) {
  const speech = { text: "", calls: 0 }
  const local = voice ? Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/v1/audio/transcriptions") {
        const file = (await req.formData()).get("file")
        if (!(file instanceof File) || file.size <= 44) return new Response("No audio", { status: 400 })
        speech.calls++
        const text = speech.text
        return Response.json({ text, language: "english", segments: [{ text, no_speech_prob: 0.02, avg_logprob: -0.18, compression_ratio: 1.1 }] })
      }
      if (path === "/v1/messages") {
        const body = await req.json() as { messages: { content: string }[] }
        const text = body.messages[0]!.content.split("<transcript>")[1]?.split("</transcript>")[0]?.trim()
        return Response.json({ content: [{ type: "text", text }] })
      }
      return new Response("Unknown request", { status: 404 })
    },
  }) : undefined
  try {
    const settings = made.settings!
    const teachTry = { id: "previous", project: "cinder", wish: "An earlier wish", at: Date.now(), state: "failed" }
    if (voice) made.settings = settings.map(s => ({ ...s, teachTry }))
    const ichor = await start(local ? {
      SPEECH: q({ url: local.url.origin + "/v1", token: "fake" }), MODEL_URL: local.url.origin, MODEL_KEY: "fake",
    } : {}).finally(() => { made.settings = settings })
    try {
      await withPage({}, async page => {
        await ready(page, 390)
        if (voice) await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: microphone })
        await enter(page, ichor.url, "owner", "settings/teach")
        await shown(page)
        if (!voice) {
          await checkTeachCards(page, ichor.home)
          passed++
          return
        }
        await wishLimits(page)
        await microphones(page, ichor, speech)
      })
    } finally { await ichor.close() }
  } finally { local?.stop(true) }
}

const failed: string[] = []
if (!cardOnly && !voiceOnly) {
  await Promise.all(Object.entries({ touch: () => change(touch, 390, "touch"), keyboard: () => change(keyboard, 1440, "keyboard"), rest }).map(([name, f]) => f().catch(e => { failed.push(`${name}: ${e instanceof Error ? e.message : e}`) })))
  await deepseek().catch(e => failed.push("DeepSeek: " + e))
}
if (!voiceOnly) await limits(false).catch(e => failed.push("Card limits: " + e))
if (!cardOnly) await limits(true).catch(e => failed.push("Voice and wish limits: " + e))
if (failed.length) { console.error(failed.join("\n")); process.exit(1) }
console.log(`Teach in the browser: ${passed} checks.`)
process.exit(0)
