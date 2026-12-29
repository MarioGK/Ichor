/** Broken and closed addresses, the marked row of the menu and Escape in God's folder, in Chrome at 360, 390 and 1440 px.
 *  ICHOR_ROUTE_SHOTS=FOLDER keeps pictures. ICHOR_ROUTE_ALL=1 goes on after a failure and lists all of them. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { enter, start } from "../settings-kit.ts"
import { AUDIT, size } from "../settings-shots.ts"

const chrome = findChromium()
if (!chrome) {
  console.log("Route faults: no Chromium available.")
  process.exit(0)
}
// The kit starts Chrome without its sandbox. This one keeps it.
const dir = mkdtempSync(join(tmpdir(), "ichor-route-faults-")), chromeBin = join(dir, "chrome")
writeFileSync(chromeBin, `#!/bin/bash
args=()
for a in "$@"; do [ "$a" = --no-sandbox ] || args+=("$a"); done
echo $$ >> ${JSON.stringify(join(dir, "pids"))}
exec ${JSON.stringify(chrome)} "\${args[@]}"
`)
chmodSync(chromeBin, 0o755)
/** Every page of our own browsers runs under seccomp and in a user namespace of its own. */
function sandboxed() {
  const read = (pid: string, file: string) => { try { return readFileSync(`/proc/${pid}/${file}`, "utf8") } catch { return "" } }
  const parents = new Map(readdirSync("/proc").filter(p => /^\d+$/.test(p)).map(p => [p, read(p, "stat").replace(/^.*\) /, "").split(" ")[1]]))
  const browsers = new Set(readFileSync(join(dir, "pids"), "utf8").split("\n").filter(Boolean))
  const ours = (p?: string): boolean => !!p && (browsers.has(p) || ours(parents.get(p)))
  const pages = [...parents.keys()].filter(p => ours(p) && read(p, "cmdline").includes("--type=renderer"))
  const own = readlinkSync("/proc/self/ns/user")
  for (const p of pages) if (read(p, "cmdline").includes("--no-sandbox") || !/^Seccomp:\s+2$/m.test(read(p, "status")) || readlinkSync(`/proc/${p}/ns/user`) === own) throw new Error(`Chrome page ${p} has no sandbox`)
  if (!pages.length) throw new Error("No page of Chrome found")
  return pages.length
}
const shots = process.env.ICHOR_ROUTE_SHOTS, all = process.env.ICHOR_ROUTE_ALL === "1"
if (shots) mkdirSync(shots, { recursive: true })

const failures: string[] = []
let passed = 0
async function check(label: string, work: () => Promise<unknown>) {
  try { await work(); passed++ } catch (e) {
    if (!all) throw new Error(`${label}: ${(e as Error).message}`)
    failures.push(`${label}: ${(e as Error).message.split("\n")[0]}`)
  }
}
const same = (is: unknown, want: unknown, what: string) => {
  if (JSON.stringify(is) !== JSON.stringify(want)) throw new Error(`${what}: ${JSON.stringify(is)}, not ${JSON.stringify(want)}`)
}
const PLACE = "That place is not here", SETTING = "That setting is not here"
const heading = (text: string) => `[...document.querySelectorAll("main h2")].some(h => h.textContent === ${JSON.stringify(text)} && h.getClientRects().length)`
const address = "location.pathname + location.search + location.hash"

