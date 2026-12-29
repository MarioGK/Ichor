/** Copy this file alone to the previous checkout to exercise the same owner journey. */
import assert from "node:assert/strict"
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"
import { enter, made } from "../settings-kit.ts"
import { size } from "../settings-shots.ts"

const sharedPath = "god/INSTRUCTIONS.md"
const sharedText = "Shared library original"
const localText = (id: string) => `Private notes for ${id}`
const accounts = ["owner", "lead", "mem", "guest"]
const projects = ["cinder", "harbor"] // Harbor is neither first in the seed nor first alphabetically.

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=Folder Test", "-c", "user.email=test@localhost", ...args], {
    cwd, env: { PATH: process.env.PATH!, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  })
  assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

// As in folder-page, a real second writer pushes to a temporary bare repository.
function seed(home: string, dest: string, files: Record<string, string>) {
  const writer = dest + "-writer"
  mkdirSync(dirname(dest), { recursive: true })
  git(home, "init", "-q", "-b", "main", writer)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(writer, path)), { recursive: true })
    writeFileSync(join(writer, path), text)
  }
  git(writer, "add", "-A")
  git(writer, "commit", "-qm", "Initial instructions")
  git(home, "clone", "-q", "--bare", writer, dest)
}

function fixture(shared = true) {
  return startIchor({
    env: { ICHOR_TEST: "1", ICHOR_OWNER: "owner@example.invalid" },
    beforeStart(home, ts) {
      for (const id of accounts) {
        const email = id + "@example.invalid"
        ts.seed("user", { id, name: id, email, role: id === "owner" ? "owner" : "guest", at: 1 })
        ts.seedSession({ token: id, user: id, email, until: Date.now() + 3_600_000 })
      }
      for (const id of projects) {
        ts.seed("project", { ...made.project!.find(p => p.id === id)!, members: id === "harbor" ? ["lead", "mem"] : [], owners: id === "harbor" ? ["lead"] : [] })
        seed(home, join(home, "gods", id), { "notes.md": localText(id), [id + ".md"]: id })
      }
      ts.seed("server", { ...made.server![0]!, id: "local", ssh: null })
      const repo = join(home, "shared.git")
      if (shared) {
        const files: Record<string, string> = { [sharedPath]: sharedText }
        for (let i = 1; i <= 6; ++i) files[`plans/harbor/${i}-release.md`] = "Release " + i
        seed(home, repo, files)
      }
      ts.seed("settings", { ...made.settings![0]!, home: shared ? repo : "" })
    },
  })
}

const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const tab = '.st-main[data-tab="folder"]'
const primary = '.st-side a:is([href^="#settings/folder"],[href^="/settings/folder"])'
const local = '.st-main a:is([href^="#folder/local"],[href^="/folder/local"])'
// where.ts turns hash links into public paths on pointerover, even under a stationary mouse.
const link = (path: string) => `a:is([href="#${path}"],[href="/${path}"])`
const library = `.st-main ${link("folder")}`
const back = 'main .bar-top [aria-label^="Back"]'
const editor = ".god-files textarea"
const sharedEditor = "textarea.folder-textarea"
const value = (selector: string, expected: string) => `${q(selector)}?.value === ${JSON.stringify(expected)}`
const contains = (selector: string, text: string) => `${q(selector)}?.innerText.includes(${JSON.stringify(text)})`

function controls(page: Page, width: number) {
  const wait = (label: string, test: string) => page.waitFor(`!!(${test})`, { label: `${width}px ${label}` })
  async function hit(selector: string, label = selector) {
    const point = await page.waitFor<{ x: number; y: number }>(`(() => {
      const el = ${q(selector)}
      if (!el || el.disabled || !el.getClientRects().length) return
      for (const a of document.getAnimations()) try { a.finish() } catch {}
      el.scrollIntoView({block:"center", behavior:"instant"})
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
      if (el.contains(document.elementFromPoint(x,y))) return {x,y}
    })()`, { label: `${width}px reachable ${label}` })
    if (width < 1000) await page.tap(point)
    else for (const type of ["mousePressed", "mouseReleased"]) {
      await page.cdp("Input.dispatchMouseEvent", { ...point, type, button: "left", clickCount: 1 })
    }
  }
  async function fill(selector: string, text: string) {
    await hit(selector)
    await wait(`focus ${selector}`, `document.activeElement === ${q(selector)}`)
    await page.eval(`${q(selector)}.select()`)
    await page.cdp("Input.insertText", { text })
    await wait(`entered ${selector}`, value(selector, text))
  }
  const choose = async (id: string) => {
    const select = q(".god-files-head select")
    await page.eval(`(() => { const e = ${select}; e.value = "${id}"; e.dispatchEvent(new Event("change", {bubbles:true})) })()`)
    await wait(`switched to ${id}`, value(".god-files-head select", id) + ` && !!${q(`[data-file="${id}.md"]`)}`)
  }
  return { wait, hit, fill, choose }
}

