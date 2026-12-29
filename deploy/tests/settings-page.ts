/**
 * The settings in real browsers, against a throwaway Ichor. Four parts side by side:
 * every setting for all Gods, and every one of a God, is changed and looked for in what Ichor has stored; two people at once, a refusal and no connection;
 * and every tab on 360, 390 and 1440 px, for the owner and a member, with a "?" for every field.
 */
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { enter, made, start, stored } from "../settings-kit.ts"
import { AUDIT, PAGES, size, waitForSetting } from "../settings-shots.ts"
import { findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import { testVoiceDeliveryInteractions } from "./voice-delivery-controls.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
if (!findChromium()) {
  if (process.env.ICHOR_REQUIRE_WEBKIT) throw new Error("People requires both Chromium and WebKit")
  console.log("Settings page: no browser here, skipped.")
  process.exit(0)
}
await testVoiceDeliveryInteractions()
// The before comparison copies this file alone. Use the original settings harness on both versions.
// Mika stays in Harbor for the parallel privacy check.
const invitee = { id: "invitee", name: "Ari", email: "ari@example.invalid", role: "guest", at: 1 }
const colleague = { id: "lea", name: "Lea Fernandes de Albuquerque", email: "lea.fernandes.de.albuquerque@example.invalid", role: "guest", at: 1 }
made.user!.push(invitee, colleague)
Object.assign(made.project!.find(p => p.id === "cinder")!, { members: [colleague.id], owners: [colleague.id] })
const q = JSON.stringify, ichor = await start()
const row = (id: string) => `document.querySelector('.st-main [data-setting="${id}"]')`
const state = (page: Page, id: string) => page.eval<string>(`${row(id)}?.dataset.state`)
async function open(page: Page, hash: string) {
  await page.eval(`location.hash = ${q(hash)}`)
  await page.waitFor(`!!document.querySelector('.st-main[data-tab="${hash.split("/").at(-1)}"]')`, { label: hash })
}
const write = (page: Page, id: string, value: string, leave = true) => page.eval(`(() => { const e = ${row(id)}.querySelector("textarea, select, input:not([type=radio], [type=checkbox])"); e.focus(); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), "value").set.call(e, ${q(value)}); e.dispatchEvent(new Event(e.tagName === "SELECT" ? "change" : "input", { bubbles: true })); ${leave ? "e.blur()" : ""} })()`)
const click = (page: Page, id: string, words?: string) => page.waitFor(`(() => { const e = [...(${row(id)}?.querySelectorAll("input[type=radio], input[type=checkbox], button:not(.gk-tip-btn)") ?? [])].find(e => ${words ? `(e.closest("label")?.textContent ?? e.textContent ?? "").trim().startsWith(${q(words)}) || e.ariaLabel?.includes(${q(words)})` : "true"}); if (!e || e.disabled) return false; e.click(); return true })()`, { label: `${id} ${words ?? ""}` })
/** Chooses a model by writing it, because no list can be read here. */
async function model(page: Page, id: string, m: string) {
  await page.waitFor(`(() => { const t = ${row(id)}?.querySelector(".mp-trigger"); if (!t) return false; t.click(); return true })()`, { label: `the model of ${id}` })
  await page.waitFor(`(() => { const e = document.querySelector(".mp-manual-input"); if (e) return true; [...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Another one")?.click(); return false })()`, { label: "a field for a model" })
  await page.eval(`(() => { const e = document.querySelector(".mp-manual-input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(e, ${q(m)}); e.dispatchEvent(new Event("input", { bubbles: true })) })()`)
  await page.waitFor(`(() => { const b = document.querySelector(".mp-manual button"); if (!b || b.disabled) return false; b.click(); return true })()`, { label: "Use" })
}
async function until(what: string, f: () => unknown, ms = 15_000) { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40)) if (f()) return void passed++; throw new Error(`Ichor has not stored it: ${what}.`) }
/** It says "Saved" for a moment and offers Undo for longer; both come only after the answer of Ichor. */
const saved = async (page: Page, id: string) => { await page.waitFor(`["saved", "here"].includes(${row(id)}.dataset.state) || [...${row(id)}.querySelectorAll(".st-undo")].some(b => b.textContent.trim() === "Undo")`, { label: `${id} says saved`, timeout: 15_000 }); passed++ }
const P = (id = "cinder") => stored(ichor.home, "project", id), main = () => stored(ichor.home, "settings", "main")

