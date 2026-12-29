/** Settings keeps frequent controls visible and puts other preferences behind a disclosure. */
import { findChromium, withPage } from "../page-kit.ts"
import { enter, start, stored } from "../settings-kit.ts"
import { size } from "../settings-shots.ts"

if (!findChromium()) {
  console.log("Settings priority skipped (no Chromium found).")
  process.exit(0)
}

const ichor = await start()
const primary = ".st-group[data-open] > ul"
const teach = primary + ' a[href="#settings/teach"]'
const folderLink = primary + ' a[href="#settings/folder"]'
const skillsLink = primary + ' a[href="#settings/skills"]'
const schedulesLink = primary + ' a[href="#settings/schedules"]'
const advanced = ".st-group[data-open] .st-more"
const effects = advanced + ' a[href="#settings/look"]'
const tag = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const captureSocket = `(() => {
  const sockets = []
  const Original = window.WebSocket
  window.WebSocket = class extends Original {
    constructor(...args) {
      super(...args)
      sockets.push(this)
    }
  }
  const emit = payload => {
    const data = JSON.stringify(payload)
    for (const ws of sockets) {
      if (ws.readyState !== 1) continue
      ws.dispatchEvent(new MessageEvent("message", { data }))
    }
  }
  window.__emit = emit
  window.__emitHome = home => emit({ home })
  window.__emitSkillsWaiting = skillsWaiting => emit({ skillsWaiting })
  window.__emitDoc = (kind, doc) => emit({ kind, doc })
  window.__emitGone = (kind, id) => emit({ kind, gone: id })
})()`