async function journey(page: Page, width: number, url: string, home: string) {
  const { wait, hit, fill, choose } = controls(page, width)
  const settings = () => wait("God’s folder in Settings", q(tab))
  await enter(page, url, "owner", "w/harbor/chat")
  await wait("Harbor chat", `${q(".gchat")} && ${q('[data-god="harbor"][aria-current="page"]')}`)
  await wait("viewport and input mode", `innerWidth === ${width} && (navigator.maxTouchPoints > 0) === ${width < 1000}`)
  if (width < 1000) await hit('[data-nav="menu"]')
  await hit('[data-nav="settings"]')
  await wait("Settings list", q(".st-groups"))
  assert.ok(await page.eval(`${q(primary)}?.getClientRects().length && !${q(primary)}.closest(".st-more")`),
    `${width}px God’s folder must be a primary Settings link outside More settings`)
  assert.equal(await page.eval(`!!${q('.mn-rail [data-nav^="folder"]')}`), false, "old folder shortcut remains")
  await hit(primary)
  await settings()
  const harbor = () => wait("Harbor files without Cinder", `${value(".god-files-head select", "harbor")} &&
    ${q('[data-file="harbor.md"]')} && !${q('[data-file="cinder.md"]')}`)
  await harbor()
  assert.ok(await page.eval(`!!${q(tab + " .god-files-browser")}`), "Settings must offer local files without a launcher")
  await hit(local)
  await wait("expanded folder page", `!${q(tab)}`)
  await harbor()
  await page.eval("history.back()")
  await settings()
  await page.eval("history.forward()")
  await wait("browser Forward expanded folder page", `!${q(tab)}`)
  await harbor()
  await fill('.god-files input[type="search"]', "notes")
  await wait("only notes match", `!${q('[data-file="harbor.md"]')} && ${q('[data-file="notes.md"]')}`)
  await hit('[data-file="notes.md"]')
  await wait("Harbor file contents", value(editor, localText("harbor")))
  await hit(".god-file-history summary")
  await hit(".god-file-history li button")
  await wait("Harbor history contents", contains(".god-file-version pre", localText("harbor")))
  const draft = "Unpublished Harbor edit"
  await fill(editor, draft)
  await choose("cinder")
  await hit('[data-file="notes.md"]')
  await wait("same path has independent Cinder text", value(editor, localText("cinder")))
  await hit(`main .bar-top ${link("folder")}`)
  await wait("shared list after choosing Cinder", q(".folder-row"))
  await hit(`main .bar-top ${link("folder/local")}`)
  await wait("shared library returns to explicitly chosen Cinder", value(editor, localText("cinder")))
  await choose("harbor")
  await wait("Harbor draft survived switching", value(editor, draft))
  await hit(back, "local Back to Settings")
  await settings()
  await wait("Harbor draft is directly editable in Settings", value(editor, draft))
  await hit(local)
  await wait("expanded folder page after Back", `!${q(tab)}`)
  await wait("Harbor draft survived Settings", value(editor, draft))
  await hit(back)
  await settings()
  if (width < 1000) await hit(".st-back")
  await fill(".st-search input", "shared library")
  await hit(`.st-hits ${link("settings/folder/home")}`)
  await settings()
  await wait("search opens shared repository setting for Harbor", `${q(local)}?.matches('${link("folder/local/harbor")}')`)
  const searchAddress = await page.eval<string>("location.href")
  await hit(library)
  await fill(".folder-search input", "INSTRUCTIONS")
  await wait("shared filter excludes plans", 'document.querySelectorAll(".folder-row").length === 1')
  await hit(".folder-row")
  const read = () => wait("shared instructions", contains(".folder-read article", sharedText))
  await read()
  await hit(".folder-file-bar button:last-child", "History")
  await hit(".folder-hist-toggle")
  await hit(".folder-seg-tabs button:last-child", "File then")
  await wait("shared history contents", contains(".folder-then-card", sharedText))
  await hit(back)
  await read()
  await hit(back)
  await wait("shared list", q(".folder-list-wrap"))
  await hit(back, "shared Back to Settings")
  await settings()

  await wait("shared Back preserves the exact search target", `location.href === ${JSON.stringify(searchAddress)}`)

  for (const path of [sharedPath, encodeURIComponent(sharedPath)]) {
    await page.goto("about:blank")
    await page.goto(`${url}/#folder/${path}`)
    await read()
  }
  const repo = join(home, "shared.git"), writer = repo + "-writer"
  const unsaved = "Unsaved library draft"
  await hit(".folder-file-bar button.go")
  await fill(sharedEditor, unsaved)
  await wait("draft persisted before reload", `localStorage.getItem("ichor.folder.draft:${sharedPath}")?.includes("${unsaved}")`)
  await page.reload()
  await wait("reload recovered unsaved shared text", value(sharedEditor, unsaved))
  const newer = "Revision from a second writer"
  writeFileSync(join(writer, sharedPath), newer)
  git(writer, "commit", "-qam", "Concurrent revision")
  git(writer, "push", "-q", repo, "main")
  await hit('.folder-editor button[type="submit"]')
  await wait("conflict preserves draft", `${q(".folder-conflict")} && ${value(sharedEditor, unsaved)}`)
  await hit(".folder-conflict button:first-child")
  await wait("preview newer text", contains(".folder-conflict-preview pre", newer))
  await hit(".folder-conflict button.quiet")
  await wait("accepted newer version", `!${q(".folder-conflict")} && ${value(sharedEditor, newer)}`)
  // Start from the accepted revision. History fetches the remote even when the reader is cached.
  await page.reload()
  await wait("accepted revision survived reload", contains(".folder-read article", newer))
  renameSync(repo, repo + ".offline")
  await hit(".folder-file-bar button:last-child", "History while offline")
  await wait("history detects disconnected repository", q(".folder-history .folder-banner-offline"))
  await hit(back)
  await hit(".folder-file-bar button.go")
  await wait("offline editor starts from accepted revision", value(sharedEditor, newer))
  const queued = "Queued offline edit"
  await fill(sharedEditor, queued)
  await wait("offline draft persisted", `JSON.parse(localStorage.getItem("ichor.folder.draft:${sharedPath}"))?.text === ${JSON.stringify(queued)}`)
  // The phone editor adjusts its scroll to keep the focused field visible. Finish editing
  // and let Chromium paint the scrolled Save button before dispatching the touch.
  const save = '.folder-editor button[type="submit"]'
  await page.eval(`(async () => {
    ${q(sharedEditor)}.blur()
    const button = ${q(save)}
    button.form.addEventListener("submit", () => { window.offlineSubmitted = true }, { once: true })
    button.scrollIntoView({ block: "center", behavior: "instant" })
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
  })()`)
  await hit(save)
  await wait("offline Save submitted the form", "window.offlineSubmitted")
  await page.waitFor(`(() => {
    const error = ${q(".folder-banner-alert, .folder-conflict, .notices [role=alert]")}?.innerText
    if (error) throw new Error("Offline save: " + error)
    return ${contains(".folder-read article", queued)}
  })()`, { label: `${width}px offline save returns to reader with edited text`, timeout: 30_000 })
  await wait("offline save is queued", contains(".folder-read .folder-banner-offline", "1 change waiting"))
  await hit(back)
  await wait("pending file marked Waiting", contains(".folder-row .folder-pill", "Waiting"))
  await wait("bookmark did not inherit a Settings return", q('main [aria-label="Back to the menu"]'))
  await page.goto(url + "/#settings/folder")
  await wait("Settings reports offline and pending", `/offline/i.test(${q(tab)}?.innerText) && /1 change[s]? waiting/i.test(${q(tab)}?.innerText)`)
  await page.goto(url + "/#folder/local/missing")
  await wait("unavailable God does not fall back to another repository", `${contains("main", "unavailable")} && !${q(".god-files")}`)
}

