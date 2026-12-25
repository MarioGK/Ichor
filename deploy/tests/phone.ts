/**
 * Automated phone test suite run by `bun run check` (`deploy/tests.ts`).
 * - Always runs pure route-table and placeholder tests (even without a browser).
 * - Skips browser checks cleanly with exit 0 on browserless hosts (such as beta's container).
 * - When a browser is present, runs the full phone audit (Chromium + WebKit if available)
 *   and verifies that each planted fault is caught: sideways scrolling, covered by bar,
 *   covered by keyboard, target < 44px, field < 16px, low contrast, page error, and >10% first-page weight.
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
  REPO,
  runPhoneCheck,
} from "../phone.ts"
import { freePort } from "../side.ts"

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
  const sampleValues = { workspace: "lantern", room: "room-design", quest: "q-1", file: "god/INSTRUCTIONS.md" }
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
  for (const bad of ["#does-not-exist", "#w/lantern/does-not-exist", "#r/room-design/leaders", "#r/room-design/history", "#w/lantern/quest"]) {
    const p = parseRoute(bad)
    need(!p.matched && p.name === "home", `Unknown address ${bad} must not match any route, got ${JSON.stringify(p)}`)
  }

  // Guest cannot resolve owner-only routes.
  for (const def of routes) {
    if (!canSee(def.name, true)) {
      const filled = fillRoute(def.pattern, sampleValues)
      const parsed = parseRoute(`#${filled}`)
      const resolved = resolveRouteName(parsed, true, { project: true, room: true })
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
}

// --- 2. Browser gate: skip cleanly with exit 0 when no browser is installed (e.g. beta container) ---

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Skipped deploy/tests/phone.ts browser checks: Chromium is not installed in this environment.")
  process.exit(0)
}

// --- 3. Planted-fault verification: prove the engine catches every single fault class ---

async function verifyPlantedFaults() {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-phone-planted-"))
  const browser = await ChromiumBrowser.launch(chromeBin!, tmp)
  const fixtures: Record<string, string> = {
    overflow: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#fff;font:16px/1.5 sans-serif}.page{width:100vw;overflow-x:auto}.wide{width:520px;height:48px}</style></head><body><div class="page"><div class="wide">Too wide</div></div></body></html>`,
    covered: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}html,body{height:100%;background:#000;color:#fff;font:16px/1.5 sans-serif}.page{height:100%;overflow-y:auto}.spacer{height:700px}button{min-height:48px;width:100%;background:#14161b;color:#fff;border:1px solid #333}.tabbar{position:fixed;left:0;right:0;bottom:0;height:56px;background:#14161b;z-index:20;display:flex;align-items:center;justify-content:center;color:#fff}</style></head><body><div class="page"><div class="spacer"></div><button type="button">Hidden under bar</button></div><footer class="tabbar">Bottom Bar</footer></body></html>`,
    keyboard: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}html,body{height:100%;overflow:hidden;background:#000;color:#fff;font:16px/1.5 sans-serif}form{position:fixed;left:12px;right:12px;top:520px;display:flex;gap:8px}input{flex:1;min-height:44px;font-size:16px;background:#14161b;color:#fff;border:1px solid #444}button.go{min-height:44px;padding:0 16px;background:#d41328;color:#fff;border:0}</style></head><body><form><input type="text" aria-label="Note" /><button class="go" type="submit">Send</button></form></body></html>`,
    target: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#fff;padding:16px}button{width:80px;height:30px;background:#d41328;color:#fff;border:0}</style></head><body><button type="button">Tiny</button></body></html>`,
    fieldFont: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;color:#fff;padding:16px}input{width:100%;min-height:44px;font-size:13px;background:#14161b;color:#fff;border:1px solid #444}</style></head><body><input type="text" aria-label="Small font" /></body></html>`,
    contrast: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box;margin:0;padding:0}body{background:#000;padding:16px;font:15px/1.5 sans-serif}p{color:#3a3d45;background:#14161b;padding:12px}</style></head><body><p>Barely readable gray text</p></body></html>`,
    pageError: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{background:#000;color:#fff;padding:16px}</style></head><body><p>Will throw</p><script>throw new Error("planted phone error")</script></body></html>`,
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
      const cases: { path: string; expectKind: string; checkKeyboard?: boolean }[] = [
        { path: "overflow", expectKind: "overflow" },
        { path: "covered", expectKind: "covered" },
        { path: "keyboard", expectKind: "keyboard", checkKeyboard: true },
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
        need(
          found.some(f => f.kind === c.expectKind),
          `Planted fault "${c.path}" must produce "${c.expectKind}", got: ${JSON.stringify(found)}`,
        )
      }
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
  const [res] = await Promise.all([
    runPhoneCheck({ writeSheet: true, sheetPath }),
    verifyPlantedFaults(),
  ])

  need(res.pagesChecked > 0, "Expected phone check to audit pages")
  need(res.sheetPath && existsSync(res.sheetPath), "Expected phone proof sheet to be written")
  const sheetBytes = statSync(res.sheetPath!).size
  need(sheetBytes > 10_000 && sheetBytes < MAX_SHEET_BYTES, `Proof sheet size must be readable and < 5 MB, got ${sheetBytes} B`)

  if (res.faults.length > 0) {
    const summary = res.faults.slice(0, 15).map(f => `[${f.engine}] ${f.page} (${f.context}) [${f.kind}]: ${f.detail}`).join("\n")
    throw new Error(`Phone check found ${res.faults.length} fault(s):\n${summary}`)
  }

  console.log(
    `All phone tests passed (${(res.elapsedMs / 1000).toFixed(1)}s, ${res.pagesChecked} page audits across Chromium${res.webkitRan ? " + WebKit" : ""}, 8/8 planted faults caught, sheet ${(sheetBytes / 1048576).toFixed(2)} MB).`,
  )
} finally {
  rmSync(sheetTmp, { recursive: true, force: true })
}