try {
  for (const width of [360, 390, 1440]) await withPage({}, async page => {
    await size(page, width)
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: captureSocket })
    await enter(page, ichor.url, "owner", "settings")
    await page.waitFor(`!!${tag(teach)}?.getClientRects().length`, { label: "Teach models in primary settings" })
    // Teach and the other primary links render together. A missing folder is a placement failure.
    if (!await page.eval<boolean>(`!!${tag(folderLink)}?.getClientRects().length`)) {
      throw new Error(`God’s folder must be visible in primary settings at ${width}px.`)
    }
    if (!await page.eval<boolean>(`!!${tag(skillsLink)}?.getClientRects().length && !!${tag(schedulesLink)}?.getClientRects().length`)) {
      throw new Error(`Skills and Schedules must be visible in primary settings at ${width}px.`)
    }
    await page.waitFor(`!${tag(advanced)}.open`, { label: "Effects folded" })
    const primaryOrder = await page.eval<string[]>(`[...document.querySelectorAll(${JSON.stringify(primary + " a")})].map(a => a.getAttribute("href"))`)
    const expectedPrimary = ["#settings/you", "#settings/teach", "#settings/notifications", "#settings/servers", "#settings/folder", "#settings/skills", "#settings/schedules"]
    if (expectedPrimary.some(href => !primaryOrder.includes(href))) {
      throw new Error(`Missing expected primary settings at ${width}px: ${primaryOrder.join(", ")}`)
    }
    const folderIdx = primaryOrder.indexOf("#settings/folder")
    if (primaryOrder[folderIdx + 1] !== "#settings/skills" || primaryOrder[folderIdx + 2] !== "#settings/schedules") {
      throw new Error(`Skills and Schedules must follow God’s folder immediately at ${width}px: ${primaryOrder.join(", ")}`)
    }
    const metrics = await page.eval<boolean>(`(() => {
      const links = [...document.querySelectorAll(${JSON.stringify(primary + " a")})]
      const disclosure = ${tag(advanced + " > summary")}
      return document.documentElement.scrollWidth === innerWidth &&
        [...links, disclosure].every(el => el.getBoundingClientRect().height >= 44) &&
        links.every(link => link.querySelector("small")?.textContent.trim())
    })()`)
    if (!metrics) throw new Error(`Settings summaries and tap targets must fit at ${width}px.`)

    const summary = (sel = folderLink) => `(${tag(sel + " small")}?.textContent?.trim() ?? "")`
    const mark = (sel: string) => `(${tag(sel + " .st-tab-mark")}?.textContent?.trim() ?? "")`
    const markTone = (sel: string) => `(${tag(sel + " .st-tab-mark")}?.getAttribute("data-tone") ?? "")`
    const markLabel = (sel: string) => `(${tag(sel + " .st-tab-mark")}?.getAttribute("aria-label") ?? "")`

    await page.eval(`window.__emitHome({ state: "ok", pending: 2, failed: [] })`)
    await page.waitFor(`${summary()}.includes("2 waiting") && !${summary()}.includes("offline")`, { label: "Online waiting summary" })
    await page.eval(`window.__emitHome({ state: "offline", pending: 0, failed: [] })`)
    await page.waitFor(`${summary()}.includes("Shared offline") && !${summary()}.includes("waiting")`, { label: "Offline summary" })
    await page.eval(`window.__emitHome({ state: "offline", pending: 3, failed: [] })`)
    await page.waitFor(`${summary()}.includes("Shared offline") && ${summary()}.includes("3 waiting")`, { label: "Offline with pending summary" })

    await page.eval(`window.__emitSkillsWaiting(2)`)
    await page.waitFor(`${summary(skillsLink)}.includes("2 waiting") && ${mark(skillsLink)} === "2" && ${markTone(skillsLink)} === "you" && ${markLabel(skillsLink)} === "2 proposals waiting"`, { label: "Skills proposal badge" })

    const now = Date.now()
    await page.eval(`window.__emitDoc("schedule", ${JSON.stringify({ id: "memory", on: true, tz: "America/Sao_Paulo", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" }, from: now - 86_400_000, places: { harbor: { waits: true } } })})`)
    await page.waitFor(`${summary(schedulesLink)} === "Waiting" && ${mark(schedulesLink)} === "Waiting" && ${markTone(schedulesLink)} === "you" && ${markLabel(schedulesLink)} === "Schedule waiting for workspace"`, { label: "Schedule workspace wait state" })

    await page.eval(`window.__emitDoc("routine", ${JSON.stringify({ id: "r-retry", project: "harbor", kind: "improve", state: "interrupted", manual: true, at: now - 120_000, ended: now - 60_000, retryAt: now + 300_000 })})`)
    await page.waitFor(`${summary(schedulesLink)} === "Waiting" && ${mark(schedulesLink)} === "Waiting" && ${markTone(schedulesLink)} === "quiet" && ${markLabel(schedulesLink)} === "Schedule waiting to retry"`, { label: "Schedule retry beats workspace wait" })

    await page.eval(`window.__emitDoc("routine", ${JSON.stringify({ id: "r-fail", project: "harbor", kind: "threads", state: "failed", manual: true, at: now - 30_000, ended: now - 10_000, why: "boom" })})`)
    await page.waitFor(`${summary(schedulesLink)} === "Failed" && ${mark(schedulesLink)} === "Failed" && ${markTone(schedulesLink)} === "bad" && ${markLabel(schedulesLink)} === "Schedule failed"`, { label: "Schedule failure beats retry and workspace wait" })

    if (process.env.ICHOR_SHOTS === "1") await page.shot(`/tmp/ichor-settings-priority-${width}.png`)

    const select = async (selector: string) => {
      if (width >= 1000) return page.eval(`${tag(selector)}.click()`)
      const point = await page.eval<{ x: number; y: number }>(`(() => {
        const el = ${tag(selector)}
        el.scrollIntoView({ block: "nearest" })
        const b = el.getBoundingClientRect()
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
      })()`)
      await page.tap(point)
    }

    await select(skillsLink)
    await page.waitFor(`!!document.querySelector('[data-tab=skills] [data-setting=library] input[type=search], [data-tab=skills] a[href="#settings/folder/home"]') &&
      !document.querySelector('[data-tab=skills] a[href="#skills"]')`, { label: "Skills opens its inventory or setup in place" })

    await page.eval('location.hash = "settings"')
    await page.waitFor(`!!${tag(schedulesLink)}`, { label: "Back to settings list before opening Schedules" })
    await select(schedulesLink)
    await page.waitFor(`!!document.querySelector("[data-tab=schedules] .sched-page[data-embedded] .sched-card") &&
      !document.querySelector('[data-tab=schedules] a[href="#schedules"]')`, { label: "Schedules opens its controls in place" })
    await page.waitFor(`document.querySelector("[data-tab=schedules] .st-note[data-bad]")?.textContent?.includes("Schedule failed.")`, { label: "Schedules shows its failure" })
    await page.waitFor(`document.querySelector(".sched-wait-line")?.innerText.includes("Harbor: waits.")`, { label: "A wait without details is still visible" })

    await page.eval(`window.__emitSkillsWaiting(0)`)
    await page.eval(`window.__emitGone("routine", "r-fail")`)
    await page.eval(`window.__emitGone("routine", "r-retry")`)
    await page.eval(`window.__emitDoc("schedule", ${JSON.stringify({ id: "memory", on: true, tz: "America/Sao_Paulo", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "03:00" }, from: now - 86_400_000, places: {} })})`)
    await page.eval('location.hash = "settings"')
    await page.waitFor(`!!${tag(skillsLink)} && ${summary(skillsLink)} === "No proposals waiting" && !${tag(skillsLink + " .st-tab-mark")}`, { label: "Skills count clears reactively" })
    await page.waitFor(`${summary(schedulesLink)} === "On Schedules" && !${tag(schedulesLink + " .st-tab-mark")}`, { label: "Schedules attention clears reactively" })

    await select(folderLink)
    await page.waitFor('document.querySelector("[data-tab=folder] .st-note")?.textContent?.includes("Shared repository offline. 3 changes waiting.")', { label: "Folder tab offline pending note" })
    await page.eval(`window.__emitHome({ state: "ok", pending: 2, failed: [] })`)
    await page.waitFor('document.querySelector("[data-tab=folder] .st-note")?.textContent?.trim() === "2 changes waiting."', { label: "Folder tab online waiting note" })
    await page.eval('location.hash = "settings"')
    await page.waitFor(`!!${tag(advanced + " > summary")}`, { label: "Back to settings list" })

    await select(advanced + " > summary")
    await page.waitFor(`!!${tag(effects)}.getClientRects().length`, { label: "Effects available in More settings" })
    await select(effects)
    await page.waitFor('!!document.querySelector("[data-tab=look] [data-setting=strength]")', { label: "Opened Look and sound" })

    await page.eval('location.hash = "settings"')
    const search = tag(".st-search input")
    await page.waitFor(`!!${search}`, { label: "Settings search" })
    const clearSearch = async () => {
      await page.eval(`(() => {
        const el = ${search}
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "")
        el.dispatchEvent(new Event("input", { bubbles: true }))
        el.focus()
      })()`)
    }
    for (const query of ["folder", "local files", "shared library", "instructions"]) {
      await clearSearch()
      await page.keys(query)
      await page.waitFor('!!document.querySelector(\'.st-hits a[href^="#settings/folder"]\')', { label: `Search finds God’s folder for "${query}"` })
    }
    for (const query of ["skills", "proposals", "worker copies", "MCP"]) {
      await clearSearch()
      await page.keys(query)
      await page.waitFor('!!document.querySelector(\'.st-hits a[href^="#settings/skills"]\')', { label: `Search finds Skills for "${query}"` })
    }
    for (const query of ["schedules", "routines", "recurring wishes", "nightly care"]) {
      await clearSearch()
      await page.keys(query)
      await page.waitFor('!!document.querySelector(\'.st-hits a[href^="#settings/schedules"]\')', { label: `Search finds Schedules for "${query}"` })
    }
    await clearSearch()
    await page.keys("strength of effects")
    await page.waitFor('!!document.querySelector(\'.st-hits a[href="#settings/look/strength"]\')', { label: "Search can find folded settings" })
    await page.press("Enter")
    await page.waitFor('!!document.querySelector("[data-tab=look] [data-setting=strength][data-marked]")', { label: "Search opens and marks the selected setting" })

    await page.eval(`location.hash = ${JSON.stringify(width < 1000 ? "menu" : "")}`)
    await page.waitFor('!!document.querySelector(\'nav.mn-rail [data-nav="settings"]\')', { label: "Owner menu rendered" })
    const hasFolderShortcut = await page.eval<boolean>('!!document.querySelector(\'nav.mn-rail [data-nav^="folder/"]\')')
    if (hasFolderShortcut) throw new Error(`God’s folder menu shortcut must be removed at ${width}px.`)
    console.log(`${width}px Settings promotes God’s folder with reactive waiting/offline summaries, search, Teach/More settings, and no folder menu shortcut.`)
  })

  await withPage({}, async page => {
    await size(page, 390)
    await enter(page, ichor.url, "mem", "settings")
    await page.waitFor('!!document.querySelector(".st-search input")', { label: "Member settings rendered" })
    const seesRestricted = await page.eval<boolean>('!!document.querySelector(\'a[href="#settings/folder"], a[href="#settings/skills"], a[href="#settings/schedules"]\')')
    if (seesRestricted) throw new Error("Non-owner must not see God’s folder, Skills or Schedules in Settings.")
    for (const query of ["folder", "proposals", "schedules", "nightly care"]) {
      await page.eval(`(() => {
        const el = ${tag(".st-search input")}
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "")
        el.dispatchEvent(new Event("input", { bubbles: true }))
        el.focus()
      })()`)
      await page.keys(query)
      const hitsRestricted = await page.eval<boolean>('!!document.querySelector(\'.st-hits a[href^="#settings/folder"], .st-hits a[href^="#settings/skills"], .st-hits a[href^="#settings/schedules"]\')')
      if (hitsRestricted) throw new Error(`Non-owner must not find restricted owner destinations through search for "${query}".`)
    }
    console.log("Non-owner cannot see or search God’s folder, Skills or Schedules in Settings.")

    await page.eval('location.hash = "settings/you"')
    const account = `${tag(".st-main [data-setting=account] .st-grow")}?.innerText`
    const member = `${account}?.includes("Member") && !${account}?.includes("Owner")`
    await page.waitFor(member, { label: "Member account" })
    const harbor = stored(ichor.home, "project", "harbor")
    ichor.ts.seed("project", { ...harbor, owners: ["mem"], peopleRev: 1 })
    await page.waitFor(`${account}?.includes("Project Owner · Harbor") && !${account}?.includes("Global owner")`,
      { label: "Signed in as lists a promotion in Harbor only" })
    ichor.ts.seed("project", { ...harbor, owners: [], peopleRev: 2 })
    await page.waitFor(member, { label: "Demotion clears the project name and Owner label" })
    console.log("The account follows project promotion and demotion without reloading.")
  })
} finally {
  await ichor.close()
}
