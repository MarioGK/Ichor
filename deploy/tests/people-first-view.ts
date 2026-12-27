/** ICHOR_REQUIRE_WEBKIT=1 bun deploy/tests/people-first-view.ts [viewport-png-directory] */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"
import { findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import { enter, made } from "../settings-kit.ts"
import { AUDIT, size } from "../settings-shots.ts"

const route = "w/ember/setup/people"
const sizes = [[360, 740], [390, 844], [1440, 900]] as const

// Copy the settings defaults into a separate store. No invitations or edits to the suite's made roster.
function fixture() {
  const owner = made.user!.find(u => u.id === "owner")!
  const rafael = { id: "rafael", role: "member", name: "Rafael", email: "rafael@example.invalid", at: 1 }
  const project = { ...made.project!.find(p => p.id === "cinder"), id: "ember", name: "Ember",
    members: [rafael.id], owners: [rafael.id] }
  const email = "o@example.invalid"
  return startIchor({
    docs: [
      { kind: "project", id: project.id, doc: project },
      ...[owner, rafael].map(doc => ({ kind: "user", id: doc.id, doc })),
      ...made.settings!.map(doc => ({ kind: "settings", id: doc.id, doc })),
    ],
    env: { ICHOR_TEST: "1", ICHOR_OWNER: email },
    beforeStart(_, ts) {
      ts.seedSession({ token: owner.id, user: owner.id, email, until: Date.now() + 3_600_000 })
    },
  })
}

// Take a single layout sample. Never bring the target into view as part of finding it.
const geometry = `(() => {
  const faults = [], rects = {}, scroll = { window: [scrollX, scrollY], visual: [visualViewport.offsetLeft, visualViewport.offsetTop] }
  const box = e => {
    const {left, top, right, bottom, width, height} = e.getBoundingClientRect()
    return {left, top, right, bottom, width, height}
  }
  const visible = e => getComputedStyle(e).visibility === "visible" && +getComputedStyle(e).opacity > 0
  const nav = [...document.querySelectorAll(".tabbar")].find(e => {
    const r = box(e)
    return visible(e) && r.width && r.height && r.top > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth
  })
  const barTop = nav ? box(nav).top : innerHeight
  if (nav) rects.nav = box(nav)
  if (innerWidth < 1000 && !nav) faults.push("missing visible bottom navigation")
  const rows = [...document.querySelectorAll(".st-main [data-person]")]
  const [first, second] = rows
  if (first) rects.permanent = box(first)
  if (second) rects.rafael = box(second)
  if (rows.length !== 2 || !first.matches('[data-person="owner"][data-global-owner="true"][data-protected="true"]')
      || first.querySelector(".people-role-group") || !second.matches('[data-person="rafael"][data-role="owner"]')
      || box(first).bottom > box(second).top) faults.push("expected permanent owner then Rafael")
  const group = second?.querySelector('.people-role-group[role="group"][aria-label="Role for Rafael"]')
  if (group?.querySelectorAll("button").length !== 2) faults.push("expected two choices")
  function measure(name, e) {
    if (!e) { faults.push("missing " + name); return }
    const r = rects[name] = box(e)
    if (r.bottom > barTop) faults.push(name + " bottom " + r.bottom + " below boundary " + barTop)
    if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) faults.push(name + " outside viewport")
    if (r.height < 44 || r.width < 44 || !visible(e)) faults.push(name + " hidden or smaller than 44px")
    for (let p = e.parentElement, i = 0; p; p = p.parentElement, i++) {
      const s = getComputedStyle(p), b = box(p), x = b.left + p.clientLeft, y = b.top + p.clientTop
      const key = i + ":" + (p.className || p.tagName)
      scroll[key] = [p.scrollLeft, p.scrollTop]
      if (p.scrollLeft || p.scrollTop) faults.push(name + " scrolled in " + key)
      if (!visible(p) || (s.overflowX !== "visible" && (r.left < x - .5 || r.right > x + p.clientWidth + .5))
        || (s.overflowY !== "visible" && (r.top < y - .5 || r.bottom > y + p.clientHeight + .5)))
        faults.push(name + " clipped by " + key)
    }
    for (const f of [.15, .5, .85]) for (const g of [.2, .5, .8]) {
      if (!e.contains(document.elementFromPoint(r.left + f*r.width, r.top + g*r.height))) {
        faults.push(name + " covered at " + f + "," + g)
        return
      }
    }
  }
  if (scrollX || scrollY || visualViewport.offsetTop || visualViewport.offsetLeft) faults.push("viewport scrolled")
  measure("group", group)
  for (const role of ["Member", "Owner"]) {
    const button = group?.querySelector('button[data-role-option="' + role.toLowerCase() + '"]')
    measure(role, button)
    if (!button || button.disabled || button.innerText.trim() !== role ||
        button.getAttribute("aria-pressed") !== String(role === "Owner")) faults.push("wrong " + role + " choice")
  }
  return {width: innerWidth, height: innerHeight, scroll, rects, barTop, faults}
})()`

const details = 'document.querySelector(".people-guide details")'
const summary = details + '?.querySelector(":scope > summary")'

async function inspect(page: Page | PageHandle, width: number, height: number, out?: string) {
  const wk = "engine" in page
  const label = `${wk ? page.engine : "chromium"}-${width}x${height}`
  const wait = (expr: string, what: string) => wk ? page.waitFor(expr, what) : page.waitFor(expr, { label: what, timeout: 25_000 })
  let loadingError: unknown
  try {
    await wait(`!!document.querySelector('.st-main [data-person="rafael"]')`, "Rafael roster")
    // WebKit's eval does not await promises. Poll a flag after layout, fonts and the entry transition.
    await page.eval(`void (() => {
      document.body.offsetHeight
      document.fonts.ready.then(() => {
        for (const a of document.getAnimations()) try { a.finish() } catch {}
        requestAnimationFrame(() => requestAnimationFrame(() => window.peopleReady = true))
      })
    })()`)
    await wait("window.peopleReady", "fonts and layout")
  } catch (error) { loadingError = error }
  if (out) {
    const path = join(out, label + ".png")
    if (wk) writeFileSync(path, await page.picture!())
    else await page.shot(path)
  }
  const sample = await page.eval<{ width: number; height: number; faults: string[] }>(geometry)
  console.log(label, JSON.stringify(sample))
  if (loadingError) throw loadingError
  if (sample.width !== width || sample.height !== height) sample.faults.push("wrong viewport")
  if (sample.faults.length) throw new Error(sample.faults.join(", "))

  const guide = await page.eval<string>(`[...document.querySelectorAll(".people-guide > p")].filter(p => {
    const r = p.getBoundingClientRect(), style = getComputedStyle(p)
    return r.width && r.height && r.top >= 0 && r.bottom <= innerHeight && style.visibility === "visible" && +style.opacity > 0
  }).map(p => p.innerText).join(" ")`)
  if (![/owners?\s+answer\s+(all|every)\b[^.]*questions?/i, /sensitive/i, /approve releases/i, /manage members/i].every(re => re.test(guide)))
    throw new Error("Missing visible consequences: " + guide)
  if (!await page.eval(`${details} instanceof HTMLDetailsElement && !${details}.open && ${summary}?.innerText.trim() === "Role details"`))
    throw new Error("Expected closed native Role details")
  async function audit() {
    const bad = await page.eval<string[]>(AUDIT)
    // The rotated summary arrow extends into the guide padding. Check the outer
    // guide, its text and any clipping boxes, without counting that paint twice.
    bad.push(...await page.eval<string[]>(`[...document.querySelectorAll(".people-guide, .people-guide *, .people-row, .people-role-group")]
      .filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1)
      .filter(e => {
        if (!e.matches("details, summary") || getComputedStyle(e).overflowX !== "visible") return true
        const range = document.createRange(), box = e.getBoundingClientRect()
        range.selectNodeContents(e)
        return [...range.getClientRects()].some(r => r.width && (r.left < box.left - 1 || r.right > box.right + 1))
      })
      .map(e => (e.className || e.tagName) + " overflow: " + e.scrollWidth + " > " + e.clientWidth)`))
    if (bad.length) throw new Error(bad.join(", "))
  }
  await audit()
  for (const open of [true, false]) {
    const point = await page.eval<{ x: number; y: number }>(`(() => {
      const s = ${summary}, r = s.getBoundingClientRect(), x = r.left+r.width/2, y = r.top+r.height/2
      if (!s.contains(document.elementFromPoint(x,y))) throw Error("Role details covered")
      return {x,y}
    })()`)
    if (wk) await page.eval(`${summary}.click()`)
    else if (width < 1000) await page.tap(point)
    else {
      await page.eval(`${summary}.focus()`)
      await page.press("Enter")
    }
    await wait(`${details}.open === ${open}`, "Role details open=" + open)
    await audit()
    if (open) {
      const text = await page.eval<string>(`${details}.innerText`)
      if (![/first message/i, /chat/i, /quest/i, /member/i, /keys/i, /other (gods|projects|workspaces)/i,
        /global owner/i, /invit/i, /remov/i, /cancel/i].every(re => re.test(text)))
        throw new Error("Missing expanded explanation: " + text)
    }
  }
}

export async function peopleFirstView(out?: string) {
  const wk = findWebKit()
  if (!findChromium()) {
    const reason = "People first view needs Chromium" + (wk.bin ? "" : " and WebKit: " + wk.why)
    if (process.env.ICHOR_REQUIRE_WEBKIT) throw new Error(reason)
    console.log(reason)
    return
  }
  if (out) mkdirSync(out, { recursive: true })
  const app = await fixture()
  const failures: string[] = []
  // Keep the other viewport evidence even when the old 360px layout fails.
  async function run(engine: string, visit: (w: number, h: number) => Promise<void>) {
    for (const [w, h] of sizes) {
      try { await visit(w, h) }
      catch (error) { failures.push(`${engine} ${w}x${h}: ${error}`) }
    }
  }
  try {
    await run("chromium", (w, h) => withPage({}, async page => {
      await size(page, w)
      await enter(page, app.url, "owner", route)
      await inspect(page, w, h, out)
    }))
    if (wk.bin) {
      const browser = await WebKitBrowser.launch(wk.bin)
      try {
        await run("webkit", async (w, h) => {
          const page = await browser.newPage()
          try {
            await page.setViewport(w, h, "dark", false, w < 1000)
            await page.setCookie("ichor", "owner", app.url)
            await page.navigate(app.url + "/#" + route)
            if (w === 1440) await page.setViewport(w, h, "dark", false, false)
            await inspect(page, w, h, out)
          } finally { await page.close() }
        })
      } finally { await browser.close() }
    } else {
      console.log("People first view WebKit unavailable:", wk.why)
      if (process.env.ICHOR_REQUIRE_WEBKIT) failures.push("WebKit unavailable: " + wk.why)
    }
  } finally { await app.close() }
  if (failures.length) throw new Error(failures.join("\n"))
}

if (import.meta.main) await peopleFirstView(process.argv[2])
