import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ChromiumBrowser, findChromium, type PageHandle, REPO } from "../phone.ts"
import { shareIssues } from "../phone-share.ts"

const css = ["design/tokens.css", "style.css", "game/kit.css", "game/gate.css"]
  .map(file => readFileSync(join(REPO, "src/web", file), "utf8")).join("\n")
const note = `Shared mobile reading note
Check how shared content looks on a 360px and 390px phone screen.
https://example.invalid/shared-article`

function fixture(long: boolean) {
  const rows = Array.from({ length: long ? 40 : 6 }, (_, i) => `
    <li><button class="gt-share-row"><span class="logo-tile" style="width:34px;height:34px"></span>
      <span class="gt-share-row-info"><b>Workspace ${i + 1} ${long ? "Example".repeat(12) : ""}</b><small>God</small></span>
      ${i === 0 ? '<span class="gk-tag">Last used</span>' : ""}
    </button></li>`).join("")
  const files = `<ul class="gt-share-files"><li class="gt-share-file">
    <span class="gt-share-icon"></span><span class="gt-share-file-info">
    <span class="gt-share-name">reading.txt</span><small class="gt-share-meta">Text · 1 KB</small></span>
  </li></ul>`
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
    <style>${css}</style><div class="gt-share-back"><div class="gt-share" role="dialog">
    <div class="gt-share-head"><h2>Share into Ichor</h2><span class="gk-tag">Draft only</span></div>
    <div class="gt-share-preview"><p class="gt-share-text">${long ? note.repeat(20) : note}</p>${long ? files : ""}</div>
    <ul class="gt-share-list">${rows}</ul>
    <div class="gt-share-foot"><button class="gk-btn" data-kind="quiet">Cancel</button></div>
    </div></div>`
}

async function check(page: PageHandle, width: number, height: number, long: boolean) {
  await page.setViewport(width, height, "dark", width === 390)
  const audit = () => page.eval<string[]>(`(${shareIssues.toString()})()`)
  await page.eval(`document.open(); document.write(${JSON.stringify(fixture(long))}); document.close()`)
  await page.waitFor(`innerWidth === ${width} && navigator.maxTouchPoints > 0`, "touch viewport")
  const state = await page.eval(`(() => {
    const preview = document.querySelector(".gt-share-preview")
    const list = document.querySelector(".gt-share-list")
    const cancel = document.querySelector(".gt-share-foot button").getBoundingClientRect()
    const first = list.querySelector("button")
    first.focus()
    return {
      focused: document.activeElement === first,
      target: first.offsetHeight, cancel: cancel.height, bottom: cancel.bottom,
      content: preview.scrollHeight, visible: preview.clientHeight,
      sideways: list.scrollWidth - list.clientWidth
    }
  })()`)
  console.log(`Share ${width}×${height} ${long ? "long" : "short"}`, state)
  assert.ok(state.focused && state.target >= 44 && state.cancel >= 44 && state.bottom <= height)
  assert.ok(state.sideways <= 1)
  assert.equal(state.content > state.visible + 1, long)
  assert.deepEqual(await audit(), [])

  await page.eval('document.querySelector(".gt-share-preview").style.height = "71px"')
  const compressed = await audit()
  assert.equal(compressed.length, 1)
  assert.match(compressed[0]!, /^Share preview/)
  await page.eval('document.querySelector(".gt-share-preview").style.height = ""')

  for (const side of ["top", "bottom"]) {
    if (side === "bottom") {
      const reached = await page.eval(`(() => {
        const list = document.querySelector(".gt-share-list")
        const last = list.lastElementChild.querySelector("button")
        list.scrollTop = list.scrollHeight
        last.focus()
        const preview = document.querySelector(".gt-share-preview")
        preview.scrollTop = preview.scrollHeight
        const file = preview.querySelector(".gt-share-file")?.getBoundingClientRect()
        const box = preview.getBoundingClientRect()
        return document.activeElement === last && (!${long} || (list.scrollTop > 0 && preview.scrollTop > 0 &&
          file && file.top >= box.top && file.bottom <= box.bottom))
      })()`)
      assert.ok(reached, "last workspace and attachment reachable")
      assert.deepEqual(await audit(), [])
    }
    await page.eval('document.activeElement.style.outlineOffset = "2px"')
    const clipped = await audit()
    assert.equal(clipped.length, 1)
    assert.match(clipped[0]!, new RegExp(`^Share frame.*${side}`))
    console.log(compressed[0], clipped[0])
    await page.eval('document.activeElement.style.outlineOffset = ""')
  }
  await page.eval('document.querySelector(".gt-share-back").remove()')
  assert.deepEqual(await audit(), [])
}

const chrome = findChromium()
if (!chrome) {
  console.log("Skipped phone-share checks because Chromium is unavailable.")
} else {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-phone-share-"))
  try {
    const browser = await ChromiumBrowser.launch(chrome, tmp)
    try {
      const page = await browser.newPage()
      try {
        for (const long of [false, true]) {
          await check(page, 390, 664, long)
          await check(page, 360, 640, long)
        }
      } finally {
        await page.close()
      }
    } finally {
      await browser.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