/** Every value for all Gods and for this device, changed in the page. */
const everything = () => withPage({}, async page => {
  await size(page, 1440)
  await enter(page, ichor.url, "owner", "settings/rent")
  await page.waitFor(`location.pathname === "/servers" && !!document.querySelector("[data-servers-rent-panel]")`, { label: "Old rent address opens Servers" })
  need(main().rent.on === false && !await page.eval(`!!document.querySelector('[data-setting="day_usd"], [data-setting="size"]')`), "A bookmark changed rental settings or exposed old controls.")
  await open(page, "settings/folder"); await write(page, "home", "git@github.com:made-up/other.git"); await until("the folder", () => main().home === "git@github.com:made-up/other.git")
  await open(page, "settings/servers"); await click(page, "use.gamma"); await until("a server off", () => stored(ichor.home, "server", "gamma").on === false)
  await open(page, "settings/look"); await click(page, "strength", "Calm"); await saved(page, "strength")
  await click(page, "sound"); await page.waitFor(`!!${row("volume")}`, { label: "loudness" })
  await click(page, "read", "Largest"); await saved(page, "read")
  need(await page.eval(`parseFloat(getComputedStyle(document.querySelector(".st-sample")).fontSize) > 18`), "What one reads does not grow.")
  await open(page, "settings/you"); await click(page, "enter", "New line"); await saved(page, "enter")
  need(await page.eval(`!${row("start")}`), "Obsolete start preference is still visible.")
  await page.eval(`location.hash = "w/harbor/chat"`); await page.waitFor(`!!document.querySelector(".write textarea")`, { label: "the chat" })
  await page.eval(`document.querySelector(".write textarea").focus()`); await page.keys("Two"); await page.press("Enter"); await page.keys("lines")
  need(await page.eval(`document.querySelector(".write textarea").value`) === "Two\nlines", "Enter still sends.")
  await page.press("Enter", { ctrl: true }); await page.waitFor(`document.querySelector(".write textarea").value === ""`, { label: "Ctrl and Enter sends" }); passed++
  // Harbor gets another name meanwhile, and so another address.
  await page.goto(ichor.url + "/#w/harbor"); await page.waitFor(`/^\\/[a-z-]+\\/chat$/.test(location.pathname)`, { label: "Ichor opens with the chat", timeout: 30_000 }); passed++
  await open(page, "settings/you"); await click(page, "enter", "Sends"); await saved(page, "enter")
  await page.eval('location.hash = "settings/about"')
  await page.waitFor(`location.pathname === "/servers" && !!document.querySelector("[data-servers-rent-panel]")`, { label: "Old About address opens Servers" })
  need(!await page.eval('!!document.querySelector(".srp-services")'), "Service presence should load only when requested.")
  await page.eval('document.querySelector(".srp-panel summary").click()')
  await page.waitFor(`document.querySelector(".srp-services")?.innerText.includes("Missing")`, { label: "Service presence in Servers" })
  await open(page, "settings/look")
  need(await page.eval(`(() => { const p = JSON.parse(localStorage.effects); return p.strength === "calm" && p.sound === true })()`), "The device does not keep it.")
  await page.waitFor(`[...document.querySelectorAll(".st-tab")].some(e => e.innerText.includes("Calm effects, sound on"))`, { label: "the new value in the list", timeout: 1_000 }); passed++

  // The search leads to one setting, marks it, and Escape in a "?" closes only that.
  await page.eval(`(() => { const e = document.querySelector(".st-search input"); e.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(e, "loud"); e.dispatchEvent(new Event("input", { bubbles: true })) })()`)
  await page.waitFor(`document.querySelector(".st-hits")?.innerText.includes("Loudness")`, { label: "a hit" }); await page.press("Enter")
  await page.waitFor(`location.pathname === "/settings/look/volume" && ${row("volume")}?.dataset.marked === "" && ${row("volume")}.contains(document.activeElement)`, { label: "the setting that was looked for" }); passed++
  await page.eval(`${row("strength")}.querySelector(".gk-tip-btn").focus()`); await page.waitFor(`document.querySelector(".gk-tip-pop")?.innerText.includes("Usual: Strong")`, { label: "the ?" }); await page.press("Escape")
  await page.waitFor(`!document.querySelector(".gk-tip-pop")`, { label: "the ? closed" }); need(await page.eval(`location.pathname.startsWith("/settings/look")`), "Escape in a ? leaves the page.")
  await page.reload(); await page.waitFor(`${row("strength")}?.querySelector("input[value=calm]").checked`, { label: "the same after loading again", timeout: 30_000 }); passed++
})

