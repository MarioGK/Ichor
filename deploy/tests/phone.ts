/**
 * Automated phone test suite run by `bun run check` (`deploy/tests.ts`).
 * - Always runs pure route-table and placeholder tests (even without a browser).
 * - Skips browser checks cleanly with exit 0 on browserless hosts (such as beta's container).
 * - When a browser is present, runs the full phone audit (Chromium + WebKit if available)
 *   and verifies that each planted fault is caught: sideways scrolling, covered by bar,
 *   covered by keyboard, target < 44px, field < 16px, low contrast, page error, >10% first-page weight,
 *   Share preview and frame, folder editor bounds and single-line writing.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canSee, fillRoute, parseRoute, resolveRouteName, routePlaceholders, routes } from "../../src/web/routes.ts"
import {
  auditPage,
  checkBudget,
  ChromiumBrowser,
  findChromium,
  loadBudget,
  MAX_SHEET_BYTES,
  NON_ROUTE_PAGES,
  type PageHandle,
  REPO,
  runPhoneCheck,
  waitExprForRoute,
} from "../phone.ts"
import { freePort } from "../side.ts"
import * as prompts from "../../src/prompts.ts"
import type { Project, Quest } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// --- 1. Pure route table, placeholder, and architecture checks (always run, even without a browser) ---

{
  // routes.ts must stay free of React and DOM globals.
  const routesSrc = readFileSync(join(REPO, "src/web/routes.ts"), "utf8")
  const routesCode = routesSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
  need(!/from\s+["']react["']/.test(routesCode), "src/web/routes.ts must not import React")
  need(!/\b(document|window|location|HTMLElement)\b/.test(routesCode), "src/web/routes.ts must not reference DOM globals")

  // app.tsx must dispatch pages via a Record keyed by RouteName.
  const appSrc = readFileSync(join(REPO, "src/web/app.tsx"), "utf8")
  need(/Record<\s*RouteName\s*,/.test(appSrc), "src/web/app.tsx must choose pages through a Record<RouteName, ...>")

  // Every route in the table parses back to its own name when filled with made-up values.
  const sampleValues = { workspace: "lantern", quest: "q-1", thread: "th-1", turn: "1750000000000", file: "god/INSTRUCTIONS.md", entry: "note/one" }
  for (const def of routes) {
    const filled = fillRoute(def.pattern, sampleValues)
    const parsed = parseRoute(filled ? `#${filled}` : "")
    need(parsed.matched && parsed.name === def.name, `Route "${def.name}" (${def.pattern}) parsed as ${JSON.stringify(parsed)}`)
  }

  // Recognized sub-paths still parse properly.
  need(parseRoute("#w/lantern/chat/m1").name === "workspace-chat", "message focus route must map to workspace-chat")
  need(parseRoute("#w/lantern/quest/q1/task/t1").target === "task/t1", "quest target sub-path must be preserved")
  need(parseRoute("#settings/add").name === "settings" && parseRoute("#settings/add").id === "add", "#settings/add must parse as settings")
  need(parseRoute("#folder/god/INSTRUCTIONS.md").name === "folder-file" && parseRoute("#folder/god/INSTRUCTIONS.md").id === "god/INSTRUCTIONS.md", "plain #folder path must parse as folder-file")

  // Unknown addresses not in the table open no dedicated page (`matched: false`, falls back to home).
  for (const bad of ["#does-not-exist", "#w/lantern/does-not-exist", "#r/room-design", "#r/room-design/board", "#w/lantern/quest"]) {
    const p = parseRoute(bad)
    need(!p.matched && p.name === "home", `Unknown address ${bad} must not match any route, got ${JSON.stringify(p)}`)
  }

  // Guest cannot resolve owner-only routes.
  for (const def of routes) {
    if (!canSee(def.name, true)) {
      const filled = fillRoute(def.pattern, sampleValues)
      const parsed = parseRoute(`#${filled}`)
      const resolved = resolveRouteName(parsed, true, { project: true })
      need(resolved === "home", `Guest must not resolve owner-only route "${def.name}", got "${resolved}"`)
    }
  }

  // An unknown placeholder in a route pattern fails with a message naming which made-up value is missing.
  let missingErr = ""
  try {
    fillRoute("w/:workspace/custom/:mystery_item", { workspace: "lantern" })
  } catch (e) {
    missingErr = e instanceof Error ? e.message : String(e)
  }
  need(missingErr.includes("mystery_item"), `Unknown placeholder must fail naming the missing value, got: ${missingErr}`)
  need(routePlaceholders("w/:workspace/quest/:quest").join(",") === "workspace,quest", "routePlaceholders must extract placeholders")

  // Budget check catches > 10% first-page weight increase and allows <= 10%.
  const baseline = loadBudget()
  const okWithin = checkBudget(
    { rawBytes: Math.floor(baseline.rawBytes * 1.09), gzipBytes: Math.floor(baseline.gzipBytes * 1.09) },
    baseline,
  )
  need(okWithin.length === 0, `Expected +9% weight to pass budget, got: ${JSON.stringify(okWithin)}`)
  const overBudget = checkBudget(
    { rawBytes: baseline.rawBytes, gzipBytes: Math.ceil(baseline.gzipBytes * 1.11) },
    baseline,
  )
  need(overBudget.some(f => f.kind === "budget"), "Expected +11% first-page gzip weight to trigger budget fault")

  // waitExprForRoute handles unknown/new route names using data-page and data-view.
  const customWait = waitExprForRoute({ name: "custom-new-page", page: "settings", view: "page" })
  need(
    customWait.includes('getAttribute("data-page") === "settings"') &&
    customWait.includes('getAttribute("data-view") === "page"'),
    `waitExprForRoute must return a data-page/data-view wait for unknown routes, got: ${customWait}`,
  )

  // waitExprForRoute waits for folder content and excludes loading states.
  const folderWait = waitExprForRoute({ name: "folder", page: "folder", view: "page" })
  need(
    folderWait.includes(".folder-loading") && folderWait.includes(".folder-group") && !folderWait.includes(".folder-empty"),
    `folder wait must require .folder-group without .folder-loading or .folder-empty, got: ${folderWait}`,
  )
  const folderFileWait = waitExprForRoute({ name: "folder-file", page: "folder", view: "page" })
  need(
    folderFileWait.includes(".folder-loading") && folderFileWait.includes(".folder-card") && !folderFileWait.includes(".folder-read") && !folderFileWait.includes(".folder-empty"),
    `folder-file wait must require .folder-card without .folder-loading, .folder-read, or .folder-empty, got: ${folderFileWait}`,
  )
  const folderEmptyWait = waitExprForRoute({ name: "folder", page: "folder", view: "page" }, { folderEmpty: true })
  need(
    folderEmptyWait.includes(".folder-loading") && folderEmptyWait.includes(".folder-empty"),
    `empty folder wait must wait until .folder-loading is gone, got: ${folderEmptyWait}`,
  )
  const folderFileEmptyWait = waitExprForRoute({ name: "folder-file", page: "folder", view: "page" }, { folderEmpty: true })
  need(
    folderFileEmptyWait.includes(".folder-loading") && folderFileEmptyWait.includes(".folder-empty") && !folderFileEmptyWait.includes(".folder-read"),
    `empty folder-file wait must wait until .folder-loading is gone and never accept bare .folder-read, got: ${folderFileEmptyWait}`,
  )

  // Judge prompt, AGENTS.md and README.md tell Judges and builders about `bun run phone` and the proof sheet.
  const sampleProj: Project = {
    id: "p1", name: "Ichor", url: "https://example.invalid/ichor.git", branch: "main",
    rule: "any", servers: [], push: "alone",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  }
  const sampleQuest: Quest = { id: "q1", n: 29, project: "p1", title: "Phone test", goal: "Goal", state: "judging", round: 1, at: Date.now() }
  const judgeText = prompts.judge(sampleProj, sampleQuest, { tasks: [], files: "" })
  need(judgeText.includes("bun run phone") && judgeText.includes("phone-sheet.png"), "Judge prompt must name `bun run phone` and `phone-sheet.png`")
  for (const docFile of ["AGENTS.md", "README.md"]) {
    const docText = readFileSync(join(REPO, docFile), "utf8")
    need(
      docText.includes("bun run phone") &&
      docText.includes("phone-sheet.png") &&
      docText.includes("--update-budget") &&
      /webkit/i.test(docText) &&
      /gamma/i.test(docText),
      `${docFile} must name \`bun run phone\`, \`phone-sheet.png\`, \`--update-budget\`, and WebKit on gamma`,
    )
  }
}

// --- 2. Browser gate: skip cleanly with exit 0 when no browser is installed (e.g. beta container) ---

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Skipped deploy/tests/phone.ts browser checks: Chromium is not installed in this environment.")
  process.exit(0)
}

// --- 3. Planted-fault verification: prove the engine catches every single fault class ---

const layouts = [
  { name: "preview", focus: ".gt-share-row", target: ".gt-share-preview", css: "height: 60px", message: /^Share preview shows / },
  { name: "frame", focus: ".gt-share-row", target: ".gt-share-row", css: "outline: 2px solid white; outline-offset: 2px", message: /^Share frame clipped / },
  { name: "editor", focus: ".folder-textarea", target: ".folder-textarea", css: "height: 400px", message: /^Folder editor textarea clipped/ },
  { name: "writing", focus: ".write textarea", target: ".write textarea", css: "padding: 7px 6px", message: /^Write line center / },
]

function layoutFixtures() {
  const css = ["design/tokens.css", "style.css", "game/gate.css", "folder.css"].map(name => readFileSync(join(REPO, "src/web", name), "utf8")).join("\n")
  const head = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style>`
  const share = head + `<div class="gt-share-back"><div class="gt-share" role="dialog">
    <div class="gt-share-head"><h2>Share into Ichor</h2></div>
    <div class="gt-share-preview"><p class="gt-share-text">Reading note<br>First line<br>Second line<br>Last line</p></div>
    <ul class="gt-share-list">${Array.from({ length: 6 }, (_, i) => `<li><button class="gt-share-row">God ${i}</button></li>`).join("")}</ul>
    <div class="gt-share-foot"><button>Cancel</button></div></div></div>`
  return {
    preview: share, frame: share,
    editor: head + `<div style="height:100%;overflow:auto"><form class="folder-editor">
      <label>Text<textarea class="folder-textarea" rows="16">Unsent</textarea></label>
      <label>Reason<input></label><div class="orders"><button type="submit">Save</button><button type="button">Cancel</button></div>
      </form></div>`,
    writing: head + '<div class="write"><textarea rows="1">One line</textarea></div>',
  }
}

async function verifyLayouts(page: PageHandle, baseUrl: string) {
  let count = 0
  for (const width of [360, 390]) {
    for (const fault of layouts) {
      const height = (width === 360 ? 640 : 664) - (fault.name === "editor" ? 300 : 0)
      await page.setViewport(width, height, "dark")
      await page.clearErrors()
      await page.navigate(`${baseUrl}/${fault.name}`)
      await page.waitFor(`location.pathname === "/${fault.name}" && document.readyState === "complete" && innerWidth === ${width} && navigator.maxTouchPoints > 0`, fault.name)
      await page.eval(`document.querySelector("${fault.focus}").focus()`)
      const audit = () => auditPage(page, { pageName: fault.name, context: `${width} focused`, width, height, theme: "dark" })
      const clean = await audit()
      need(!clean.length, `${fault.name} clean at ${width}: ${JSON.stringify(clean)}`)
      await page.eval(`document.querySelector("${fault.target}").style.cssText = ${JSON.stringify(fault.css)}`)
      const found = await audit()
      need(found.some(f => f.engine === "chromium" && f.page === fault.name && f.context === `${width} focused` && fault.message.test(f.detail)),
        `${fault.name} at ${width} must report ${fault.message}, got ${JSON.stringify(found)}`)
      count++
    }
  }
  return count
}

async function verifyPlantedFaults() {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-phone-planted-"))
  const browser = await ChromiumBrowser.launch(chromeBin!, tmp)
  const middleButtons = Array.from({ length: 30 }, (_, i) => {
    const n = i + 1
    if (n === 16) {
      return `<div class="wrap"><button type="button">Action ${n}</button><div class="blocker">Covered</div></div>`
    }
    return `<button type="button">Action ${n}</button>`
  }).join("")

  // With the keyboard open the button is inside the screen but below the
  // form's scrollport. A fixed obstruction must still fail after scrolling.
  const nestedForm = (blocked: boolean) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
      * { box-sizing:border-box; margin:0 }
      body { background:black; color:white }
      section { height:50vh; overflow-y:auto }
      footer { height:50vh }
      input, button { display:block; height:44px; font-size:16px; color:white; background:black }
      button { margin-top:160px }
      @media (max-height:400px) { aside { position:fixed; inset:calc(50vh - 44px) 0 0; background:black } }
    </style><section><form><input aria-label="Name"><button type="submit">Continue</button></form></section>
    <footer></footer>${blocked ? "<aside></aside>" : ""}`
  const shortChat = (blocked: boolean) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
      * { box-sizing:border-box; margin:0 }
      body, button { background:black; color:white; font-size:16px }
      .chat { height:96px; overflow-y:auto }
      .chat::before { content:""; display:block; height:200px }
      button { display:block; width:100%; height:44px }
      .last { margin-top:200px; margin-bottom:64px }
      .fresh-controls { position:absolute; top:0; width:100%; height:96px; pointer-events:none }
      .fresh { position:absolute; left:25%; width:50%; bottom:8px; height:${blocked ? 88 : 44}px; pointer-events:auto }
    </style><div class="chat"><button>Open message</button><button class="last">Last</button></div>
    <div class="fresh-controls"><button class="fresh"><span>To the end</span></button></div>`
  const overview = (content: string) =>
    `<!doctype html><div class="app" data-page="agents-overview" data-view="page">${content}</div>`
  const fixtures: Record<string, string> = {
    ...layoutFixtures(),
    agentsShell: overview("<main></main>"),
    agentsLoading: overview('<div class="ao-page"><div role="status">Loading snapshot…</div></div>'),
    agentsLoaded: overview('<div class="ao-page"><div class="ao-status-grid"><button class="ao-status-card">Running 0</button></div></div>'),
    shortChat: shortChat(false),
    blockedChat: shortChat(true),
    nestedForm: nestedForm(false),
    blockedForm: nestedForm(true),
    overflow: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#fff;font:16px/1.5 sans-serif}.page{width:100vw;overflow-x:auto}.wide{width:520px;height:48px}</style></head><body><div class="page"><div class="wide">Too wide</div></div></body></html>`,
    clippedX: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#fff;font:16px/1.5 sans-serif;padding:16px}.box{width:200px;overflow:hidden}.line{width:500px;white-space:nowrap}</style></head><body><div class="box"><div class="line">This is a five hundred pixel wide single line inside a two hundred pixel overflow hidden container.</div></div></body></html>`,
    clippedY: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#fff;font:16px/1.5 sans-serif;padding:16px}.box{width:240px;height:20px;overflow:hidden}</style></head><body><div class="box">First line of text<br>Second line of text<br>Third line of text</div></body></html>`,
    ellipsisOk: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#fff;font:16px/1.5 sans-serif;padding:16px}.ell{width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.clamp{width:200px;margin-top:12px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}</style></head><body><div class="ell">Intentionally ellipsized single line that is much longer than two hundred pixels wide</div><div class="clamp">Intentionally line clamped paragraph that spans across three or more lines without triggering a clipped text error on mobile.</div></body></html>`,
    covered: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}html,body{height:100%;background:#000;color:#fff;font:16px/1.5 sans-serif}.page{height:100%;overflow-y:auto}.spacer{height:700px}button{min-height:48px;width:100%;background:#14161b;color:#fff;border:1px solid #333}.tabbar{position:fixed;left:0;right:0;bottom:0;height:56px;background:#14161b;z-index:20;display:flex;align-items:center;justify-content:center;color:#fff}</style></head><body><div class="page"><div class="spacer"></div><button type="button">Hidden under bar</button></div><footer class="tabbar">Bottom Bar</footer></body></html>`,
    coveredMiddle: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}html,body{height:100%;background:#000;color:#fff;font:16px/1.5 sans-serif}.page{height:100%;overflow-y:auto;padding:12px;display:grid;gap:8px}button{min-height:48px;width:100%;background:#14161b;color:#fff;border:1px solid #333}.wrap{position:relative}.blocker{position:absolute;inset:0;background:#222;color:#fff;display:flex;align-items:center;justify-content:center;z-index:5}</style></head><body><div class="page">${middleButtons}</div></body></html>`,
    keyboard: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}html,body{height:100%;overflow:hidden;background:#000;color:#fff;font:16px/1.5 sans-serif}form{position:fixed;left:12px;right:12px;top:520px;display:flex;gap:8px}input{flex:1;min-height:44px;font-size:16px;background:#14161b;color:#fff;border:1px solid #444}button.go{min-height:44px;padding:0 16px;background:#d41328;color:#fff;border:0}</style></head><body><form><input type="text" aria-label="Note" /><button class="go" type="submit">Send</button></form></body></html>`,
    target: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#fff;padding:16px}button{width:80px;height:30px;background:#d41328;color:#fff;border:0}</style></head><body><button type="button">Tiny</button></body></html>`,
    fieldFont: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#fff;padding:16px}input{width:100%;min-height:44px;font-size:13px;background:#14161b;color:#fff;border:1px solid #444}</style></head><body><input type="text" aria-label="Small font" /></body></html>`,
    contrast: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;padding:16px;font:15px/1.5 sans-serif}p{color:#3a3d45;background:#14161b;padding:12px}</style></head><body><p>Barely readable gray text</p></body></html>`,
    pageError: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{background:#000;color:#fff;padding:16px}</style></head><body><p>Will throw</p><script>throw new Error("planted phone error")</script></body></html>`,
    folderLoading: `<!doctype html><html><head><meta charset="utf-8"></head><body><div class="app" data-page="folder" data-view="page"><div class="folder-list-wrap"><p class="folder-loading">Loading the folder…</p><div class="folder-empty">Nothing yet</div></div></div></body></html>`,
    folderLoaded: `<!doctype html><html><head><meta charset="utf-8"></head><body><div class="app" data-page="folder" data-view="page"><div class="folder-list-wrap"><section class="folder-group"><h2>Instructions</h2></section></div></div></body></html>`,
    folderFileLoading: `<!doctype html><html><head><meta charset="utf-8"></head><body><div class="app" data-page="folder" data-view="page"><div class="folder-read"><p class="folder-loading">Loading the folder…</p></div></div></body></html>`,
    folderFileLoaded: `<!doctype html><html><head><meta charset="utf-8"></head><body><div class="app" data-page="folder" data-view="page"><div class="folder-read"><article class="folder-card"><p>How to answer</p></article></div></div></body></html>`,
    folderEmptyLoaded: `<!doctype html><html><head><meta charset="utf-8"></head><body><div class="app" data-page="folder" data-view="page"><div class="folder-empty"><h2>God's folder is turned off</h2></div></div></body></html>`,
  }
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: freePort(),
    fetch(req) {
      const k = new URL(req.url).pathname.slice(1)
      const html = fixtures[k]
      if (!html) return new Response("not found", { status: 404 })
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
    },
  })
  const baseUrl = `http://127.0.0.1:${srv.port}`

  try {
    const page = await browser.newPage()
    try {
      const cases: { path: string; expectKind?: string; checkKeyboard?: boolean }[] = [
        { path: "overflow", expectKind: "overflow" },
        { path: "clippedX", expectKind: "clipped" },
        { path: "clippedY", expectKind: "clipped" },
        { path: "ellipsisOk" },
        { path: "covered", expectKind: "covered" },
        { path: "coveredMiddle", expectKind: "covered" },
        { path: "shortChat" },
        { path: "blockedChat", expectKind: "covered" },
        { path: "keyboard", expectKind: "keyboard", checkKeyboard: true },
        { path: "nestedForm", checkKeyboard: true },
        { path: "blockedForm", expectKind: "keyboard", checkKeyboard: true },
        { path: "target", expectKind: "target-size" },
        { path: "fieldFont", expectKind: "field-font" },
        { path: "contrast", expectKind: "contrast" },
        { path: "pageError", expectKind: "error" },
      ]
      for (const c of cases) {
        await page.setViewport(360, 640, "dark", false)
        await page.clearErrors()
        await page.navigate(`${baseUrl}/${c.path}`)
        await page.waitFor(`document.readyState === "complete"`, `planted ${c.path}`)
        await Bun.sleep(40)
        const found = await auditPage(page, {
          pageName: `planted-${c.path}`,
          context: "planted",
          width: 360,
          height: 640,
          theme: "dark",
          checkKeyboard: c.checkKeyboard,
        })
        if (c.expectKind) {
          if (c.path === "blockedChat") {
            need(found.some(f => f.kind === "covered" && f.detail.includes("Open message") && f.detail.includes("To the end")),
              `Chat action must still fail when scrolling cannot uncover it: ${JSON.stringify(found)}`)
            need(found.some(f => f.kind === "covered" && f.detail.includes("last control button.last") && f.detail.includes("To the end")),
              `Last chat action must still fail when scrolling cannot uncover it: ${JSON.stringify(found)}`)
          }
          if (c.path === "blockedForm") {
            need(found.some(f => f.kind === "keyboard" && f.detail.includes("Continue) covered with keyboard open by aside")),
              `Blocked form must identify the obstruction after scrolling: ${JSON.stringify(found)}`)
          }
          need(
            found.some(f => f.kind === c.expectKind),
            `Planted fault "${c.path}" must produce "${c.expectKind}", got: ${JSON.stringify(found)}`,
          )
        } else {
          need(
            found.length === 0,
            `Clean fixture "${c.path}" must produce 0 faults, got: ${JSON.stringify(found)}`,
          )
        }
      }

      const layoutCount = await verifyLayouts(page, baseUrl)

      // Verify waitExprForRoute rejects loading/empty-before-load states and accepts loaded states in a real browser.
      const agentsWait = waitExprForRoute({ name: "agents-overview", page: "agents-overview", view: "page" })
      const waitChecks: { path: string; expr: string; expect: boolean; label: string }[] = [
        { path: "agentsShell", expr: agentsWait, expect: false, label: "Agents before its page loads" },
        { path: "agentsLoading", expr: agentsWait, expect: false, label: "Agents before its snapshot loads" },
        { path: "agentsLoaded", expr: agentsWait, expect: true, label: "Agents with activity totals, including zero" },
        { path: "folderLoading", expr: waitExprForRoute({ name: "folder", page: "folder", view: "page" }), expect: false, label: "folder while loading" },
        { path: "folderEmptyLoaded", expr: waitExprForRoute({ name: "folder", page: "folder", view: "page" }), expect: false, label: "folder-empty when files expected" },
        { path: "folderLoaded", expr: waitExprForRoute({ name: "folder", page: "folder", view: "page" }), expect: true, label: "folder after .folder-group loads" },
        { path: "folderLoading", expr: waitExprForRoute({ name: "folder", page: "folder", view: "page" }, { folderEmpty: true }), expect: false, label: "empty folder while loading" },
        { path: "folderEmptyLoaded", expr: waitExprForRoute({ name: "folder", page: "folder", view: "page" }, { folderEmpty: true }), expect: true, label: "empty folder after loading ends" },
        { path: "folderFileLoading", expr: waitExprForRoute({ name: "folder-file", page: "folder", view: "page" }), expect: false, label: "folder-file while loading" },
        { path: "folderFileLoaded", expr: waitExprForRoute({ name: "folder-file", page: "folder", view: "page" }), expect: true, label: "folder-file after .folder-card loads" },
        { path: "folderFileLoading", expr: waitExprForRoute({ name: "folder-file", page: "folder", view: "page" }, { folderEmpty: true }), expect: false, label: "empty folder-file while loading" },
        { path: "folderEmptyLoaded", expr: waitExprForRoute({ name: "folder-file", page: "folder", view: "page" }, { folderEmpty: true }), expect: true, label: "empty folder-file after loading ends" },
      ]
      for (const wc of waitChecks) {
        await page.navigate(`${baseUrl}/${wc.path}`)
        await page.waitFor(`document.readyState === "complete"`, `wait fixture ${wc.path}`)
        const matched = await page.eval<boolean>(`Boolean(${wc.expr})`)
        need(matched === wc.expect, `waitExprForRoute (${wc.label}) expected ${wc.expect}, got ${matched}`)
      }
      return cases.filter(c => c.expectKind).length + layoutCount
    } finally {
      await page.close()
    }
  } finally {
    srv.stop(true)
    await browser.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

// --- 4. Run full phone check + planted-fault verification ---

const sheetTmp = mkdtempSync(join(tmpdir(), "ichor-phone-sheet-"))
const sheetPath = join(sheetTmp, "phone-sheet.png")
try {
  const [res, planted] = await Promise.all([
    runPhoneCheck({ writeSheet: true, sheetPath }),
    verifyPlantedFaults(),
  ])

  need(res.pagesChecked > 0, "Expected phone check to audit pages")
  need(res.sheetPath && existsSync(res.sheetPath), "Expected phone proof sheet to be written")
  const sheetBytes = statSync(res.sheetPath!).size
  need(sheetBytes > 10_000 && sheetBytes < MAX_SHEET_BYTES, `Proof sheet size must be readable and < 5 MB, got ${sheetBytes} B`)

  const tiles = new Set(res.sheetTiles ?? [])
  for (const def of routes) {
    need(tiles.has(`owner: ${def.name} (dark)`) && tiles.has(`owner: ${def.name} (light)`), `Proof sheet missing owner dark/light for ${def.name}`)
    if (canSee(def.name, false, true)) {
      need(tiles.has(`member: ${def.name} (dark)`) && tiles.has(`member: ${def.name} (light)`), `Proof sheet missing member dark/light for ${def.name}`)
    }
  }
  for (const nr of NON_ROUTE_PAGES) {
    need(tiles.has(`${nr} (dark)`) && tiles.has(`${nr} (light)`), `Proof sheet missing dark/light for non-route page ${nr}`)
  }

  if (res.faults.length > 0) {
    const summary = res.faults.slice(0, 15).map(f => `[${f.engine}] ${f.page} (${f.context}) [${f.kind}]: ${f.detail}`).join("\n")
    throw new Error(`Phone check found ${res.faults.length} fault(s):\n${summary}`)
  }

  for (const state of ["write-line", "write-multiline", "write-return", "folder-edit", "folder-keyboard", "folder-visualViewport", "quota-menu", "quota-sign-in", "start-fresh", "share-long"]) {
    for (const size of ["360 (dark)", "390 (light)"]) need(tiles.has(`${state} ${size}`), `Missing ${state} ${size}`)
  }
  console.log(res.webkitNote)
  console.log(
    `All phone tests passed (${(res.elapsedMs / 1000).toFixed(1)}s, ${res.pagesChecked} page audits across Chromium${res.webkitRan ? " + WebKit" : ""}, ${planted} planted browser checks and 1 planted budget check passed, ${tiles.size} sheet tiles, ${(sheetBytes / 1048576).toFixed(2)} MB).`,
  )
} finally {
  rmSync(sheetTmp, { recursive: true, force: true })
}
