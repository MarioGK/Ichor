/** Settings keeps frequent controls visible and puts other preferences behind a disclosure. */
import { findChromium, withPage } from "../page-kit.ts"
import { enter, start } from "../settings-kit.ts"
import { size } from "../settings-shots.ts"

if (!findChromium()) {
  console.log("Settings priority skipped (no Chromium found).")
  process.exit(0)
}

const ichor = await start()
const primary = ".st-group[data-open] > ul"
const teach = primary + ' a[href="#settings/teach"]'
const folderLink = primary + ' a[href="#settings/folder"]'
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
  window.__emitHome = home => {
    const data = JSON.stringify({ home })
    for (const ws of sockets) {
      if (ws.readyState !== 1) continue
      ws.dispatchEvent(new MessageEvent("message", { data }))
    }
  }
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
    await page.waitFor(`!${tag(advanced)}.open`, { label: "Effects folded" })
    const primaryOrder = await page.eval<string[]>(`[...document.querySelectorAll(${JSON.stringify(primary + " a")})].map(a => a.getAttribute("href"))`)
    const expectedPrimary = ["#settings/you", "#settings/teach", "#settings/notifications", "#settings/servers", "#settings/folder"]
    if (expectedPrimary.some(href => !primaryOrder.includes(href))) {
      throw new Error(`Missing expected primary settings at ${width}px: ${primaryOrder.join(", ")}`)
    }
    const metrics = await page.eval<boolean>(`(() => {
      const links = [...document.querySelectorAll(${JSON.stringify(primary + " a")})]
      const disclosure = ${tag(advanced + " > summary")}
      return document.documentElement.scrollWidth === innerWidth &&
        [...links, disclosure].every(el => el.getBoundingClientRect().height >= 44) &&
        links.every(link => link.querySelector("small")?.textContent.trim())
    })()`)
    if (!metrics) throw new Error(`Settings summaries and tap targets must fit at ${width}px.`)
    if (process.env.ICHOR_SHOTS === "1") await page.shot(`/tmp/ichor-settings-priority-${width}.png`)

    const summary = () => `(${tag(folderLink + " small")}?.textContent?.trim() ?? "")`
    await page.eval(`window.__emitHome({ state: "ok", pending: 2, failed: [] })`)
    await page.waitFor(`${summary()}.includes("2 waiting") && !${summary()}.includes("offline")`, { label: "Online waiting summary" })
    await page.eval(`window.__emitHome({ state: "offline", pending: 0, failed: [] })`)
    await page.waitFor(`${summary()}.includes("Shared offline") && !${summary()}.includes("waiting")`, { label: "Offline summary" })
    await page.eval(`window.__emitHome({ state: "offline", pending: 3, failed: [] })`)
    await page.waitFor(`${summary()}.includes("Shared offline") && ${summary()}.includes("3 waiting")`, { label: "Offline with pending summary" })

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
    const seesFolder = await page.eval<boolean>('!!document.querySelector(\'a[href="#settings/folder"]\')')
    if (seesFolder) throw new Error("Non-owner must not see God’s folder in Settings.")
    await page.eval(`${tag(".st-search input")}.focus()`)
    await page.keys("folder")
    const hitsFolder = await page.eval<boolean>('!!document.querySelector(\'.st-hits a[href^="#settings/folder"]\')')
    if (hitsFolder) throw new Error("Non-owner must not find God’s folder through search.")
    console.log("Non-owner cannot see or search God’s folder in Settings.")
  })
} finally {
  await ichor.close()
}