type Roster = { members?: string[]; owners?: string[]; peopleRev?: number }
const person = `[data-person="${invitee.id}"]`
const dialog = '.gk-sheet[role="dialog"]'
const add = '.st-main [data-setting="add"]'

/** Rejoin through the normal Member form each time. Each run ends with Ari removed. */
async function flow(page: Page | PageHandle, width: number, read: () => Roster) {
  const wk = "engine" in page
  const label = `${wk ? page.engine : "chromium"} ${width}px People`
  const wait = (expr: string, what: string) => wk
    ? page.waitFor(expr, label + ": " + what)
    : page.waitFor(expr, { label: label + ": " + what, timeout: 25_000 })
  const check = (ok: unknown, what: string) => { if (!ok) throw new Error(label + ": " + what) }
  const button = (scope: string, name: string) =>
    `[...document.querySelectorAll('${scope} button')].find(b => b.getClientRects().length && b.textContent.trim() === ${q(name)})`
  async function activate(scope: string, name: string, current = false) {
    const target = button(scope, name)
    await wait(`!!${target}${current ? "" : " && !" + target + ".disabled"}`, name)
    await page.eval(`${target}.scrollIntoView({block:"center", behavior:"instant"})`)
    const point = await page.eval<{ x: number; y: number }>(`(() => {
      for (const a of document.getAnimations()) try { a.finish() } catch {}
      const b = ${target}, r = b.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      if (r.height < 43.5 || r.width < 43.5 || !b.contains(document.elementFromPoint(x,y))) throw Error("Small or covered: " + b.innerText)
      return {x,y}
    })()`)
    if (wk || (current && width === 1440)) await page.eval(`${target}.click()`)
    else if (width < 1000) await page.tap(point)
    else {
      await page.eval(`${target}.focus()`)
      await page.press("Enter")
    }
  }
  async function selected(role: "member" | "owner") {
    await wait(`!document.querySelector('${dialog}') && !!document.querySelector('${person}[data-role="${role}"]') &&
      ${button(person, "Member")}?.getAttribute("aria-pressed") === "${role === "member"}" &&
      ${button(person, "Owner")}?.getAttribute("aria-pressed") === "${role === "owner"}"`, role + " selected")
    // Live roster updates can arrive before the queued TerraScale write.
    await until(label + ": " + role + " saved with membership", () => {
      const saved = read()
      return saved.members?.includes(invitee.id) && !!saved.owners?.includes(invitee.id) === (role === "owner")
    })
  }
  await wait(`!!document.querySelector('${add} input[type=email]:enabled')`, "invitation ready")
  await wait(`innerWidth === ${width} && !!document.querySelector('[data-person="owner"][data-role="owner"]') &&
    !document.querySelector('[data-person="owner"] button[aria-pressed]')`, "viewport and permanent owner")
  async function checkGuide() {
    const guide = await page.eval<string>(`[...document.querySelectorAll('.st-main [data-setting="people"] .people-guide p')]
      .filter(p => p.getClientRects().length && getComputedStyle(p).visibility === "visible")
      .map(p => p.textContent).join(" ")`)
    check([/answer/i, /\b(all|every)\b[^.]*question/i, /sensitive/i, /approv/i, /release/i, /manage|invit/i, /member/i].every(re => re.test(guide)), "Missing role consequences: " + guide)
  }
  await checkGuide() // Before Add scrolls the roster away.
  await page.eval(`(() => {
    const e = document.querySelector('${add} input[type=email]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(e, ${q(invitee.email)})
    e.dispatchEvent(new Event("input", {bubbles:true}))
  })()`)
  await activate(add, "Add")
  await selected("member")
  await checkGuide() // The explanation must survive the roster update.
  const bad = await page.eval<string[]>(AUDIT)
  check(!bad.length, bad.join(", "))

  for (const [role, current, next, action] of [
    ["member", "Member", "Owner", "Make owner"],
    ["owner", "Owner", "Member", "Make member"],
    ["member", "Member", "Take out", "Take out"],
  ] as const) {
    const rev = read().peopleRev
    await activate(person, current, true)
    await selected(role)
    for (const choice of ["Cancel", action]) {
      await activate(person, next)
      await wait(`(() => { const d = document.querySelector('${dialog}')
        return d?.contains(document.activeElement) && d.innerText.includes(${q(invitee.name)}) &&
          d.innerText.includes("Ember") && !!${button(dialog, action)} })()`, action + " confirmation for Ari in Ember")
      check(read().peopleRev === rev, "Changed before confirmation")
      await activate(dialog, choice)
      if (choice === "Cancel") {
        await selected(role)
        check(read().peopleRev === rev, "Cancellation changed the roster")
      }
    }
    if (next === "Owner") {
      await selected("owner")
      if (wk) await page.navigate(await page.eval<string>("location.href"))
      else await page.reload()
      await selected("owner")
    } else if (next === "Member") await selected("member")
    else {
      await wait(`!document.querySelector('${dialog}, ${person}') && !!document.querySelector('[data-person="lea"]')`, "only Ari removed")
      await until(label + ": only Ari removed from storage", () => {
        const saved = read()
        return !saved.members?.includes(invitee.id) && !saved.owners?.includes(invitee.id) && saved.owners?.includes("lea")
      })
    }
  }
  console.log(label + ": Member → Owner → reload → Member → removed, including cancellations")
}

