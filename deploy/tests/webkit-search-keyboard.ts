/** Exercise the real inspector resize path on a fresh Search page each time. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { seedPhoneDb } from "../phone-data.ts"
import { auditPage, findWebKit, startIchor, WebKitBrowser, type RunningIchor } from "../phone.ts"

async function search(browser: WebKitBrowser, server: RunningIchor, attempt: number) {
  const page = await browser.newPage()
  try {
    await page.setCookie("ichor", server.seeded.ownerToken, server.url)
    await page.setViewport(390, 664, "dark")
    await page.navigate(`${server.url}/#w/${server.seeded.placeholders.workspace}/chat`)
    await page.waitFor('document.querySelector(".chatpane")', "chat")
    await page.eval('location.hash = "#menu"')
    await page.waitFor('document.querySelector(".sr-trigger")', "menu")
    await page.clearErrors()
    await page.eval('document.querySelector(".sr-trigger").click()')
    await page.waitFor('document.querySelector(".sr-input")', "Search")
    await page.eval(`(() => {
      const input = document.querySelector(".sr-input");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "phone");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await page.waitFor('document.querySelector(".sr-hit")', "Search results")
    const audit = () => auditPage(page, {
      pageName: "search", context: "390x664 dark", width: 390, height: 664, theme: "dark",
      checkKeyboard: true, testVisualViewport: true,
    })
    const faults = await audit()
    const sizes = await page.eval(`[innerWidth, innerHeight, visualViewport.height,
      document.querySelector(".sr-panel").getBoundingClientRect().bottom,
      Object.hasOwn(visualViewport, "height")]`)
    console.log("WebKit Search", attempt, sizes, faults)
    assert.deepEqual(faults, [])
    assert.deepEqual(sizes, [390, 664, 664, 664, false])

    if (attempt === 3) {
      // Fit the layout viewport even when the keyboard covers its lower 300px.
      await page.eval(`document.querySelector(".sr-panel").style.cssText =
        "height:100dvh !important;max-height:100dvh !important"`)
      const covered = await audit()
      console.log("Covered Search", covered)
      assert.equal(covered.length, 1)
      assert.equal(covered[0]?.kind, "keyboard")
      assert.match(covered[0]!.detail, /Search above the keyboard.*664,364,664/)
    }
  } finally {
    await page.close()
  }
}

const webkit = findWebKit()
if (!webkit.bin) {
  if (process.argv.includes("--require-webkit")) throw new Error(webkit.why)
  console.log("WebKit Search not proven:", webkit.why)
} else {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-webkit-search-"))
  try {
    const homeDir = join(tmp, "home")
    const ichorHome = join(tmp, "ichor")
    mkdirSync(homeDir)
    const server = await startIchor({ homeDir, ichorHome, seeded: seedPhoneDb(ichorHome, "much") })
    try {
      const browser = await WebKitBrowser.launch(webkit.bin)
      try {
        for (let attempt = 1; attempt <= 3; attempt++) await search(browser, server, attempt)
      } finally {
        await browser.close()
      }
    } finally {
      await server.stop()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
