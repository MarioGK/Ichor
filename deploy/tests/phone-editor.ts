import { strict as assert } from "node:assert"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { seedPhoneDb } from "../phone-data.ts"
import { editorIssues } from "../phone-editor.ts"
import {
  ChromiumBrowser, findChromium, hashForRoute, pageRoute, startIchor,
  type PageHandle, type RunningIchor,
} from "../phone.ts"

const audit = `(${editorIssues.toString()})()`
const draft = "A line of unsaved text.\n".repeat(100) + "Last edit"
const area = 'document.querySelector(".folder-textarea")'

async function checkDraft(page: PageHandle, state: string) {
  const result = await page.eval(`(() => {
    const field = ${area}
    const r = field.getBoundingClientRect()
    return {
      faults: ${audit}, focused: document.activeElement === field,
      retained: field.value === ${JSON.stringify(draft)} && field.selectionStart === 42 && field.selectionEnd === 51,
      scrollable: field.scrollHeight > field.clientHeight && getComputedStyle(field).overflowY === "auto",
      font: parseFloat(getComputedStyle(field).fontSize),
      bounds: [r.top, r.bottom], height: r.height
    }
  })()`)
  console.log(state, JSON.stringify(result))
  assert.deepEqual(result.faults, [])
  assert(result.focused && result.retained && result.scrollable && result.font >= 16)
  return result.height as number
}

async function checkControls(page: PageHandle) {
  const faults = await page.eval<string[]>(`(() => {
    const row = document.querySelector(".folder-editor > .orders")
    row.style.cssText = "height: 12px; overflow: hidden"
    const issues = ${audit}
    row.removeAttribute("style")
    return issues
  })()`)
  assert(faults.some(s => s.startsWith("Folder editor Cancel")), JSON.stringify(faults))
  const reached = await page.eval(`(() => {
    const form = document.querySelector(".folder-editor")
    const reason = form.querySelector("input")
    reason.focus()
    const issues = ${audit}
    const controls = [reason, ...form.querySelectorAll(":scope > .orders button")]
    return { issues, controls: controls.map(el => {
      el.scrollIntoView({block: "center"})
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return [el === reason ? "Reason" : el.textContent, r.height >= 44 && el.contains(hit)]
    }) }
  })()`)
  console.log(JSON.stringify(reached))
  assert.deepEqual(reached, { issues: [], controls: [["Reason", true], ["Save", true], ["Cancel", true]] })
}

async function checkSize(page: PageHandle, width: number, height: number) {
  const reduced = height - 300
  const resize = async (h: number) => {
    await page.setViewport(width, h, "dark", width === 390)
    await page.waitFor(`innerWidth === ${width} && innerHeight === ${h} && Math.round(visualViewport.height) === ${h}`, "phone size")
    await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
  }
  await resize(height)
  await page.eval(`(() => {
    const field = ${area}
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, ${JSON.stringify(draft)})
    field.dispatchEvent(new Event("input", { bubbles: true }))
    field.setSelectionRange(42, 51)
    visualViewport.dispatchEvent(new Event("resize"))
  })()`)
  const full = await checkDraft(page, `${width}x${height}`)
  await resize(reduced)
  const small = await checkDraft(page, `${width}x${reduced}`)
  assert(small < full)
  const planted = await page.eval<{ height: number; faults: string[] }>(`(() => {
    const field = ${area}
    // The phone editor normally distributes space with a zero flex basis and a viewport cap.
    field.style.flex = "none"
    field.style.height = "400px"
    field.style.maxHeight = "none"
    field.scrollIntoView({block: "end"})
    const result = { height: field.getBoundingClientRect().height, faults: ${audit} }
    field.style.removeProperty("height")
    field.style.removeProperty("flex")
    field.style.removeProperty("max-height")
    return result
  })()`)
  console.log(width, "planted", planted)
  assert.equal(planted.height, 400)
  assert(planted.faults.some(s => s.startsWith("Folder editor textarea clipped") && s.includes("400px")))
  await checkControls(page)
  await page.eval(`${area}.focus()`)
  await resize(height)
  assert.equal(await checkDraft(page, `${width} restored`), full)

  // Safari can move the viewport independently of layout and the page scroller.
  await page.eval(`Object.defineProperty(visualViewport, "offsetTop", { configurable: true, value: 120 })
    window.__setFakeVV(${reduced})`)
  assert.equal(await page.eval('document.querySelector(".app").clientHeight'), height,
    "panning the visual keyboard must not also shrink the editor's outer page")
  assert(await checkDraft(page, `${width} panned`) < full)
  await page.eval(`delete visualViewport.offsetTop
    window.__setFakeVV(null)`)
  assert.equal(await checkDraft(page, `${width} unpanned`), full)
}

const bin = findChromium()
if (!bin) {
  console.log("phone-editor skipped because Chromium is unavailable")
  process.exit(0)
}
const tmp = mkdtempSync(join(tmpdir(), "ichor-phone-editor-"))
let server: RunningIchor | undefined
let browser: ChromiumBrowser | undefined
try {
  const ichorHome = join(tmp, "much")
  const homeDir = join(tmp, "home")
  mkdirSync(homeDir)
  const seeded = seedPhoneDb(ichorHome, "much")
  server = await startIchor({ ichorHome, homeDir, seeded })
  browser = await ChromiumBrowser.launch(bin, tmp)
  const page = await browser.newPage()
  await page.setCookie("ichor", seeded.ownerToken, server.url)
  await page.setViewport(360, 640, "dark")
  await page.navigate(server.url + "/")
  await page.waitFor('document.querySelector(".app")', "owner shell")
  await page.eval(`location.hash = ${JSON.stringify(hashForRoute(pageRoute("folder-file")!, seeded))}`)
  await page.waitFor('document.querySelector(".folder-file-bar .go")', "Edit")
  assert.deepEqual(await page.eval(audit), [])
  await page.eval('document.querySelector(".folder-file-bar .go").click()')
  await page.waitFor(area, "folder editor textarea")
  await checkSize(page, 360, 640)
  await checkSize(page, 390, 664)
  await page.close()
} finally {
  await Promise.all([browser?.close(), server?.stop()])
  rmSync(tmp, { recursive: true, force: true })
}