async function exercisePeople(page: Page, url: string, read: () => Roster) {
  for (const width of [1440, 360, 390]) {
    await size(page, width)
    await flow(page, width, read)
  }
  const wk = findWebKit()
  if (!wk.bin) {
    if (process.env.ICHOR_REQUIRE_WEBKIT) throw new Error(wk.why)
    console.log("People WebKit skipped:", wk.why)
    return
  }
  const browser = await WebKitBrowser.launch(wk.bin)
  try {
    for (const width of [360, 390, 1440]) {
      const tab = await browser.newPage()
      try {
        await tab.setViewport(width, width === 360 ? 740 : width === 390 ? 844 : 900, "dark", false, width < 1000)
        await tab.setCookie("ichor", "owner", url)
        await tab.navigate(url + "/#w/cinder/setup/people")
        await flow(tab, width, read)
      } finally { await tab.close() }
    }
  } finally { await browser.close() }
}

/** Every value of one God. */
const oneGod = () => withPage({}, async page => {
  await size(page, 1440)
  await enter(page, ichor.url, "owner", "w/cinder/setup/general")
  await open(page, "w/cinder/setup/general"); await write(page, "name", "Ember"); await saved(page, "name"); await until("the name", () => P().name === "Ember")
  need(await page.eval(`document.querySelector(".who small").innerText.startsWith("Ember")`), "The new name does not show at once.")
  for (const [k, v] of [["url", "git@github.com:made-up/ember.git"], ["branch", "trunk"]] as const) { await write(page, k, v); await click(page, k, "Yes"); await until(k, () => P()[k] === v) }
  await click(page, "logo", "No picture"); await until("the picture", () => P().logo?.pick === "none")
  await open(page, "w/cinder/setup/people")
  const dialogBtn = (words: string) => page.waitFor(`(() => { const b = [...document.querySelectorAll('.gk-sheet[role="dialog"] button')].find(e => e.textContent.trim().startsWith(${q(words)})); if (!b || b.disabled) return false; b.click(); return true })()`, { label: `dialog ${words}` })
  const roleSelect = (role: "member" | "owner") => page.eval(`(() => { const s = ${row("add")}.querySelector('select[name="role"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(s, ${q(role)}); s.dispatchEvent(new Event("change", { bubbles: true })) })()`)
  // Default Member invite is acknowledged and stored without owner role.
  await write(page, "add", "new@example.invalid", false); await click(page, "add", "Add")
  await until("somebody let in", () => P().expected?.includes("new@example.invalid") && !P().expectedOwners?.includes("new@example.invalid"))
  await page.waitFor(`!!document.querySelector('[data-invite="new@example.invalid"][data-role="member"]')`, { label: "pending Member" })
  // Cancel invitation confirmation leaves the pending invite intact.
  await click(page, "people", "Take back")
  await page.waitFor(`document.querySelector('.gk-sheet[role="dialog"]')?.innerText.includes("new@example.invalid") && document.querySelector('.gk-sheet[role="dialog"]')?.innerText.includes("Ember")`, { label: "uninvite dialog details" })
  await dialogBtn("Cancel")
  await page.waitFor(`!document.querySelector('.gk-sheet[role="dialog"]')`, { label: "uninvite dialog closed" })
  need(P().expected?.includes("new@example.invalid"), "Cancelled uninvite must keep invitation")
  // Confirm invitation cancellation removes it.
  await click(page, "people", "Take back"); await dialogBtn("Take back")
  await until("the invitation taken back", () => !P().expected?.length)
  // Owner invite requires confirmation; cancelling preserves input and skips save.
  await write(page, "add", "coowner@example.invalid", false); await roleSelect("owner"); await click(page, "add", "Add")
  await page.waitFor(`document.querySelector('.gk-sheet[role="dialog"]')?.innerText.includes("coowner@example.invalid") && document.querySelector('.gk-sheet[role="dialog"]')?.innerText.includes("Owner")`, { label: "owner invite dialog details" })
  await dialogBtn("Cancel")
  need(!P().expected?.includes("coowner@example.invalid"), "Cancelled Owner invite must not be saved")
  need(await page.eval(`${row("add")}.querySelector('input[type="email"]').value`) === "coowner@example.invalid", "Cancelled Owner invite must preserve email input")
  await click(page, "add", "Add"); await dialogBtn("Invite Owner")
  await until("owner invitation saved", () => P().expected?.includes("coowner@example.invalid") && P().expectedOwners?.includes("coowner@example.invalid"))
  await page.waitFor(`!!document.querySelector('[data-invite="coowner@example.invalid"][data-role="owner"]')`, { label: "pending Owner" })
  await click(page, "people", "Take back"); await dialogBtn("Take back")
  await until("owner invitation taken back", () => !P().expected?.length)
  // Failed invite request shows refusal and preserves input.
  await write(page, "add", "o@example.invalid", false); await roleSelect("member"); await click(page, "add", "Add")
  await page.waitFor(`${row("add")}.querySelector('[role="alert"]')?.innerText.includes("The owner is always in.")`, { label: "invite refusal shown" })
  need(await page.eval(`${row("add")}.querySelector('input[type="email"]').value`) === "o@example.invalid", "Refused invite must preserve email input")
  await exercisePeople(page, ichor.url, P)
  await size(page, 1440)
  const before = JSON.stringify(main().rents?.cinder)
  await page.eval('location.hash = "w/cinder/setup/rent"')
  await page.waitFor(`location.pathname === "/servers" && !!document.querySelector("[data-servers-rent-panel]")`, { label: "Workspace rental bookmark opens Servers" })
  need(JSON.stringify(main().rents?.cinder) === before, "A bookmark overwrote a workspace rental limit.")
  await open(page, "w/cinder/setup/live"); await click(page, "push", "Go live"); await until("by itself", () => P().push === "alone"); await write(page, "site", "https://ember.example.com/health"); await until("the address", () => P().live === "https://ember.example.com/health")
  await write(page, "site", "http://not-safe.example.com"); await page.waitFor(`${row("site")}.innerText.includes("Not saved. Only https")`, { label: "a refusal at its place" })
  need(await page.eval(`${row("site")}.querySelector("input").value`) === "http://not-safe.example.com", "What one wrote is gone after a refusal.")
  await click(page, "site", "Leave it"); need(await page.eval(`${row("site")}.querySelector("input").value`) === "https://ember.example.com/health", "It does not go back.")
  await open(page, "w/cinder/setup/models")
  const reviewer = P().models.judge
  for (const t of ["god", "leader", "party", "helper"]) { await model(page, t, `codex/${t}:low`); await until(t, () => P().models[t] === `codex/${t}:low`) }
  need(P().models.judge === reviewer && await page.eval(`!!${row("judge")}.querySelector(".mp-trigger")`), "The selected Angel must remain editable while other roles change.")
  await model(page, "judge", "codex/reviewer:low"); await until("Angel model", () => P().models.judge === "codex/reviewer:low")
  await click(page, "fallback", "Go on"); await until("the limit", () => P().fallback === "auto")
  // Voice delivery: Automatic, Transcript only and Audio without transcription are exposed; changing a route leaves roles untouched.
  const modelsBefore = JSON.stringify(P().models)
  const vdRadios = await page.eval<string[]>(`[...${row("voiceDelivery")}.querySelectorAll('input[type="radio"]')].map(e => e.value)`)
  need(vdRadios.length === 3 && vdRadios[0] === "automatic" && vdRadios[1] === "transcript" && vdRadios[2] === "audio", `Unexpected voice delivery choices: ${vdRadios.join(",")}`)
  await page.eval(`(() => { const s = ${row("voiceDelivery")}.querySelector('select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'codex/god'); s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await click(page, "voiceDelivery", "Audio without transcription")
  await until("voice delivery audio saved", () => P().voiceDelivery?.["codex/god"] === "audio")
  need(JSON.stringify(P().models) === modelsBefore, "Changing voice delivery must not change role models.")
  await page.eval(`(() => { const s = ${row("voiceDelivery")}.querySelector('select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'codex/party'); s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  need(await page.eval(`${row("voiceDelivery")}.querySelector('input[value="automatic"]').checked`), "Another route must stay Automatic.")
  await page.eval(`(() => { const s = ${row("voiceDelivery")}.querySelector('select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'codex/god'); s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await click(page, "voiceDelivery", "Reset to Automatic")
  await until("voice delivery reset", () => !P().voiceDelivery?.["codex/god"])
  await open(page, "w/cinder/setup/teach"); await write(page, "words", "Opus plans."); await until("the words", () => P().routing === "Opus plans.")
  await open(page, "w/cinder/setup/servers"); await click(page, "rule", "Only"); await click(page, "servers", "delta"); await until("the servers", () => P().rule === "only" && P().servers.join() === "delta")
  await open(page, "w/cinder/setup/routines"); await click(page, "night"); await until("no care at night", () => P().care === false)
  await open(page, "w/cinder/setup/memory"); await write(page, "add", "Ships sail at dawn.", false); await click(page, "add", "Remember"); await until("a note", () => P().memory?.at(-1)?.text === "Ships sail at dawn.")
})

/** The owner and a member in the same settings. */
const together = () => withPage({}, one => withPage({}, async two => {
  await Promise.all([size(one, 390), size(two, 390)])
  await Promise.all([enter(one, ichor.url, "owner", "w/harbor/setup/general"), enter(two, ichor.url, "mem", "w/harbor/setup/general")])
  await Promise.all([one, two].map(p => p.waitFor(`!!${row("name")}`, { label: "the name", timeout: 30_000 })))
  const value = (p: Page, id = "name") => p.eval<string>(`${row(id)}.querySelector("input").value`)
  await write(one, "name", "Haven"); await saved(one, "name")
  await two.waitFor(`${row("name")}.querySelector("input").value === "Haven" && ${row("name")}.innerText.includes("Changed by somebody else")`, { label: "the other one sees it live" }); passed++
  need(await two.eval(`!${row("url")} && !${row("branch")} && !document.body.innerText.includes("made-up/harbor")`), "A member sees the repository.")

  // Both at the same moment: both end with the same value, and it is the one that Ichor has.
  await Promise.all([write(one, "name", "From the owner"), write(two, "name", "From Mika")])
  await until("one of the two", () => /^From/.test(P("harbor").name)); await Bun.sleep(600)
  // A busy server tells it later: what counts is that all three end the same, and stay so.
  const names = async () => [await value(one), await value(two), P("harbor").name]
  let [a, b, c] = await names()
  for (const end = Date.now() + 15_000; (a !== c || b !== c) && Date.now() < end; [a, b, c] = await names()) await Bun.sleep(200)
  need(a === c && b === c, `They see different names: ${a}, ${b}, and Ichor has ${c}.`)
  // Two different ones of one list at the same moment: both stay.
  await Promise.all([open(one, "w/harbor/setup/models"), open(two, "w/harbor/setup/models")])
  await Promise.all([model(one, "god", "codex/one:low"), model(two, "helper", "codex/two:low")])
  await until("both models", () => P("harbor").models.god === "codex/one:low" && P("harbor").models.helper === "codex/two:low")

  // Somebody writes while the other one changes it.
  await Promise.all([open(one, "w/harbor/setup/general"), open(two, "w/harbor/setup/general")])
  await write(two, "name", "Half writ", false); await write(one, "name", "Quicker")
  await two.waitFor(`${row("name")}.innerText.includes("Somebody else just changed this")`, { label: "a word to who writes" }); need(await value(two) === "Half writ", "Taken from under the hands.")
  await two.press("Escape"); need(await value(two) === "Quicker", "Escape does not take it back.")

  // No connection: nothing says saved, leaving the tab loses nothing, and it goes by itself afterwards.
  await two.setNetwork("offline"); await two.eval(`dispatchEvent(new Event("offline"))`)
  await two.cdp("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
  await write(two, "name", "Written at sea")
  await two.waitFor(`["saving", "waiting"].includes(${row("name")}.dataset.state)`, { label: "it waits" })
  need(P("harbor").name === "Quicker" && !["saved"].includes(await state(two, "name")), "It says saved without a connection.")
  await open(two, "w/harbor/setup/servers"); await two.setNetwork("online"); await two.eval(`dispatchEvent(new Event("online"))`)
  await until("what was written without a connection", () => P("harbor").name === "Written at sea", 30_000)

  // A member: no money, no keys, no owner's tabs, and an address of one leads to the list.
  await two.eval(`location.hash = "settings"`); await two.waitFor(`!!document.querySelector(".st-tab")`, { label: "the list" })
  const list = await two.eval<string>(`document.querySelector(".st-side").innerText`)
  need(/Notifications/.test(list) && !/Rented|God’s folder|Archive|Teach|Voice|Cinder|Ember|lighthouse/.test(list), `A member sees too much: ${list}`)
  await two.eval(`location.hash = "settings/rent"`); await Bun.sleep(300); need(await two.eval(`!!document.querySelector(".st-side") && !document.querySelector(".st-main")`), "The address of the owner's tab opens for a member.")
}))

/** What fits, and a "?" for every field. */
const fits = () => withPage({}, async page => {
  const FIELDS = `[...document.querySelectorAll(".st-main :is(input:not([type=hidden], .sr-only), select, textarea)")].filter(e => { const r = e.closest("[data-setting]"); return !(e.ariaLabel || e.labels?.length || e.closest("[aria-label]")) || (r && !r.querySelector(".gk-tip-btn") && !r.closest(".si-tools, .sched-toolbar")) }).map(e => (e.closest(".st-section")?.innerText ?? "").slice(0, 60) + " " + e.outerHTML.slice(0, 90))`
  for (const [w, user] of [[360, "owner"], [390, "mem"], [1440, "owner"]] as const) {
    await size(page, w)
    await enter(page, ichor.url, user, "settings"); if (w !== 360) await page.reload()
    await page.waitFor(`!!document.querySelector(".st-side")`, { label: "the list", timeout: 30_000 })
    // Search results live in a narrow column even on desktop. Neither a workspace name nor
    // a pasted identifier should force the reader to scroll sideways.
    for (const term of user === "owner" ? ["invite", "Z".repeat(140)] : ["Z".repeat(140)]) {
      await page.eval(`(() => {
        const input = document.querySelector(".st-search input")
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${q(term)})
        input.dispatchEvent(new Event("input", { bubbles: true }))
      })()`)
      const match = term === "invite" ? ".st-hits .orders a" : ".st-side .st-none"
      await page.waitFor(`!!document.querySelector(${q(match)})`, { label: "Settings search result" })
      const bad = await page.eval<string[]>(AUDIT)
      need(!bad.length, `Settings search at ${w} px: ${bad.join("; ")}`)
      await page.eval('document.querySelector(".st-search button").click()')
      await page.waitFor('!!document.querySelector(".st-groups")', { label: "Settings search cleared" })
    }
    for (const [name, hash] of PAGES) {
      if (user === "mem" && /folder|archive|god-live|long|teach|voice|skills|schedules|routines/.test(name)) continue
      await page.eval(`location.hash = ${q(hash)}`)
      await waitForSetting(page, hash, w, `${name} at ${w} for ${user}`)
      if (user === "owner" && name === "god-memory") {
        const lines = await page.eval<number[]>(`[...document.querySelectorAll(".known li > button .gk-btn-label")].map(label => {
          const range = document.createRange()
          range.selectNodeContents(label)
          return range.getClientRects().length
        })`)
        need(lines.length > 0 && lines.every(n => n === 1), `Forget wraps inside a word at ${w} px: ${lines.join(", ")}`)
      }
      if (user === "mem" && name === "god-people") {
        need(await page.eval(`!!document.querySelector('[data-person="mem"]') && !${row("add")} &&
          !document.querySelector('[data-invite], [data-person] button[aria-pressed]') &&
          !${row("people")}.innerText.match(/o@example|later@example|Take out|Take back/)`), "Member sees private People details or controls")
      }
      await Bun.sleep(80)
      const bad = [...await page.eval<string[]>(AUDIT), ...(name.includes("github") ? [] : (await page.eval<string[]>(FIELDS)).map(x => `no "?": ${x}`))]
      need(!bad.length, `${name} at ${w} px for ${user}: ${bad.slice(0, 6).join("; ")}`)
    }
  }
})
const failed: string[] = []
try { await Promise.all(Object.entries({ everything, oneGod, together, fits }).map(([name, f]) => f().catch(e => { failed.push(`${name}: ${e instanceof Error ? e.message : e}`) }))) } finally { await ichor.close() }
if (failed.length) { console.error(failed.join("\n")); process.exit(1) }
console.log(`Settings in the browser: ${passed} checks.`)
process.exit(0)
