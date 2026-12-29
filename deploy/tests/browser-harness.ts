/**
 * Regression tests for the shared sandboxed Chrome pool and fingerprinted bundle cache
 * (`deploy/browser-harness.ts`, `deploy/page-kit.ts`, `deploy/page.ts`, `deploy/fake-live.ts`, `deploy/logo-shots.ts`).
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  chromeSocketEnv,
  closePooledBrowsers,
  headlessChromeEnv,
  pooledBrowserStats,
} from "../browser-harness.ts"
import { ensureWebDist, loadFakeLiveBundle, webSourceFingerprint } from "../browser-bundles.ts"
import { fakeLive, god } from "../fake-live.ts"
import { findChromium } from "../logo-shots.ts"
import { startBrowser } from "../page.ts"
import { withPage } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.argv.includes("--require-browser")) throw new Error("browser-harness test requires Chromium")
  console.log("browser-harness skipped (Chromium unavailable).")
  process.exit(0)
}

let checks = 0
const ok = (cond: unknown, msg: string) => {
  assert.ok(cond, msg)
  checks++
}

// 1. headlessChromeEnv strips DISPLAY while keeping other variables intact.
{
  const env = headlessChromeEnv({ PATH: "/usr/bin", DISPLAY: ":99", ICHOR_CHROME: "/bin/chrome" })
  ok(!("DISPLAY" in env), "DISPLAY must be stripped from Chrome child env")
  ok(env.PATH === "/usr/bin" && env.ICHOR_CHROME === "/bin/chrome", "Other env vars preserved")
}

// The socket alias must be private and disposable. Closing it must leave the target intact.
if (process.platform !== "win32") {
  const temp = mkdtempSync(join(tmpdir(), "chrome-" + "x".repeat(80)))
  const customRoot = process.env.ICHOR_SOCKET_ALIAS_ROOT === "none" ? mkdtempSync(join(tmpdir(), "a-")) : undefined
  try {
    const socket = chromeSocketEnv(false, temp, customRoot ?? "/var/tmp")
    const path = socket.env.TMPDIR
    try {
      ok(path !== temp && realpathSync(path) === realpathSync(temp), "Socket alias points to the same directory")
      if (!customRoot) ok(Buffer.byteLength(join(path, ".org.chromium.Chromium.scoped_dir.XXXXXX", "SingletonSocket")) < 104, "Socket path fits Unix limits")
      writeFileSync(join(path, "sentinel"), "private")
    } finally {
      socket.close()
      socket.close()
    }
    ok(!existsSync(dirname(path)), "Closing removes the private alias")
    ok(readFileSync(join(temp, "sentinel"), "utf8") === "private", "Closing preserves the target and its contents")
    const shell = chromeSocketEnv(true, temp, customRoot ?? "/var/tmp")
    try { ok(shell.env.TMPDIR === temp, "Headless shell does not need a singleton socket") }
    finally { shell.close() }
  } finally {
    if (customRoot) rmSync(customRoot, { recursive: true, force: true })
    rmSync(temp, { recursive: true, force: true })
  }
}

// 2. findChromium() caches default zero-arg lookups without caching explicit-option calls.
{
  const first = findChromium()
  const t0 = performance.now()
  const second = findChromium()
  const elapsed = performance.now() - t0
  ok(first === chromeBin && second === chromeBin, "Default findChromium() returns consistent binary")
  console.log("Cached Chrome discovery in ms", elapsed.toFixed(1))

  const tmp = mkdtempSync(join(tmpdir(), "ichor-fc-cache-"))
  try {
    const empty = findChromium({ homes: [tmp], env: {} })
    ok(empty === undefined, "Explicit findChromium(opts) returns undefined for empty home")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// 3. webSourceFingerprint invalidates immediately on source changes (no stale bundle false success).
{
  const fakeRepo = mkdtempSync(join(tmpdir(), "ichor-fp-"))
  try {
    mkdirSync(join(fakeRepo, "src"), { recursive: true })
    writeFileSync(join(fakeRepo, "package.json"), '{"name":"fp-test"}')
    writeFileSync(join(fakeRepo, "src/a.ts"), "export const x = 1\n")
    const file = join(fakeRepo, "src/a.ts")
    utimesSync(file, 100000, 100000)
    const fp1 = webSourceFingerprint(fakeRepo)
    writeFileSync(file, "export const x = 2\n")
    utimesSync(file, 100000, 100000)
    ok(fp1 !== webSourceFingerprint(fakeRepo), "Same-size edits with restored timestamps must invalidate the cache")
    writeFileSync(join(fakeRepo, "src/a.ts"), "export const x = 12345\n")
    const fp2 = webSourceFingerprint(fakeRepo)
    ok(fp1 !== fp2, "Fingerprint must change when src/ file size or mtime changes")
  } finally {
    rmSync(fakeRepo, { recursive: true, force: true })
  }
}

// 4. ensureWebDist and loadFakeLiveBundle produce verified fingerprinted caches and fast hits.
{
  const dist1 = await ensureWebDist()
  ok(dist1 && existsSync(join(dist1, "manifest.json")), "ensureWebDist populated manifest.json")
  const t0 = performance.now()
  const build = Bun.build
  const noBuild = async () => { throw new Error("Valid assets were rebuilt") }
  Bun.build = noBuild
  const dist2 = await ensureWebDist().finally(() => { Bun.build = build })
  const distHitMs = performance.now() - t0
  ok(dist2 === dist1, "Production bundle path should be reused without a build")

  const bundle1 = await loadFakeLiveBundle()
  ok(bundle1.has("/index.html"), "loadFakeLiveBundle includes /index.html")
  const t1 = performance.now()
  Bun.build = noBuild
  const bundle2 = await loadFakeLiveBundle().finally(() => { Bun.build = build })
  const flHitMs = performance.now() - t1
  ok(bundle2 === bundle1, "The unchanged fake bundle should be reused")

  // Cross-process cache hit check for fakeLive
  const sub = Bun.spawnSync([
    process.execPath, "-e",
    `const s = performance.now(); Bun.build = async () => {throw new Error("Repeated build in second process")}; const { loadFakeLiveBundle } = await import("./deploy/browser-bundles.ts"); const m = await loadFakeLiveBundle(); console.log(JSON.stringify({ ms: performance.now() - s, hasIndex: m.has("/index.html"), size: m.size }));`,
  ], { env: headlessChromeEnv(), stdout: "pipe", stderr: "pipe" })
  ok(sub.exitCode === 0, `Cross-process fakeLive cache load failed: ${sub.stderr.toString()}`)
  const subInfo = JSON.parse(sub.stdout.toString().trim()) as { ms: number; hasIndex: boolean; size: number }
  ok(subInfo.hasIndex && subInfo.size > 0, "Cross-process reuse should work without access to a compiler")
  console.log("Verified cached assets in ms", { distHitMs, flHitMs, secondProcessMs: subInfo.ms })
}

// 5. Sandboxed Chrome launch (no --no-sandbox, DISPLAY unset), pooling reuse, and strict per-page state isolation.
const live = await fakeLive({ project: [god("Harbor")] })
try {
  await closePooledBrowsers()
  let pid1 = 0
  await withPage({ viewport: "phone", theme: "light", chromeBin }, async page => {
    const stats = pooledBrowserStats()
    ok(stats.count === 1 && stats.pids.length === 1, "Pooled browser started once")
    pid1 = stats.pids[0]!

    // On Linux, inspect /proc/<pid>/cmdline and /proc/<pid>/environ to verify sandbox & DISPLAY unset.
    if (process.platform === "linux" && existsSync(`/proc/${pid1}/cmdline`)) {
      const cmdline = readFileSync(`/proc/${pid1}/cmdline`, "utf8").split("\0")
      ok(!cmdline.includes("--no-sandbox"), `Pooled Chrome must never receive --no-sandbox: ${cmdline.join(" ")}`)
      const environ = readFileSync(`/proc/${pid1}/environ`, "utf8").split("\0")
      ok(!environ.some(e => e.startsWith("DISPLAY=")), "Pooled Chrome env must have DISPLAY unset")
    }

    await page.cdp("Network.setCookie", { name: "leak_test", value: "page1", url: live.url })
    await page.goto(live.url)
    await page.eval(`(async () => {
      localStorage.setItem("leak_ls", "from_page_1")
      sessionStorage.setItem("leak_ss", "from_page_1")
      await new Promise((resolve, reject) => {
        const req = indexedDB.open("leak_db", 1)
        req.onupgradeneeded = () => req.result.createObjectStore("s")
        req.onsuccess = () => {
          const tx = req.result.transaction("s", "readwrite")
          tx.objectStore("s").put("from_page_1", "k")
          tx.oncomplete = () => { req.result.close(); resolve(true) }
          tx.onerror = () => reject(tx.error)
        }
        req.onerror = () => reject(req.error)
      })
    })()`)
    await page.cdp("Browser.grantPermissions", { origin: live.url, permissions: ["clipboardReadWrite"] })
  })

  // Second sequential withPage reuses the exact same Chrome PID but sees 100% clean isolated state.
  await withPage({ viewport: "desktop", chromeBin }, async page => {
    const stats = pooledBrowserStats()
    ok(stats.count === 1 && stats.pids[0] === pid1, `Sequential withPage must reuse Chrome PID ${pid1}, got ${JSON.stringify(stats)}`)
    await page.goto(live.url)
    const state = await page.eval<{
      cookie: string
      ls: string | null
      ss: string | null
      idbVal: unknown
      width: number
      dark: boolean
    }>(`(async () => {
      const idbVal = await new Promise((resolve) => {
        const req = indexedDB.open("leak_db", 1)
        req.onupgradeneeded = () => req.result.createObjectStore("s")
        req.onsuccess = () => {
          const tx = req.result.transaction("s", "readonly")
          const get = tx.objectStore("s").get("k")
          get.onsuccess = () => { req.result.close(); resolve(get.result ?? null) }
          get.onerror = () => { req.result.close(); resolve(null) }
        }
        req.onerror = () => resolve(null)
      })
      return {
        cookie: document.cookie,
        ls: localStorage.getItem("leak_ls"),
        ss: sessionStorage.getItem("leak_ss"),
        idbVal,
        width: innerWidth,
        dark: matchMedia("(prefers-color-scheme: dark)").matches,
      }
    })()`)
    ok(!state.cookie.includes("leak_test"), `Cookie leaked across withPage: ${state.cookie}`)
    ok(state.ls === null, `localStorage leaked across withPage: ${state.ls}`)
    ok(state.ss === null, `sessionStorage leaked across withPage: ${state.ss}`)
    ok(state.idbVal === null, `IndexedDB leaked across withPage: ${JSON.stringify(state.idbVal)}`)
    ok(state.width === 1280, `Desktop viewport reset failed: width=${state.width}`)
  })

  // 6. Concurrent withPage() calls stay mutually visible, isolate cookies/targets, and tab-hide affects only the caller.
  await withPage({ viewport: "phone", chromeBin }, async pageA => {
    await withPage({ viewport: "desktop", chromeBin }, async pageB => {
      await pageA.cdp("Network.setCookie", { name: "who", value: "A", url: live.url })
      await pageB.cdp("Network.setCookie", { name: "who", value: "B", url: live.url })
      await Promise.all([pageA.goto(live.url), pageB.goto(live.url)])

      const [visA, visB] = await Promise.all([
        pageA.eval<string>("document.visibilityState"),
        pageB.eval<string>("document.visibilityState"),
      ])
      ok(visA === "visible" && visB === "visible", `Concurrent pages must both be visible (A=${visA}, B=${visB})`)

      // Target.getTargets is scoped to pageA's BrowserContext and must not expose pageB's target.
      const targetsA = await pageA.cdp("Target.getTargets") as { targetInfos: Array<{ targetId: string }> }
      const targetBId = (pageB as any).cdpClient.targetId as string
      ok(!targetsA.targetInfos.some(t => t.targetId === targetBId), "Target.getTargets must not leak sibling BrowserContext targets")

      await assert.rejects(pageA.cdp("Target.closeTarget", { targetId: targetBId }), /outside this page/)
      await assert.rejects(pageA.cdp("Target.activateTarget", { targetId: targetBId }), /outside this page/)
      await assert.rejects(pageA.cdp("Target.attachToTarget", { targetId: targetBId }), /outside this page/)
      await assert.rejects(pageA.cdp("Browser.close"), /shared browser/)
      await assert.rejects(pageA.cdp("Browser.grantPermissions", {
        permissions: ["clipboardReadWrite"], browserContextId: (pageB as any).cdpClient.browserContextId,
      }), /another page/)

      // Hiding pageA with a same-window tab must leave pageB visible.
      const other = await pageA.cdp("Target.createTarget", { url: "about:blank", newWindow: false })
      await pageA.cdp("Target.activateTarget", { targetId: other.targetId })
      await pageA.waitFor("document.hidden", { timeout: 3_000, label: "pageA hidden" })
      ok(await pageB.eval<string>("document.visibilityState") === "visible", "Hiding pageA must not hide concurrent pageB")
      await pageA.cdp("Page.bringToFront")
      await pageA.cdp("Target.closeTarget", { targetId: other.targetId })

      // Network.clearBrowserCookies in pageA must not clear pageB's cookies.
      await pageA.cdp("Network.clearBrowserCookies")
      await pageA.reload()
      await pageB.reload()
      const [cA, cB] = await Promise.all([
        pageA.eval<string>("document.cookie"),
        pageB.eval<string>("document.cookie"),
      ])
      ok(!cA.includes("who=A"), `pageA cookie should be cleared: ${cA}`)
      ok(cB.includes("who=B"), `pageB cookie must survive pageA clearBrowserCookies: ${cB}`)
    })
  })

  // 7. Crash recovery: killing the pooled Chrome rejects active ops cleanly and the next withPage recovers.
  {
    const crashedPid = pooledBrowserStats().pids[0]!
    let caughtCrash = false
    try {
      await withPage({ chromeBin }, async page => {
        const stuck = page.eval("new Promise(() => {})")
        process.kill(crashedPid, "SIGKILL")
        await stuck
      })
    } catch {
      caughtCrash = true
    }
    ok(caughtCrash, "Killing pooled Chrome must reject in-flight eval instead of hanging")

    await withPage({ chromeBin }, async page => {
      const recoveredPid = pooledBrowserStats().pids[0]!
      ok(recoveredPid > 0 && recoveredPid !== crashedPid, `Pool must launch fresh Chrome after crash (old=${crashedPid}, new=${recoveredPid})`)
      ok(await page.eval<number>("21 * 2") === 42, "Recovered page evaluates normally")
    })
  }

  // 8. deploy/page.ts startBrowser also runs sandboxed without --no-sandbox and isolates contexts.
  {
    const browser = await startBrowser({ chromeBin })
    try {
      await closePooledBrowsers() // This separately owned browser must keep working.
      const p1 = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark" })
      await p1.setCookie({ name: "page_ts_iso", value: "1", url: live.url })
      await p1.goto(live.url)
      await p1.waitFor("document.readyState === 'complete'", "p1 loaded")
      await p1.close()

      const p2 = await browser.newPage({ width: 1280, height: 800, mobile: false, theme: "dark" })
      await p2.goto(live.url)
      await p2.waitFor("document.readyState === 'complete'", "p2 loaded")
      const c2 = await p2.eval<string>("document.cookie")
      ok(!c2.includes("page_ts_iso"), `page.ts contexts must stay isolated: ${c2}`)
      await p2.close()
    } finally {
      await browser.close()
    }
  }
} finally {
  live.close()
  await closePooledBrowsers()
}

// 9. Zero-hang automatic process exit and cleanup of pooled Chrome without calling closePooledBrowsers().
{
  const t0 = performance.now()
  const sub = Bun.spawnSync([
    process.execPath, "-e",
    `import { withPage } from "./deploy/page-kit.ts";
     import { pooledBrowserStats } from "./deploy/browser-harness.ts";
     let pid = 0;
     await withPage(async p => { pid = pooledBrowserStats().pids[0] ?? 0; if (await p.eval("2+2") !== 4) process.exit(2); });
     await withPage(async p => { if ((pooledBrowserStats().pids[0] ?? 0) !== pid) process.exit(3); });
     console.log(JSON.stringify({ pid }));`,
  ], { env: { ...headlessChromeEnv(), ICHOR_CHROME: chromeBin }, stdout: "pipe", stderr: "pipe", timeout: 15_000 })
  const elapsed = performance.now() - t0
  ok(sub.exitCode === 0, `Auto-exit subprocess failed (exit=${sub.exitCode}): ${sub.stderr.toString()}`)
  const { pid } = JSON.parse(sub.stdout.toString().trim()) as { pid: number }
  ok(pid > 0, "Subprocess reported pooled Chrome PID")
  // Give OS a tiny moment to reap the SIGKILLed child before probing PID.
  await Bun.sleep(50)
  let alive = false
  try { process.kill(pid, 0); alive = true } catch {}
  ok(!alive, `Pooled Chrome PID ${pid} must be terminated on subprocess exit`)
  ok(elapsed < 10_000, `Auto-exit subprocess must not hang (took ${elapsed.toFixed(0)}ms)`)
}

console.log(`browser-harness: ${checks} checks passed.`)
