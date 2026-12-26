/** Exercise the production composer, including React's scrollHeight effect, without sending. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ChromiumBrowser, findChromium, startIchor, type PageHandle } from "../phone.ts"
import { seedPhoneDb } from "../phone-data.ts"
import { writingIssues } from "../phone-interactions.ts"

const chrome = findChromium()
if (!chrome) {
  console.log("Skipped phone writing checks because Chromium is not installed.")
  process.exit(0)
}

async function check(page: PageHandle, width: number, height: number) {
  await page.setViewport(width, height, "dark")
  await page.waitFor(`innerWidth === ${width} && navigator.maxTouchPoints > 0 && document.querySelector(".write textarea")`, "touch composer")
  async function type(text: string) {
    await page.eval(`(() => {
      const t = document.querySelector(".write textarea")
      t.focus()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(t, ${JSON.stringify(text)})
      t.dispatchEvent(new Event("input", { bubbles: true }))
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))
    })()`)
    const result = await page.eval<{ value: string; size: number; font: number; content: number }>(`(() => {
      const t = document.activeElement
      return { value: t.value, size: t.getBoundingClientRect().height, font: parseFloat(getComputedStyle(t).fontSize), content: t.scrollHeight }
    })()`)
    assert.equal(result.value, text)
    assert.equal(result.font, 16)
    return result
  }
  const issues = () => page.eval<string[]>(`(${writingIssues.toString()})()`)
  const first = await type("One line")
  assert.equal(first.size, 44)
  assert.deepEqual(await issues(), [])
  await page.eval('document.activeElement.style.padding = "7px 6px"')
  const planted = await issues()
  assert.equal(planted.length, 1)
  assert.match(planted[0]!, /^Write line center 18\.6px, field center 22\.0px$/)
  await page.eval('document.activeElement.style.removeProperty("padding")')
  const two = await type("First\nSecond")
  assert.ok(two.size > first.size && two.size < height * .34)
  assert.deepEqual(await issues(), [])
  const wrapped = await type("Words that wrap on the phone. ".repeat(30))
  assert.ok(Math.abs(wrapped.size - height * .34) <= 1 && wrapped.content > wrapped.size)
  assert.deepEqual(await issues(), [])
  const last = await type("Back")
  assert.equal(last.size, 44)
  assert.deepEqual(await issues(), [])
  await type("")
  console.log(`${width}px touch, ${first.font}px text, heights ${first.size} → ${two.size} → ${wrapped.size} → ${last.size}px. Planted: ${planted[0]}`)
}

const tmp = mkdtempSync(join(tmpdir(), "ichor-phone-writing-"))
try {
  const ichorHome = join(tmp, "ichor"), homeDir = join(tmp, "home")
  mkdirSync(homeDir)
  const seeded = seedPhoneDb(ichorHome, "much")
  const server = await startIchor({ ichorHome, homeDir, seeded })
  try {
    const browser = await ChromiumBrowser.launch(chrome, tmp)
    try {
      const page = await browser.newPage()
      await page.setCookie("ichor", seeded.ownerToken, server.url)
      await page.setViewport(360, 640, "dark")
      await page.navigate(`${server.url}/#w/${seeded.placeholders.workspace}/chat`)
      await check(page, 360, 640)
      await check(page, 390, 664)
      await page.close()
    } finally { await browser.close() }
  } finally { await server.stop() }
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
}