// A hidden button alone is not proof. Require an explicit refusal for valid reads and writes.
async function deniedOrders(url: string, user: string, home: string) {
  const socket = new WebSocket(url.replace("http:", "ws:") + "/live", {
    headers: { cookie: "ichor=" + user, origin: url },
  } as never)
  socket.binaryType = "arraybuffer"
  const requests = [
    ...projects.flatMap(project => {
      const base = git(join(home, "gods", project), "rev-parse", "main:notes.md")
      const file = { order: "home.local", project, path: "notes.md" }
      return [{ ...file, op: "read" }, { ...file, op: "save", base, text: "Unauthorized edit" }]
    }),
    { order: "home.read", path: sharedPath },
    { order: "home.save", why: "Unauthorized edit", ops: [{ op: "write", path: sharedPath, text: "Unauthorized edit" }] },
  ]
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(user + " missing permission response")), 10_000)
      socket.onclose = () => { clearTimeout(timeout); reject(new Error(user + " socket closed")) }
      let next = 0
      socket.onmessage = event => {
        try {
          const raw = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data)
          const frame = JSON.parse(raw)
          assert.ok(!frame.localFile && !frame.homeFile && !frame.homeSaved && !raw.includes(sharedText)
            && !projects.some(id => raw.includes(localText(id))), user + " received private file data")
          if (frame.me) {
            assert.equal(frame.me.id, user)
            assert.equal(frame.me.role, "member")
            const harbor = frame.docs.project.find((p: { id: string }) => p.id === "harbor")
            assert.ok(harbor, user + " must belong to Harbor")
            assert.equal(!!harbor.owners?.includes(user), user === "lead", "project Owner fixture")
          } else if (frame.ack) {
            assert.equal(frame.ack, String(next))
            assert.equal(frame.wrong, "Only the owner can do that.", `${user} request ${next}`)
          } else return
          if (next === requests.length) { clearTimeout(timeout); resolve(); return }
          socket.send(JSON.stringify({ ...requests[next], ask: ++next, ack: String(next) }))
        } catch (error) { clearTimeout(timeout); reject(error) }
      }
    })
  } finally { socket.close() }
}

