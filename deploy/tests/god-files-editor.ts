/** Owner's local Git editor in Settings and on the bookmarked full page. */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const capture = process.argv.find(value => value.startsWith("--capture="))?.slice(10)
const shots = process.env.SHOTS || join(homedir(), "ichor", "shots", "god-files")
if (!findChromium()) {
  if (capture || process.argv.includes("--require-browser")) throw new Error("God’s files need a browser for proof.")
  console.log("God’s files editor skipped (no Chromium found).")
  process.exit(0)
}
const notes = "README.md"
const script = "check.ts"
const original = [
  "# Lantern release", "", "Check [the preview](https://example.invalid/preview) before publishing.", "",
  "## Verify on mobile", "- Open the latest build", "- Check the inbox on a narrow screen", "- Review the final changes",
  "", "## Handoff", "Keep the release notes with the build.", "",
].join("\n")
const source = [
  "// Verify the release candidate", "export const devices = [360, 390, 1440]", "",
  "export function isReady(width: number) {", "  return devices.includes(width)", "}", "",
  'const channel = "preview"', 'console.log(channel, isReady(390))', "",
].join("\n")
const longPath = "docs/" + "mobile-accessibility-and-release-verification-".repeat(4) + "checklist.md"

function git(cwd: string, ...args: string[]) {
  const child = Bun.spawnSync(["git", "-c", "user.name=Editor", "-c", "user.email=editor@example.invalid", ...args], {
    cwd, env: { HOME: cwd, PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: "1" },
  })
  assert.equal(child.exitCode, 0, child.stderr.toString())
  return child.stdout.toString()
}
const start = () => startIchor({
  docs: [{ kind: "project", id: project.id, doc: project }],
  beforeStart(home) {
    const writer = join(home, "writer")
    git(home, "init", "-q", "-b", "main", writer)
    const files: Record<string, string> = {
      "INSTRUCTIONS.md": "Always check the mobile layout.",
      [notes]: original, [script]: source, [longPath]: "Long path",
      "docs/log.ts": Array.from({ length: 2000 }, (_, i) => "export const row" + (i + 1) + " = " + i).join("\n"),
      "docs/README.md": "# Documentation", "docs/guide.md": "The latest changes\r\nCheck now.\r\n",
      "plans/9-first-release.md": "Release 9", "plans/10-next-release.md": "Release 10",
    }
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(writer, path)), { recursive: true })
      writeFileSync(join(writer, path), text)
    }
    git(writer, "add", "-A")
    git(writer, "commit", "-qm", "Write release notes")
    const repo = join(home, "gods", project.id)
    git(home, "clone", "-q", "--bare", writer, repo)
    git(repo, "remote", "remove", "origin")
  },
})

const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const editor = ".god-files textarea"
const file = (path: string) => `[data-file="${path}"]`
const has = (selector: string) => `!!${query(selector)}?.getClientRects().length`
const content = (value: string) => `${query(editor)}?.value === ${JSON.stringify(value)}`
const fullPage = '.st-main a[href*="folder/local"]'