async function look(page: Page, width: number) {
  const px = `${width}px`, wide = width >= 1000
  const wait = (test: string, label: string) => page.waitFor(`!!(${test})`, { label, timeout: all ? 3_000 : 10_000 })
  // A link of the page, so that Ichor itself goes there and remembers from where.
  const go = (hash: string) => page.eval(`(() => { const a = document.createElement("a"); a.href = ${JSON.stringify("#" + hash)}; document.body.append(a); a.click(); a.remove() })()`)
  const shot = async (name: string) => { if (shots) await page.shot(join(shots, `${name}-${width}.png`)) }
  const marked = () => page.eval<string[]>(`[...document.querySelectorAll(".mn-rail [aria-current=page]")].map(e => e.dataset.god ?? e.dataset.nav ?? "all")`)
  const fits = async () => same(await page.eval(AUDIT), [], "what does not fit")
  await size(page, width)

  // --- The owner ---
  await enter(page, page_url, "owner", "w/harbor/board")
  await wait(`document.querySelector("aside")`, "Harbor's board")
  for (const [hash, bar] of [["totally-unknown", "/#totally-unknown"], ["w/harbor/bogus", "/harbor/bogus"]] as const) await check(`${px} owner ${hash}`, async () => {
    await go(hash)
    await wait(heading(PLACE), "the page that says it is not here")
    same(await page.eval(address), bar, "address")
    same(await page.eval(`!!document.querySelector(".gchat, .app > aside, .world")`), false, "another page behind it")
    if (wide) same(await marked(), [], "marked row")
    await fits()
  })
  await shot("owner-unknown")
  await check(`${px} loaded again`, async () => {
    await page.goto("about:blank")
    await page.goto(`${page_url}/harbor/bogus`)
    await wait(heading(PLACE), "the same page after a cold start")
  })
  await check(`${px} the way out`, async () => {
    await page.eval(`[...document.querySelectorAll("main button")].find(b => b.textContent === "Back to All Gods").click()`)
    await wait(`location.pathname === "/" && !location.hash && !${heading(PLACE)}`, "All Gods")
  })
  await check(`${px} Escape`, async () => {
    await go("totally-unknown")
    await wait(heading(PLACE), "not here")
    await page.press("Escape")
    await wait(`location.pathname === "/" && !location.hash && !${heading(PLACE)}`, "Escape to All Gods")
  })
  await check(`${px} owner quests alias and missing subpath`, async () => {
    await page.goto("about:blank")
    await page.goto(`${page_url}/harbor/quests`)
    await wait(`location.pathname === "/harbor/board" && document.querySelector(".gb-topbar") && !${heading(PLACE)}`, "direct /harbor/quests opens board")
    await page.goto("about:blank")
    await page.goto(`${page_url}/harbor/quests/bogus`)
    await wait(heading(PLACE), "/harbor/quests/bogus still says not here")
    same(await page.eval(address), "/harbor/quests/bogus", "bogus quests subpath stays in bar")
  })
  await check(`${px} owner missing workspace layout and Escape`, async () => {
    await page.goto("about:blank")
    await page.goto(`${page_url}/never-was/quests`)
    await wait(heading("That workspace is not here"), "missing workspace")
    same(await page.eval(`document.querySelector(".app")?.dataset.page`), "missing", "missing workspace page attribute")
    same(await page.eval(`document.querySelector(".app")?.dataset.view`), "page", "missing workspace view attribute")
    await fits()
    await shot("missing-workspace")
    await page.press("Escape")
    await wait(`location.pathname === "/" && !location.hash && !${heading("That workspace is not here")}`, "Escape leaves missing workspace")
  })
  await check(`${px} old room`, async () => {
    await page.eval(`window.flashed = false; new MutationObserver(() => { if (${heading(PLACE)}) window.flashed = true }).observe(document.body, { childList: true, subtree: true })`)
    await go("r/old-room")
    await wait(`location.pathname === "/harbor/chat"`, "the God that took the room in")
    same(await page.eval("window.flashed"), false, "said that it is not here on the way")
  })

  // The menu after a visit to Harbor: nothing of Harbor is the present page.
  await check(`${px} menu`, async () => {
    await go("menu")
    await wait(`location.pathname === "/menu" && document.querySelector(".mn-rail")`, "menu")
    if (wide) await wait(`document.querySelector("main.center")`, "All Gods beside the menu")
    await Bun.sleep(150)
    same(await marked(), wide ? ["all"] : [], "marked row")
  })
  await shot("menu")
  if (existsSync("/proc/self/ns/user")) await check(`${px} sandbox`, async () => sandboxed())
  if (wide) await check(`${px} Harbor is still marked in its own pages`, async () => {
    for (const hash of ["w/harbor/chat", "w/harbor/board", "w/harbor/history"]) {
      await go(hash)
      await wait(`document.querySelector('.mn-rail [data-god=harbor][aria-current=page]')`, hash)
      same(await marked(), ["harbor"], hash)
    }
  })

  // Settings: a tab that is not there.
  for (const hash of ["settings/bogus", "w/harbor/setup/bogus"]) await check(`${px} owner ${hash}`, async () => {
    await go(hash)
    await wait(heading(SETTING), "says that the setting is not here")
    same(await page.eval(`!!document.querySelector(".st-main[data-tab], .st-tab[aria-current]")`), false, "another tab in its place")
    await fits()
  })
  await shot("owner-setting")
  await check(`${px} settings/add still adds`, async () => {
    await go("settings/add")
    await wait(`location.pathname === "/settings" && document.querySelector(".add-actions")`, "Add a workspace")
    await page.press("Escape")
    await wait(`!document.querySelector(".add-actions")`, "closed")
  })

  // God's folder: Escape does what Back does.
  const escape = async (from: string, to: string) => {
    await page.eval("document.activeElement?.blur?.()")
    await page.press("Escape")
    await wait(`location.pathname === ${JSON.stringify(to)}`, `Escape from ${from} to ${to}`)
  }
  for (const origin of ["settings/folder", "w/harbor/setup/teach"]) for (const place of ["folder", "folder/local/harbor"]) await check(`${px} Escape from ${place} opened in ${origin}`, async () => {
    await go(origin)
    await wait(`document.querySelector(".st-main[data-tab]")`, origin)
    const there = await page.eval<string>("location.pathname")
    await go(place)
    await wait(`document.querySelector('main .bar-top [aria-label="Back to Settings"]')`, place)
    if (place === "folder") {
      await go("folder/god%2FINSTRUCTIONS.md")
      await wait(`location.pathname === "/folder/god/INSTRUCTIONS.md"`, "a file")
      await escape("a file", "/folder")
    }
    await escape(place, there)
  })
  await check(`${px} Escape from a bookmark of the folder`, async () => {
    await page.goto("about:blank")
    await page.goto(`${page_url}/folder`)
    await wait(`document.querySelector('main .bar-top [aria-label="Back to the menu"]')`, "the folder")
    await escape("a bookmark", "/")
  })

  // --- A member of Harbor alone: closed looks like never was, word for word ---
  await enter(page, page_url, "mem", "w/harbor/chat")
  await wait(`document.querySelector(".gchat")`, "Harbor's chat for a member")
  const read = async (hash: string, title: string) => {
    await page.goto("about:blank")
    await page.goto(`${page_url}/#${hash}`)
    await wait(heading(title), `${hash} is not here`)
    return page.eval<string>(`document.querySelector("main").innerText`)
  }
  await check(`${px} member, closed pages`, async () => {
    const never = await read("totally-unknown", PLACE)
    for (const hash of ["w/harbor/todo", "skills", "schedules", "folder", "folder/god%2FINSTRUCTIONS.md", "menu/agents", "inbox/ask"]) same(await read(hash, PLACE), never, hash)
    await fits()
  })
  await shot("member-closed")
  await check(`${px} member, Escape from denied pages`, async () => {
    for (const hash of ["w/harbor/todo", "folder/god%2FINSTRUCTIONS.md"]) {
      await page.goto("about:blank")
      await page.goto(`${page_url}/#${hash}`)
      await wait(heading(PLACE), `${hash} denied`)
      await page.press("Escape")
      await wait(`location.pathname === "/" && !location.hash && !${heading(PLACE)}`, `Escape leaves denied ${hash}`)
    }
  })
  await check(`${px} member, closed settings`, async () => {
    same(await read("settings/teach", SETTING), await read("settings/bogus", SETTING), "Teach models")
    same(await read("w/harbor/setup/live", SETTING), await read("w/harbor/setup/bogus", SETTING), "Going live")
    await fits()
  })
  await shot("member-setting")
  await check(`${px} member, somebody else's God`, async () => {
    const texts: string[] = []
    for (const id of ["cinder", "never-was"]) for (const tail of ["", "/bogus", "/todo", "/setup/live", "/quests", "/quests/bogus"]) {
      await page.goto("about:blank")
      await page.goto(`${page_url}/#w/${id}${tail}`)
      await wait(`/is not here/.test(document.querySelector("main h2")?.textContent)`, `${id}${tail}`)
      texts.push(await page.eval<string>(`document.querySelector("main").innerText`))
    }
    same(texts.slice(0, 6), texts.slice(6), "a hidden God and none")
    if (/cinder/i.test(texts.join())) throw new Error("names the hidden God")
    for (const path of ["/cinder/quests", "/never-was/quests"]) {
      await page.goto("about:blank")
      await page.goto(`${page_url}${path}`)
      await wait(heading("That workspace is not here"), path)
      same(await page.eval(address), path, `${path} stays in bar`)
      await page.press("Escape")
      await wait(`location.pathname === "/" && !location.hash && !${heading("That workspace is not here")}`, `Escape leaves ${path}`)
    }
  })
  await check(`${px} member, open pages`, async () => {
    for (const [hash, shows] of [["w/harbor/board", ".gb-topbar"], ["w/harbor/quests", ".gb-topbar"], ["w/harbor/setup/general", ".st-main[data-tab=general]"], ["settings/you", ".st-main[data-tab=you]"], ["servers", "main"]] as const) {
      await go(hash)
      await wait(`document.querySelector(${JSON.stringify(shows)}) && !/is not here/.test(document.querySelector("main")?.innerText)`, hash)
    }
    await page.goto("about:blank")
    await page.goto(`${page_url}/harbor/quests`)
    await wait(`location.pathname === "/harbor/board" && document.querySelector(".gb-topbar") && !/is not here/.test(document.querySelector("main")?.innerText)`, "member direct /harbor/quests")
  })
}

let page_url = ""
const kit = await import("../settings-kit.ts")
Object.assign(kit.made.project!.find(p => p.id === "harbor")!, { was: ["old-room"] })
const ichor = await start()
page_url = ichor.url
try {
  // They only read, so the three widths share one Ichor and run side by side.
  await Promise.all([360, 390, 1440].map(async width => {
    await withPage({ chromeBin }, page => look(page, width))
    console.log(`${width}px done`)
  }))
} finally {
  await ichor.close()
  rmSync(dir, { recursive: true, force: true })
}
for (const f of failures) console.log(`FAILED ${f}`)
console.log(failures.length ? `${failures.length} route faults` : `Route faults: ${passed} checks passed in sandboxed Chrome.`)
process.exit(failures.length ? 1 : 0)