async function restricted(page: Page, width: number, url: string, user: string) {
  const { wait, fill } = controls(page, width)
  await page.cdp("Network.setCookie", { name: "ichor", value: user, url })
  const hidden = async (where: string) => {
    assert.ok(await page.eval(`!${q([primary, tab, '.mn-rail [data-nav^="folder"]', 'a[href^="#folder"]',
      ".god-files", ".folder-column", ".folder-editor", ".folder-read"].join(","))} &&
      !/Private notes for|Shared library original|Unpublished Harbor edit|Unsaved library draft/.test(document.body.innerText +
        [...document.querySelectorAll("textarea")].map(e => e.value).join(" "))`), `${width}px ${user} private content or controls at ${where}`)
  }
  // A signed-in account without a workspace is refused before the live socket opens.
  if (user === "guest") {
    const response = await fetch(url + "/live", { headers: { cookie: "ichor=" + user, origin: url } })
    assert.equal(response.status, 403, "guest must be denied before receiving any documents or sending orders")
    assert.equal(await response.text(), "You belong to no God of this Ichor.")
    for (const path of ["settings/folder", "folder", "folder/local/harbor", "folder/local/cinder",
      "folder/" + sharedPath, "folder/" + encodeURIComponent(sharedPath)]) {
      await page.goto("about:blank")
      await page.goto(url + "/#" + path)
      await wait("guest denied at " + path, contains('[data-gate="nogod"] .gt-subtitle', "No God yet"))
      assert.equal(await page.eval(`!!${q(".app, .st-side, .st-search")}`), false, "guest reached the application at " + path)
      await hidden(path)
    }
    return
  }
  await page.goto(url + "/#settings/folder")
  await wait(user + " restricted Settings", q(".st-side"))
  await hidden("Settings")
  await fill(".st-search input", "folder")
  await wait(user + " search completed", q(".st-hits,.st-none"))
  await hidden("search")
  assert.equal(await page.eval(`!!${q('.st-hits a[href*="settings/folder"]')}`), false, user + " can search for folder settings")
  for (const path of ["local/harbor", "local/cinder", sharedPath, encodeURIComponent(sharedPath)]) {
    await page.goto("about:blank")
    await page.goto(url + "/#folder/" + path)
    await wait(user + " denied direct access to " + path,
      `!!${q('.app:not([data-pending]) main')} && ${contains('main h2.gt-subtitle', 'That place is not here')} &&
        ${contains('main', 'Back to All Gods')} && !${q('.gchat')}`)
    await hidden(path)
  }
}