async function journey(page: Page, width: number, app: Awaited<ReturnType<typeof start>>) {
  const touch = width < 1000
  const wait = (test: string, label: string) => page.waitFor(test, { label: `${width}px ${label}` })
  const shot = async (part: string) => {
    if (!capture) return
    await page.eval(`(async () => {
      await document.fonts.ready
      for (const a of document.getAnimations()) if (a.effect?.getTiming().iterations === 1) a.finish()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })()`)
    await page.shot(join(shots, `${capture}-${width}-${part}.png`))
  }
  async function hit(selector: string) {
    const point = await page.waitFor<{ x: number; y: number }>(`(() => {
      const el = ${query(selector)}
      if (!el || !el.getClientRects().length || el.disabled) return
      el.scrollIntoView({block:"nearest", inline:"nearest", behavior:"instant"})
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
      if (r.height >= 44 && el.contains(document.elementFromPoint(x,y))) return {x,y}
    })()`, { label: `${width}px reachable 44px ${selector}` })
    if (touch) await page.tap(point)
    else for (const type of ["mousePressed", "mouseReleased"]) await page.cdp("Input.dispatchMouseEvent", { ...point, type, button: "left", clickCount: 1 })
  }
  const insert = (text: string) => page.cdp("Input.insertText", { text })
  await page.setViewport({ width, height: width === 360 ? 740 : width === 390 ? 844 : 900, mobile: touch, touch })
  await app.signIn(page, "settings/folder")
  await wait(has(fullPage), "Settings folder")
  const inline = await page.eval<boolean>(has(".st-main .god-files") + " || !!document.querySelector('.st-main .gk-later')")
  if (inline) await wait(has(file(notes)), "files directly in Settings")
  await shot("settings")
  if (inline) {
    if (touch) await hit(file(notes))
    else {
      const branch = ".god-file-tree > li:first-child > details"
      await hit(".god-files-quick input")
      await page.press("ArrowDown")
      await wait(`document.activeElement === ${query(branch + " > summary")}`, "down arrow enters the tree")
      await page.press("ArrowRight")
      await wait(`${query(branch)}.open && ${has(file("docs/guide.md"))}`, "right arrow expands a folder")
      await page.press("ArrowLeft")
      await wait(`!${query(branch)}.open && !${query(file("docs/guide.md"))}`, "left arrow collapses and unmounts a folder")
      await page.press("End")
      await wait(`document.activeElement === ${query(file(script))}`, "End moves to the last visible file")
      await page.press("ArrowUp")
      await wait(`document.activeElement === ${query(file(notes))}`, "up arrow selects the prior file")
      await page.press("Enter")
    }
    await wait(`${content(original)} && ${has(".st-main .god-files textarea")}`, "opened directly in Settings")
    await shot("inline")
    if (touch) await hit('.god-file-tab [aria-label^="Close"]')
    else {
      await hit('.god-file-tab [role="tab"]')
      await page.press("Delete")
    }
    await wait(`!${query(editor)} && ${has(file(notes))}`, "closing the final tab returns to the tree")
    console.log(`${width}px Settings opened the file inline and returned to the tree by ${touch ? "touch" : "keyboard arrows, Enter and Delete"}.`)
  }
  await hit(fullPage)
  await wait(`!${query(".st-main")} && ${has(file(notes))}`, "files in the full page")
  await shot("tree")
  await hit(file(notes))
  await wait(content(original), "Markdown file")
  await hit(editor)
  await page.eval(`${query(editor)}.setSelectionRange(0,0)`)
  await insert("Draft\n")
  await wait(content("Draft\n" + original), "first draft")
  if (touch) await hit(".god-file-back")
  await hit(file(script))
  await wait(content(source), "second file")
  await shot("editor")
  const actual = await page.eval(`({
    tabs: document.querySelectorAll('.god-files [role=tab]').length,
    unsaved: !!document.querySelector('.god-files [role=tab][data-dirty]'),
    lines: !!document.querySelector('.god-files [data-line="5"]'),
    syntax: !!document.querySelector('.god-files [data-syntax]'),
    overflow: document.documentElement.scrollWidth - innerWidth,
  })`)
  const report = { width, inline, ...actual as object }
  console.log(JSON.stringify(report))
  if (inline) {
    const tab = (path: string) => `[role="tab"][data-path="${path}"]`
    const quick = ".god-files-quick input"
    const find = ".god-file-find input"
    const mark = ".god-file-source mark"
    const write = async (selector: string, text: string) => {
      await hit(selector)
      await page.eval(`${query(selector)}.select()`)
      await insert(text)
      await wait(`${query(selector)}.value === ${JSON.stringify(text)}`, "entered " + selector)
    }
    const findFile = async (name: string) => {
      await page.press("p", { ctrl: true })
      await wait(`document.activeElement === ${query(quick)}`, "Ctrl+P focuses quick open")
      await insert(name)
      await wait(`${query(quick)}.value === ${JSON.stringify(name)}`, "quick open query")
      await page.press("Enter")
    }
    const shown = async (label: string) => {
      const layout = await page.eval<{ bad: string[]; overflow: number }>(`(() => {
        const box = document.querySelector(".god-files")
        const bad = [...box.querySelectorAll("button,summary,input,select,textarea,a.button")].filter(node => {
          const rect = node.getBoundingClientRect()
          return rect.height && (rect.height < 44 || (node.matches("input,textarea,select") && parseFloat(getComputedStyle(node).fontSize) < 16))
        }).map(node => node.outerHTML.slice(0,120))
        return { bad, overflow: Math.max(document.documentElement.scrollWidth, box.getBoundingClientRect().x + box.scrollWidth) - innerWidth }
      })()`)
      assert.deepEqual(layout.bad, [], width + "px " + label + " controls")
      assert.ok(layout.overflow <= 1, width + "px " + label + " layout " + JSON.stringify(layout))
    }
    await shown("code")
    assert.equal(await page.eval(`[...document.querySelectorAll(".god-file-ink")].map(line => line.textContent).join("\\n")`), source)
    if (touch) await hit('[aria-label="Find in file"]')
    else { await hit(editor); await page.press("f", { ctrl: true }) }
    await wait(`document.activeElement === ${query(find)}`, "find in file focused")
    await insert("devices")
    await wait(`${query(mark)}?.textContent === "devices" && ${query(".god-file-find small")}?.textContent === "1/2"`, "two matches")
    if (touch) await hit('[aria-label="Next match"]')
    else await page.press("Enter")
    await wait(`${query(mark)}?.closest("[data-line]").dataset.line === "5"`, "next occurrence on line five")
    await shown("find")
    await shot("find")
    if (touch) await hit('[aria-label="Previous match"]')
    else await page.press("Enter", { shift: true })
    await wait(`${query(mark)}?.closest("[data-line]").dataset.line === "2"`, "previous occurrence on line two")
    if (touch) await hit('[aria-label="Close find"]')
    else await page.press("Escape")
    await wait(`!${query(find)} && document.activeElement === ${query(editor)}`, "find returns to editor")
    await hit(tab(notes))
    await wait(content("Draft\n" + original), "switching tabs keeps the draft")
    if (!touch) {
      await page.press("ArrowRight")
      await wait(content(source), "right arrow selects the next tab")
      await page.press("ArrowLeft")
      await wait(content("Draft\n" + original), "left arrow restores the first tab")
      await hit(editor)
    }
    if (touch) await hit('[aria-label="Undo"]')
    else await page.press("z", { ctrl: true })
    await wait(content(original), "undo after switching tabs")
    if (touch) await hit('[aria-label="Redo"]')
    else await page.press("z", { ctrl: true, shift: true })
    await wait(content("Draft\n" + original), "redo")
    await hit(".god-file-preview-toggle")
    await wait(has(".god-file-preview a"), "rendered Markdown link")
    assert.deepEqual(await page.eval(`(() => {
      const a = ${query(".god-file-preview a")}
      return [a.href, a.target, a.rel, !!document.querySelector(".god-file-preview").innerText.includes("Draft")]
    })()`), ["https://example.invalid/preview", "_blank", "noopener noreferrer", true])
    await shot("preview")
    await hit(".god-file-preview-toggle")
    await wait(content("Draft\n" + original), "preview kept draft")
    await hit('.god-file-tab[data-selected] [aria-label^="Close"]')
    await wait(content(source), "closing dirty tab kept the other file")
    if (touch) await hit(".god-file-back")
    await wait(`${query(file(notes))}?.innerText.includes("Draft")`, "closed draft still recoverable")
    await hit(file(notes))
    await wait(content("Draft\n" + original), "reopened draft")
    await findFile("docs guide")
    await wait(content("The latest changes\nCheck now.\n"), "quick open with path and filename")
    if (!touch) {
      await wait(`document.activeElement === ${query(editor)}`, "quick open is ready for keyboard input")
      await page.eval(`${query(editor)}.setSelectionRange(0,0)`)
      await insert("Draft\n")
      await page.press("s", { ctrl: true })
      await wait(`${query(".god-file-saved")}?.innerText.startsWith("Saved in ")`, "saved Windows-format file")
      assert.equal(git(join(app.home, "gods", project.id), "show", "HEAD:docs/guide.md"), "Draft\r\nThe latest changes\r\nCheck now.\r\n")
      console.log("Quick open focused the editor. Saving preserved the original CRLF format in Git.")
    }
    await findFile("docs log.ts")
    await wait(`${query(editor)}?.value.startsWith("export const row1 = 0")`, "large file")
    await page.eval(`${query(editor)}.scrollTop = ${query(editor)}.scrollHeight`)
    await wait(has('.god-file-source [data-line="2000"]'), "last line painted")
    const rows = await page.eval<number>('document.querySelectorAll(".god-file-source [data-line]").length')
    assert.ok(rows < 80, "large file must render only visible lines and overscan")
    await shot("large")
    await page.press("f", { ctrl: true })
    await wait(`document.activeElement === ${query(find)}`, "searching large file")
    await insert("row50 =")
    await wait(`${query(mark)}?.closest("[data-line]").dataset.line === "50"`, "find moves to a row outside the visible window")
    await page.eval(`${query(editor)}.scrollTop = ${query(editor)}.scrollHeight`)
    await wait(has('.god-file-source [data-line="2000"]'), "manual scrolling after a search")
    await page.eval("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
    assert.equal(await page.eval(has('.god-file-source [data-line="2000"]')), true, "find must not pull scrolling back to a previous match")
    await page.press("Escape")
    await findFile("accessibility")
    await wait(content("Long path"), "nested long path")
    await shown("long path")
    assert.equal(await page.eval(`${query(".god-file-editor-head h2")}.textContent`), longPath)
    if (touch) await hit(".god-file-back")
    await hit(".god-files-list-head button")
    await write(".god-file-new input", "../unsafe.md")
    await hit(".god-file-new button")
    await wait(has(".god-file-new [role=alert]"), "unsafe relative path stopped")
    const path = "drafts/review-" + width + ".md"
    const text = "# Review at " + width
    await write(".god-file-new input", path)
    await hit(".god-file-new button")
    await wait(content(""), "new nested draft")
    await write(editor, text)
    if (touch) {
      await page.setViewport({ width, height: 410, mobile: true, touch: true })
      await wait(`document.activeElement === ${query(editor)} && ${content(text)}`, "keyboard-sized viewport keeps the draft focused")
      await page.eval(`${query(editor)}.scrollIntoView({block:"nearest"})`)
      await shown("keyboard-sized viewport")
      assert.ok(await page.eval(`[".god-file-save", ".god-files textarea"].every(s => {
        const r = document.querySelector(s).getBoundingClientRect()
        return r.top >= 0 && r.bottom <= innerHeight + 1 && r.height >= 44
      })`), width + "px editor and Save fit above the simulated keyboard")
      await shot("keyboard")
      await page.setViewport({ width, height: width === 360 ? 740 : 844, mobile: true, touch: true })
    }
    await page.setNetwork("offline")
    await page.eval('dispatchEvent(new Event("offline"))')
    await wait(`${query(".god-files-notice")}?.innerText.includes("Offline") && ${query(".god-file-save")}.disabled`, "offline save refused")
    await shot("offline")
    await hit(tab(script))
    await wait(content(source), "cached tab available offline")
    await hit(tab(path))
    await wait(content(text), "offline switching preserves text")
    await page.setNetwork("online")
    await page.eval('dispatchEvent(new Event("online"))')
    await wait(`!${query(".god-file-save")}.disabled`, "reconnected with draft")
    if (touch) await hit(".god-file-save")
    else {
      await hit(editor)
      await page.press("s", { ctrl: true })
    }
    await wait(`${query(".god-file-saved")}?.innerText.startsWith("Saved in ")`, "save acknowledged")
    const repo = join(app.home, "gods", project.id)
    assert.equal(git(repo, "show", "HEAD:" + path), text)
    assert.equal(git(repo, "show", "HEAD:" + notes), original, "save must target only one tab")
    assert.equal(git(repo, "remote"), "")
    await shot("saved")
    if (!touch) {
      // Delay only the outgoing save. The real service, Git and acknowledgment still run.
      await page.eval(`(() => {
        const original = WebSocket.prototype.send
        WebSocket.prototype.send = function(raw) {
          if (typeof raw === "string" && raw.includes('"home.local"') && raw.includes('"save"')) {
            WebSocket.prototype.send = original
            window.releaseSave = () => original.call(this, raw)
          } else original.call(this, raw)
        }
      })()`)
      await write(editor, "First revision")
      await page.press("s", { ctrl: true })
      await wait(`typeof window.releaseSave === "function"`, "save outstanding")
      await write(editor, "Next draft")
      await hit(tab(notes))
      await wait(content("Draft\n" + original), "switch while saving")
      await page.eval("window.releaseSave()")
      await wait(`!${query(tab(path))}.getAttribute("aria-label").includes("Saving")`, "save completed in the background")
      assert.equal(git(repo, "show", "HEAD:" + path), "First revision")
      assert.equal(await page.eval(content("Draft\n" + original)), true, "late save cannot replace another file")
      await hit(tab(path))
      await wait(`${content("Next draft")} && !${query(".god-file-save")}.disabled`, "newer edits survive late save")
      await page.press("s", { ctrl: true })
      await wait(`${query(".god-file-saved")}?.innerText.startsWith("Saved in ")`, "next save uses the confirmed base")
      assert.equal(git(repo, "show", "HEAD:" + path), "Next draft")
      console.log("A delayed Git reply preserved typing and tab switches. The following save used the confirmed file version.")
    }
    console.log(`${width}px ${touch ? "touch" : "desktop"}: search, match navigation, per-tab undo/redo, Markdown links, draft reopening, Ctrl+P, 2000 rows (${rows} painted), path safety, offline recovery and selected-file Git save passed`)
  }
  return report
}

await withPage(async page => {
  const reports = []
  for (const width of [360, 390, 1440]) {
    await page.goto("about:blank")
    const app = await start()
    try { reports.push(await journey(page, width, app)) }
    catch (error) {
      if (capture) await page.shot(join(shots, `${capture}-${width}-failure.png`))
      console.error(await page.eval(`({
        file: document.querySelector(".god-file-editor-head h2")?.textContent,
        selection: document.activeElement?.outerHTML.slice(0, 200),
        length: document.querySelector(".god-files textarea")?.value.length,
        controls: [...document.querySelectorAll(".god-file-position button")].map(b => [b.ariaLabel, b.disabled]),
        alert: document.querySelector(".god-files [role=alert]")?.textContent,
      })`))
      throw error
    } finally { await app.close() }
  }
  assert.deepEqual(reports, [360, 390, 1440].map(width => ({
    width, inline: true, tabs: 2, unsaved: true, lines: true, syntax: true, overflow: 0,
  })), "Open directly in Settings and mark the first unsaved tab while editing the next file.")
})
