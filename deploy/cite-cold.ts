/** Each first action gets its own document, storage, module map and network cache. */
import { eq, need, seen, selectSubstring } from "./cite-helpers.ts"
import type { BrowserPage, HeadlessBrowser, IchorApp } from "./page.ts"

export async function tapCiteControl(page: BrowserPage, selector: string, dropSelection = false) {
  const { x, y } = await page.eval<{ x: number; y: number }>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    el.scrollIntoView({ block: "nearest", behavior: "instant" });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (!el.contains(document.elementFromPoint(x, y))) throw new Error("Covered control: " + el.className);
    return { x, y };
  })()`)
  if (!dropSelection) return page.touchTap(x, y)
  await page.touchStart(x, y)
  await page.eval("window.getSelection().removeAllRanges()")
  await Bun.sleep(30)
  await page.touchEnd()
}

const style = 'document.querySelectorAll("style[data-ichor-cite]").length'
const source = '.gchat-item[data-msg="m-cinder-1"] [data-cite]'
const words = "workspace stands ready"
const draft = 'JSON.parse(localStorage.getItem("cites cinder") || "[]")'

async function firstAction(page: BrowserPage, action: string) {
  if (action === "restore") {
    const cite = { key: "saved", project: "cinder", message: "m-cinder-1", where: "The God", text: words, note: "Keep this note" }
    await page.eval(`localStorage.setItem("cites cinder", JSON.stringify([${JSON.stringify(cite)}]))`)
  }
  await page.eval('location.hash = "#w/cinder/chat"')
  await page.waitFor(`document.querySelector('${source}')`, "cold chat")
  if (action === "restore") {
    await page.waitFor('document.querySelector(".cite-chip-note")?.textContent === "Keep this note"', "restored note")
    await tapCiteControl(page, ".cite-chip-body")
    await page.waitFor('document.activeElement.matches(".cite-note-input") && document.activeElement.value === "Keep this note"', "first tap edits restored note")
    return
  }

  await page.key("Shift")
  eq(await page.eval(style), 0, "idle chat and unrelated key leave citation UI unloaded")
  if (action === "offline") {
    await page.setOffline(true)
    await page.waitFor("!navigator.onLine", "offline before first selection")
    await selectSubstring(page, source, words)
    await page.key("q")
    eq(await page.eval(`${draft}[0]?.text`), words, "offline Q saves the passage")
    await page.eval('document.querySelector(".say textarea").focus()')
    await page.type("Review first")
    await page.eval('document.querySelector(".say .send").click()')
    eq(await page.eval(style), 0, "citation controls unavailable offline")
    eq(await page.eval(`${draft}.length`), 1, "hidden citation was not sent")
    eq(await page.eval('document.querySelector(".say textarea").value'), "Review first", "message retained")
    await page.setOffline(false)
    await page.waitFor('document.querySelector(".cite-chip-preview")?.textContent === "workspace stands ready"', "reconnected without another selection")
    eq(await page.eval('document.querySelectorAll(".cite-chip").length'), 1, "one recovered chip")
    eq(await page.eval('document.activeElement === document.querySelector(".say textarea")'), true, "reconnect preserved focus")
    await page.eval('document.querySelector(".cite-chip-remove").click()')
    eq(await page.eval(`${draft}.length`), 0, "recovered citation can be removed")
    return
  }
  await page.cdp("Network.emulateNetworkConditions", {
    offline: false, latency: 1200, downloadThroughput: -1, uploadThroughput: -1,
  })
  if (action === "touch") {
    const { x, y } = await page.eval<{ x: number; y: number }>(`(() => {
      const el = document.querySelector('${source}');
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + 20, y: r.top + 10 };
    })()`)
    // Chrome sends a compatibility click on release that collapses a scripted range.
    // Install the system selection once the long press has completed.
    await page.touchHold(x, y, { ms: 500 })
    await selectSubstring(page, source, words)
    await page.waitFor('document.querySelector(".hold-btn-cite")', "first touch selection")
    await tapCiteControl(page, ".hold-btn-cite")
  } else {
    // Exercise the chat's own Q handler on the same focused row.
    if (action === "q") await page.eval(`document.querySelector('${source}').closest("[data-item]").focus()`)
    await selectSubstring(page, source, words)
    // No waiting for a control before sending the shortcut.
    await page.key(action === "cancel" || action === "navigate" ? "Tab" : action === "refocus" ? "q" : action)
    eq(await page.eval(style), 0, `${action} arrived before the deferred module`)
    if (action === "navigate") {
      await page.eval('location.hash = "#w/forge/chat"')
      await page.waitFor(`${style} === 1 && document.querySelector('[data-msg="m-forge-1"]')`, "new chat after Tab")
      eq(await page.eval('!!document.querySelector(".cite-float, .cite-chip")'), false, "no control from old chat")
      return
    }
    if (action === "refocus") {
      await page.eval('document.querySelector(".say textarea").focus()')
      await page.waitFor('document.querySelector(".cite-chip")', "draft after refocus")
      eq(await page.eval('document.activeElement === document.querySelector(".say textarea")'), true, "late chip did not steal focus")
      return
    }
    if (action === "cancel") {
      await page.key("Escape")
      await page.waitFor(`${style} === 1`, "cancelled selection finished loading")
      eq(await page.eval('!!document.querySelector(".cite-float, .cite-chip")'), false, "Escape cancels pending Tab")
      return
    }
    if (action === "Tab") {
      await page.waitFor('document.activeElement.matches(".cite-float") && getComputedStyle(document.activeElement).position === "fixed"', "first Tab focuses styled Cite")
      await page.key("Enter")
    } else {
      eq(await page.eval(`${draft}[0]?.text`), words, `${action} committed while loading`)
    }
    await page.waitFor('document.activeElement.matches(".cite-note-input")', "first shortcut focuses comment")
  }
  await page.waitFor('document.querySelector(".cite-chip-preview")', "first chip")
  eq(await page.eval(`${draft}.length`), 1, "one stored passage")
  eq(await page.eval(`${draft}[0].message`), "m-cinder-1", "correct source")
  eq(await page.eval(`${draft}[0].text`), words, "exact selected words")
  eq(await page.eval('document.querySelectorAll(".cite-chip").length'), 1, "one visible chip")
  need(!await page.eval('document.body.textContent.includes("Already cited.")'), "shortcut was replayed")
}

export async function coldCitations(browser: HeadlessBrowser, app: IchorApp) {
  for (const [action, width] of [
    ["q", 1440], ["Enter", 1440], ["Tab", 1440], ["cancel", 1440],
    ["navigate", 1440], ["refocus", 1440], ["offline", 1440],
    ["touch", 360], ["touch", 390], ["restore", 360], ["link", 390],
  ] as const) {
    const page = await browser.newPage({ width, height: 844, mobile: width < 500, isolated: true })
    try {
      await page.goto(`${app.url}/open/${encodeURIComponent(app.key)}`)
      await page.waitFor('document.querySelector(".mn-scroll .mn-row")', "cold owner ready")
      eq(await page.eval(style), 0, "fresh page")
      if (action === "link") {
        await page.eval('location.hash = "#w/deep/chat"')
        const link = '.gchat-item[data-msg="m-deep-cite-folded"] .cite-card-main'
        await page.waitFor(`document.querySelector('${link}') && document.querySelectorAll('.gchat-item[data-item]').length > 24 && document.querySelector('[data-msg="m-deep-cite-long"] .cite-more') && !document.querySelector(".app > main")?.getAnimations({ subtree: true }).some(a => a.id === "ichor-view-content")`, "existing sent citation")
        await tapCiteControl(page, link)
        const lit = await seen(page, `(() => {
          const range = [...(CSS.highlights.get("ichor-cite") || [])][0];
          return range?.startContainer.parentElement.closest('[data-msg="m-deep-folded"]') ? range.toString() : "";
        })()`, "existing link lights its source")
        eq(lit, "obsidian-beacon-4242 deep inside the folded body", "exact highlighted passage")
      } else {
        await firstAction(page, action)
      }
      eq(await page.eval(style), 1, "citation stylesheet installed once")
      console.log(`Cold citation ${action} at ${width}px passed.`)
    } finally {
      await page.close()
    }
  }
}
