/** The normal folder route edits one real local Git repository per God. */
import { strict as assert } from "node:assert"
import { join } from "node:path"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("God files browser check skipped (no Chromium found).")
  process.exit(0)
}

const other = { ...project, id: "second-files-god", name: "Second God" }
const app = await startIchor({
  docs: [project, other].map(doc => ({ kind: "project", id: doc.id, doc })),
})
const route = (id: string) => `folder/local/${id}`
const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const open = '[data-file="notes/releases/next.md"]'
const edit = ".god-files textarea"
const field = query(edit)
const save = ".god-file-save"
const path = "notes/releases/next.md"
const first = "# Next release\nCheck the mobile layout."
const second = "A second editor saved this version."
const draft = "The owner kept this draft."
const press = async (page: Page, selector: string, touch: boolean) => {
  const element = query(selector)
  await page.waitFor(`${element}?.getClientRects().length && !${element}.disabled`, { label: selector })
  if (!touch) {
    await page.eval(`${element}.focus()`)
    await page.press("Enter")
    return
  }
  const position = await page.eval<{ x: number; y: number; height: number; hit: boolean }>(`(() => {
    const control = ${element}
    control.scrollIntoView({ block: "center", inline: "nearest" })
    const box = control.getBoundingClientRect()
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    return { x, y, height: box.height, hit: control.contains(document.elementFromPoint(x, y)) }
  })()`)
  assert.ok(position.hit && position.height >= 44, `${selector} must be tappable and at least 44 px tall`)
  await page.tap([position.x, position.y])
}
const write = async (page: Page, selector: string, value: string) => {
  await page.eval(`${query(selector)}.focus(); ${query(selector)}.select()`)
  await page.cdp("Input.insertText", { text: value })
  await page.waitFor(`${query(selector)}.value === ${JSON.stringify(value)}`, { label: "Text entered" })
}
const selectGod = async (page: Page, id: string) => {
  await page.eval(`(() => {
    const select = document.querySelector(".god-files-head select")
    select.value = ${JSON.stringify(id)}
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })()`)
  await page.waitFor(`decodeURIComponent(location.pathname + location.hash).endsWith(${JSON.stringify("/" + route(id))})
    || location.hash === ${JSON.stringify("#" + route(id))}`, { label: "Selected God route" })
}
const showFile = async (page: Page, touch: boolean) => {
  const branch = ".god-file-tree > li > details"
  await page.waitFor(`${query(branch)}?.getClientRects().length`, { label: "Nested folders" })
  for (const selector of [branch, `${branch} .god-file-tree details`]) {
    if (!await page.eval(`${query(selector)}?.open`)) await press(page, `${selector} > summary`, touch)
  }
  await press(page, open, touch)
  await page.waitFor(`!!${field}`, { label: "File editor" })
}

function git(id: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", join(app.home, "gods", id), ...args], { stderr: "pipe", stdout: "pipe" })
  assert.equal(result.exitCode, 0, result.stderr.toString())
  return result.stdout.toString()
}

try {
  await withPage({ chromeBin, viewport: "phone" }, async page => {
    await page.setViewport({ width: 360, height: 640, mobile: true, touch: true })
    await app.signIn(page, route(project.id))
    await press(page, ".god-files-list-head button", true)
    await write(page, ".god-file-new input", path)
    await press(page, ".god-file-new button", true)
    await page.waitFor(`!!${field}`, { label: "New file draft" })
    await write(page, edit, first)
    await press(page, save, true)
    await page.waitFor(`${query(".god-file-saved")}?.innerText.startsWith("Saved in ")`, { label: "Save acknowledgement" })
    assert.equal(git(project.id, "ls-tree", "-r", "--name-only", "HEAD").trim(), path)
    assert.equal(git(project.id, "show", `HEAD:${path}`), first)
    assert.equal(git(project.id, "remote"), "")

    for (const width of [360, 390, 1440]) {
      const touch = width < 900
      await page.setViewport({ width, height: width === 360 ? 640 : 844, mobile: touch, touch })
      const layout = await page.eval<{ font: number; buttonHeight: number; overflow: number }>(`(() => {
        const editor = ${field}
        const button = ${query(save)}
        return {
          font: parseFloat(getComputedStyle(editor).fontSize),
          buttonHeight: button.offsetHeight,
          overflow: document.documentElement.scrollWidth - innerWidth,
        }
      })()`)
      assert.ok(layout.font >= 16 && layout.buttonHeight >= 44 && layout.overflow <= 0,
        `Editor must fit and keep phone targets at ${width}px. Got ${JSON.stringify(layout)}.`)
      await press(page, ".god-file-history summary", touch)
      await page.waitFor(`!!${query(".god-file-history li")}`, { label: "Git commit in history" })
      await press(page, ".god-file-history li button", touch)
      await page.waitFor(`${query(".god-file-version pre")}?.textContent === ${JSON.stringify(first)}`, { label: "Saved file version" })
      await press(page, ".god-file-history summary", touch)
      console.log(`God files at ${width}px fit with 16px text, a 44px Save control, and viewable Git history.`)
    }

    await write(page, edit, draft)
    await selectGod(page, other.id)
    await page.waitFor(`!!${query(".god-files-browser .gk-empty")}`, { label: "The second God has an independently loaded file list" })
    assert.equal(await page.eval(`!!${query(open)}`), false, "The other God cannot see the file")
    assert.equal(git(other.id, "remote"), "")
    await press(page, ".god-file-instructions", false)
    await page.waitFor(`${field}?.value === "" && document.querySelector(".god-file-editor-head h2").innerText === "INSTRUCTIONS.md"`, { label: "New instructions draft" })
    await press(page, ".god-file-discard", false)
    await page.waitFor(`!!${query(".god-file-instructions")} && !${field}`, { label: "Unwritten draft dismissed without a commit" })
    await selectGod(page, project.id)
    await page.waitFor(`${field}?.value === ${JSON.stringify(draft)}`, { label: "Draft survives switching Gods" })

    await withPage({ chromeBin }, async concurrent => {
      await app.signIn(concurrent, route(project.id))
      await showFile(concurrent, false)
      await write(concurrent, edit, second)
      await press(concurrent, save, false)
      await concurrent.waitFor(`${query(".god-file-saved")}?.innerText.startsWith("Saved in ")`, { label: "Second editor committed" })
    })
    await press(page, save, false)
    await page.waitFor(`${query(".god-files [role=alert]")}?.innerText.includes("changed")`, { label: "Stale save refused" })
    assert.equal(await page.eval(`${field}.value`), draft)
    assert.equal(git(project.id, "show", `HEAD:${path}`), second)

    const compare = '[role="alert"] + .gk-field + button'
    await press(page, compare, false)
    await page.waitFor(`${query(".god-file-version pre")}?.textContent === ${JSON.stringify(second)}`, { label: "Newest saved text in conflict review" })
    console.log("Nested path committed in the selected God’s Git repository. The other God stayed separate, and a conflicting save preserved both the current commit and the unsaved draft.")
  })
} finally {
  await app.close()
}