async function globalArrival(page: Page, width: number, url: string) {
  const { wait, hit, fill, choose } = controls(page, width)
  await enter(page, url, "owner", "settings/folder")
  await wait("direct global Settings without shared configuration", q(tab))
  assert.equal(await page.eval(`!!${q(library)}`), false, "disconnected library offers a link")
  await hit(local)
  await wait("global arrival defaults to first active God", `${value(".god-files-head select", "cinder")} && ${q('[data-file="cinder.md"]')}`)
  await hit(back)
  await wait("global return to folder settings", q(tab))
  await page.goto(url + "/#folder")
  await wait("disconnected shared bookmark explains recovery", `${contains(".folder-empty", "turned off")} && ${q('.folder-empty a[href^="#settings"]')}`)

  // Change credentials under an open editor and let the normal reconnect replace its live account.
  await page.goto(url + "/#settings/folder")
  await wait("inline editor on returning to Settings", q(".st-main .god-files-head select"))
  await choose("harbor")
  await hit('[data-file="notes.md"]')
  await wait("owner opened Harbor notes", value(editor, localText("harbor")))
  await fill(editor, "Private owner draft")
  await page.setNetwork("offline")
  await page.eval('dispatchEvent(new Event("offline"))')
  await wait("owner offline", contains(".god-files-notice", "Offline"))
  await page.cdp("Network.setCookie", { name: "ichor", value: "mem", url })
  await page.setNetwork("online")
  await page.eval('dispatchEvent(new Event("online"))')
  await wait("member reconnect removes owner editor", `!!${q(".app")} && !${q(".god-files")} && !${q(primary)}`)
  assert.equal(await page.eval(`document.body.innerText.includes("Private owner draft") ||
    [...document.querySelectorAll("textarea")].some(e => e.value.includes("Private owner draft"))`), false)
}

const widths = [360, 390, 1440]
if (!findChromium()) throw new Error("NOT PROVEN: Chromium unavailable for 360/390 touch and 1440 desktop folder journeys")
for (const width of widths) {
  const run = (action: (page: Page) => Promise<void>) => withPage(async page => {
    await size(page, width)
    await action(page)
  })
  const app = await fixture()
  try {
    await run(page => journey(page, width, app.url, app.home))
    console.log(`${width}px ${width < 1000 ? "touch" : "mouse"}: Harbor menu, primary Settings, switch, history, Back/Forward, search, bookmarks, draft, conflict, offline queue and unavailable God passed`)
  } finally { await app.close() }

  const isolated = await fixture()
  try {
    for (const user of accounts.slice(1)) {
      await run(page => restricted(page, width, isolated.url, user))
      if (user === "guest") {
        console.log(`${width}px guest: Settings and folder bookmarks gated, /live refused with 403 before reads or edits`)
        continue
      }
      await deniedOrders(isolated.url, user, isolated.home)
      console.log(`${width}px ${user}: Settings, search and direct access hidden, local and shared reads and edits refused`)
    }
    for (const id of projects) assert.equal(git(join(isolated.home, "gods", id), "show", "main:notes.md"), localText(id))
    assert.equal(git(join(isolated.home, "shared.git"), "show", "main:" + sharedPath), sharedText)
  } finally { await isolated.close() }

  const disconnected = await fixture(false)
  try {
    await run(page => globalArrival(page, width, disconnected.url))
    console.log(`${width}px global Settings, local default, disconnected shared library and owner-to-member reconnect passed`)
  } finally { await disconnected.close() }
}
