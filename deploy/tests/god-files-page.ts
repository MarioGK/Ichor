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
    for (const animation of document.getAnimations()) if (animation.effect?.getTiming().iterations === 1) animation.finish()
    control.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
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

// Use another real app tab on its own socket in the same browser.
async function secondWriter(page: Page, before: string, after: string) {
  await page.cdp("Runtime.evaluate", { expression: "window.writer = window.open(location.href); undefined", userGesture: true })
  try {
    const inWriter = (selector: string) => "writer." + query(selector)
    await page.waitFor(`!!${inWriter(".god-file-tree summary")}`, { label: "Second editor loaded" })
    for (const branch of [".god-file-tree summary", ".god-file-tree details .god-file-tree summary"]) {
      await page.waitFor(`!!${inWriter(branch)}`, { label: branch })
      await page.eval(`${inWriter(branch)}.click()`)
    }
    await page.waitFor(`!!${inWriter(open)}`, { label: "Second tab nested file" })
    await page.eval(`${inWriter(open)}.click()`)
    await page.waitFor(`${inWriter(edit)}?.value === ${JSON.stringify(before)}`, { label: "Second tab opened committed text" })
    await page.eval(`(() => {
      const el = ${inWriter(edit)}
      Object.getOwnPropertyDescriptor(writer.HTMLTextAreaElement.prototype, "value").set.call(el, ${JSON.stringify(after)})
      el.dispatchEvent(new writer.InputEvent("input", {bubbles:true}))
    })()`)
    await page.waitFor(`!${inWriter(save)}.disabled`, { label: "Second editor ready to commit" })
    await page.eval(`${inWriter(save)}.click()`)
    await page.waitFor(`${inWriter(".god-file-saved")}?.innerText.startsWith("Saved in ")`, { label: "Second editor committed" })
  } finally { await page.eval("writer?.close()") }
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
      // Let mobile viewport layout settle before using a touch coordinate from the resized page.
      await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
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
      await page.waitFor(`!${query(".god-file-history")}.open && !${query(".god-file-history li")}`, { label: "History closed before resizing" })
      console.log(`God files at ${width}px fit with 16px text, a 44px Save control, and viewable Git history.`)
    }

    await press(page, ".god-file-tab button[aria-label^=Close]", false)
    await showFile(page, false)
    await write(page, edit, draft)
    await selectGod(page, other.id)
    await page.waitFor(`!!${query(".god-files-browser .gk-empty")}`, { label: "The second God has an independently loaded file list" })
    assert.equal(await page.eval(`!!${query(open)}`), false, "The other God cannot see the file")
    assert.equal(git(other.id, "remote"), "")
    // Move on as soon as the draft is painted, before its deferred autofocus callback.
    await page.eval(`(() => {
      const ready = new MutationObserver(() => {
        const discard = document.querySelector(".god-file-discard")
        if (discard) { ready.disconnect(); discard.focus() }
      })
      ready.observe(document.querySelector(".god-files"), { childList: true, subtree: true })
    })()`)
    await press(page, ".god-file-instructions", false)
    await page.waitFor(`${field}?.value === "" && document.querySelector(".god-file-editor-head h2").innerText === "INSTRUCTIONS.md"`, { label: "New instructions draft" })
    await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
    assert.ok(await page.eval(`document.activeElement === ${query(".god-file-discard")}`), "Opening the file must not steal focus from the next control")
    await press(page, ".god-file-discard", false)
    await page.waitFor(`!!${query(".god-file-instructions")} && !${field}`, { label: "Unwritten draft dismissed without a commit" })
    await selectGod(page, project.id)
    await page.waitFor(`${field}?.value === ${JSON.stringify(draft)}`, { label: "Draft survives switching Gods" })

    await secondWriter(page, first, second)
    await press(page, save, false)
    await page.waitFor(`${query(".god-files [role=alert]")}?.innerText.includes("changed")`, { label: "Stale save refused" })
    assert.equal(await page.eval(`${field}.value`), draft)
    assert.equal(git(project.id, "show", `HEAD:${path}`), second)

    const compare = ".god-file-compare"
    await press(page, compare, false)
    await page.waitFor(`${query(".god-file-version pre")}?.textContent === ${JSON.stringify(second)}`, { label: "Newest saved text in conflict review" })
    assert.equal(await page.eval(`${query(save)}.disabled`), true, "Conflicting Save remains disabled until review")
    if (process.env.SHOTS && process.argv.includes("--capture")) await page.shot(join(process.env.SHOTS, "after-1440-conflict.png"))
    const keep = '.god-file-conflict .god-file-actions button:first-child'
    await press(page, keep, false)
    assert.equal(await page.eval(`${query(save)}.disabled`), true, "Keeping a conflicting draft requires confirmation")
    await press(page, keep, false)
    await page.waitFor(`!${query(save)}.disabled && !${query(".god-file-conflict")}`, { label: "Confirmed draft ready for review" })
    assert.equal(git(project.id, "show", `HEAD:${path}`), second, "Review cannot write to Git")
    await press(page, save, false)
    await page.waitFor(`${query(".god-file-saved")}?.innerText.startsWith("Saved in ")`, { label: "Reviewed version saved" })
    assert.equal(git(project.id, "show", `HEAD:${path}`), draft)
    await press(page, ".god-file-history summary", false)
    await press(page, ".god-file-history li:nth-child(2) button", false)
    await press(page, ".god-file-history .god-file-version button", false)
    await page.waitFor(`${field}.value === ${JSON.stringify(second)}`, { label: "Earlier commit loaded as a draft" })
    assert.equal(git(project.id, "show", `HEAD:${path}`), draft, "Using a past version must leave Git untouched")
    await press(page, '.god-file-position button[aria-label="Undo"]', false)
    await page.waitFor(`${field}.value === ${JSON.stringify(draft)}`, { label: "Undo history import" })
    console.log("Conflict resolution waited for confirmation and a separate save. Restoring an earlier commit as a draft and undoing it left Git untouched.")
    const unsaved = "More unsaved text."
    const latest = "Latest saved text."
    await write(page, edit, unsaved)
    await secondWriter(page, draft, latest)
    await page.setViewport({ width: 390, height: 844, mobile: true, touch: true })
    await press(page, save, true)
    await press(page, compare, true)
    await page.waitFor(`${query(".god-file-conflict pre")}?.textContent === ${JSON.stringify(latest)}`, { label: "Touch review of a conflicting save" })
    assert.equal(await page.eval(`${field}.value`), unsaved)
    if (process.env.SHOTS && process.argv.includes("--capture")) {
      for (const width of [360, 390]) {
        await page.setViewport({ width, height: width === 360 ? 740 : 844, mobile: true, touch: true })
        await page.eval(`${query(".god-file-conflict")}.scrollIntoView({block:"center", behavior:"instant"})`)
        await page.shot(join(process.env.SHOTS, "after-" + width + "-conflict.png"))
      }
    }
    const replace = ".god-file-conflict .god-file-actions button:last-child"
    await press(page, replace, true)
    assert.equal(await page.eval(`${field}.value`), unsaved, "Replacing draft requires confirmation")
    await press(page, replace, true)
    await page.waitFor(`${field}.value === ${JSON.stringify(latest)} && !${query(".god-file-conflict")}`, { label: "Confirmed use of saved version" })
    assert.ok(await page.eval(`${query(save)}.disabled`), "Saved version must be clean")
    await press(page, '.god-file-position button[aria-label="Undo"]', true)
    await page.waitFor(`${field}.value === ${JSON.stringify(unsaved)} && !${query(save)}.disabled`, { label: "Undo recovered the replaced draft" })
    assert.equal(git(project.id, "show", `HEAD:${path}`), latest, "Accepting a saved version and undoing must leave Git untouched")
    console.log("Touch conflict review preserved the draft until confirmation. Undo recovered the replaced draft without changing Git.")
    console.log("Nested path committed in the selected God’s Git repository. The other God stayed separate, and a conflicting save preserved both the current commit and the unsaved draft.")
  })
} finally {
  await app.close()
}
