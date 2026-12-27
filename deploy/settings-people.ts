import type { Page } from "./page-kit.ts"
import { findWebKit, WebKitBrowser, type PageHandle } from "./phone.ts"
import { invitee } from "./settings-kit.ts"
import { AUDIT, size } from "./settings-shots.ts"

type Roster = { members?: string[]; owners?: string[]; peopleRev?: number }
const person = `[data-person="${invitee.id}"]`
const dialog = '.gk-sheet[role="dialog"]'
const add = '.st-main [data-setting="add"]'
const q = JSON.stringify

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
    const saved = read()
    check(saved.members?.includes(invitee.id) && !!saved.owners?.includes(invitee.id) === (role === "owner"), role + " saved with membership")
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
      const saved = read()
      check(!saved.members?.includes(invitee.id) && !saved.owners?.includes(invitee.id) && saved.owners?.includes("lea"), "Wrong person removed")
    }
  }
  console.log(label + ": Member → Owner → reload → Member → removed, including cancellations")
}

export async function exercisePeople(page: Page, url: string, read: () => Roster) {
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
