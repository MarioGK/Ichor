/**
 * Verifies @pierre/diffs 1.7.3 integration through src/bundle.ts, src/web/diff.tsx, and src/web/diff-lazy.tsx:
 * 1. First-page bundle check: no library code in Ichor's entry, <= 5 KB gzipped heavier than baseline,
 *    no WebAssembly chunks, and dev mode bundles only the same-origin worker.
 * 2. Real Chromium test under the exact Content-Security-Policy of src/main.ts:
 *    unified & split views, word-level diffs, syntax colours from Web Workers (<= 2 workers),
 *    expanding folded unchanged lines via loadDiffFiles, 20,000-line virtualized file (< 1,500 DOM lines),
 *    broken patches, HTML escaping in code and file names, DiffBlock (full patch + headerless +/- + broken),
 *    lazy-load failure recovery button, worker-failure main-thread fallback, light & dark themes,
 *    >= 4.5:1 WCAG contrast on rendered text & marks, 390 px and 1280 px layouts,
 *    empty browser console, and zero requests to external origins.
 *
 * Usage: bun deploy/tests/diff-library.ts [--shots [dir]]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { gzipSync } from "node:zlib"
import { bundleWeb, DIFF_WORKER_PREFIX, DIFF_WORKER_URL } from "../../src/bundle.ts"
import { findChromium } from "../logo-shots.ts"

const REPO = resolve(import.meta.dir, "../..")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

async function freePort(): Promise<number> {
  return await new Promise((ok, fail) => {
    const s = createServer()
    s.once("error", fail)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      const p = typeof addr === "object" && addr ? addr.port : 0
      s.close(() => ok(p))
    })
  })
}

function readMainCsp(): string {
  const src = readFileSync(join(REPO, "src/main.ts"), "utf8")
  const m = src.match(/"content-security-policy"\s*:\s*"([^"]+)"/)
  need(m?.[1], "Could not read content-security-policy from src/main.ts")
  return m[1]
}

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  private listeners = new Map<string, ((params: any) => void)[]>()
  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl)
    this.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params)
      }
    }
  }
  on(method: string, fn: (params: any) => void) {
    const list = this.listeners.get(method) ?? []
    list.push(fn)
    this.listeners.set(method, list)
  }
  async ready() {
    if (this.ws.readyState === 1) return
    await new Promise<void>((ok, fail) => {
      this.ws.onopen = () => ok()
      this.ws.onerror = () => fail(new Error("CDP WS error"))
    })
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ""}`)
    }
    return res.result?.value as T
  }
  async shot(file: string) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" })
    writeFileSync(file, Buffer.from(data, "base64"))
  }
  close() { this.ws.close() }
}

// --- 1. First-page bundle check (no browser required) ---

async function checkFirstPageBundle() {
  // Baseline: Bun.build without splitting, matching src/main.ts as it stands today.
  const baseline = await Bun.build({
    entrypoints: [join(REPO, "src/web/index.html")],
    minify: true,
    publicPath: "/",
    define: { "process.env.NODE_ENV": '"production"' },
  })
  need(baseline.success, "Baseline index.html build failed")
  let baseJsRaw = 0, baseJsGz = 0, baseCssRaw = 0, baseCssGz = 0
  for (const o of baseline.outputs) {
    const buf = Buffer.from(await o.arrayBuffer())
    const gz = gzipSync(buf).length
    if (o.path.endsWith(".js")) { baseJsRaw += buf.length; baseJsGz += gz }
    if (o.path.endsWith(".css")) { baseCssRaw += buf.length; baseCssGz += gz }
  }

  const t0 = performance.now()
  const prod = await bundleWeb({ dev: false })
  const prodMs = Math.round(performance.now() - t0)
  const dev = await bundleWeb({ dev: true })

  need(prod.has("/"), "Production bundle must include /")
  need(prod.get("/")!.cache === "no-cache", "Production / must use no-cache")
  need(prod.has(DIFF_WORKER_URL), `Production bundle must include ${DIFF_WORKER_URL}`)
  need(prod.get(DIFF_WORKER_URL)!.cache === "no-cache", "Worker entry must use no-cache")

  need(!dev.has("/"), "Development bundle must not include / (Bun serves it with HMR)")
  need(dev.has(DIFF_WORKER_URL), `Development bundle must include ${DIFF_WORKER_URL}`)

  const indexHtml = await prod.get("/")!.body.text()
  const entryAssets = new Set<string>()
  for (const m of indexHtml.matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
    if (m[1]) entryAssets.add(m[1])
  }

  let afterJsRaw = 0, afterJsGz = 0, afterCssRaw = 0, afterCssGz = 0
  let workerRaw = 0, workerGz = 0, workerCount = 0
  for (const [path, file] of prod) {
    need(!path.endsWith(".wasm"), `Unexpected WebAssembly file in bundle: ${path}`)
    const buf = Buffer.from(await file.body.arrayBuffer())
    const gz = gzipSync(buf).length
    if (path.startsWith(DIFF_WORKER_PREFIX)) {
      workerCount++
      workerRaw += buf.length
      workerGz += gz
      continue
    }
    if (path !== "/" && path.endsWith(".js")) {
      need(file.cache.includes("immutable"), `Hashed JS chunk ${path} must be immutable`)
    }
    if (entryAssets.has(path)) {
      if (path.endsWith(".js")) {
        afterJsRaw += buf.length
        afterJsGz += gz
        const text = buf.toString("utf8")
        need(!text.includes("diffs-container"), `First-page entry ${path} contains diffs-container`)
        need(!text.includes("@pierre/diffs"), `First-page entry ${path} contains @pierre/diffs`)
        need(!text.includes("ichor-dark"), `First-page entry ${path} contains diff theme`)
        need(!text.includes("shiki"), `First-page entry ${path} contains shiki`)
      }
      if (path.endsWith(".css")) {
        afterCssRaw += buf.length
        afterCssGz += gz
      }
    }
  }

  const deltaGz = (afterJsGz + afterCssGz) - (baseJsGz + baseCssGz)
  need(deltaGz <= 5 * 1024, `First page grew by ${deltaGz} bytes gzipped (limit 5120 bytes)`)

  console.log(
    `Bundle check PASS (${prodMs}ms): first page JS ${(afterJsRaw / 1024).toFixed(1)} KB (${(afterJsGz / 1024).toFixed(1)} KB gz, delta ${deltaGz >= 0 ? "+" : ""}${deltaGz} B gz), CSS ${(afterCssRaw / 1024).toFixed(1)} KB (${(afterCssGz / 1024).toFixed(1)} KB gz); worker ${workerCount} files, ${(workerRaw / 1024).toFixed(1)} KB (${(workerGz / 1024).toFixed(1)} KB gz)`,
  )
}

// --- 2. Test harness page bundled via src/bundle.ts ---

function writeTestHarness(dir: string): string {
  const stylePath = join(REPO, "src/web/style.css")
  const lazyPath = join(REPO, "src/web/diff-lazy.tsx")
  const diffPath = join(REPO, "src/web/diff.tsx")

  const htmlFile = join(dir, "index.html")
  const appFile = join(dir, "harness.tsx")
  symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"))

  writeFileSync(
    htmlFile,
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Ichor Diff Library Test</title>
<style>
  .test-shell { display: flex; flex-direction: column; height: 100dvh; background: var(--ground); color: var(--text); }
  .test-bar { flex: none; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 10px 14px; border-bottom: 1px solid var(--seam); background: var(--plate); }
  .test-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 14px; }
  .test-stack { display: grid; gap: 14px; max-width: 1180px; margin: 0 auto; }
  .test-section { display: grid; gap: 8px; }
  .test-section h2 { font-size: 13px; color: var(--dim); text-transform: uppercase; letter-spacing: .04em; }
</style>
</head>
<body><div id="root"></div><script type="module" src="./harness.tsx"></script></body>
</html>`,
  )

  writeFileSync(
    appFile,
    `import { useState, useRef } from "react"
import { createRoot } from "react-dom/client"
import ${JSON.stringify(stylePath)}
import { DiffFile, DiffList, DiffBlock, setDiffModuleLoader, type DiffListItem, type LoadDiffFiles } from ${JSON.stringify(lazyPath)}

// Build a 120-line file with two hunks separated by 70 unchanged lines so folded context can expand.
const EXPAND_OLD_LINES = Array.from({ length: 120 }, (_, i) =>
  \`export const item\${i + 1} = \${i + 1} // unchanged line \${i + 1}\`
)
const EXPAND_NEW_LINES = [...EXPAND_OLD_LINES]
EXPAND_NEW_LINES[4] = \`export const item5 = 500 // updated greeting value\`
EXPAND_NEW_LINES[5] = \`export const extraLabel = "crimson silver"\`
EXPAND_NEW_LINES[94] = \`export const item95 = 950 // updated footer value\`

const PATCH_EXPAND = [
  "diff --git a/src/sample.ts b/src/sample.ts",
  "index 1111111..2222222 100644",
  "--- a/src/sample.ts",
  "+++ b/src/sample.ts",
  "@@ -2,7 +2,7 @@",
  " " + EXPAND_OLD_LINES[1],
  " " + EXPAND_OLD_LINES[2],
  " " + EXPAND_OLD_LINES[3],
  "-" + EXPAND_OLD_LINES[4],
  "-" + EXPAND_OLD_LINES[5],
  "+" + EXPAND_NEW_LINES[4],
  "+" + EXPAND_NEW_LINES[5],
  " " + EXPAND_OLD_LINES[6],
  " " + EXPAND_OLD_LINES[7],
  "@@ -92,6 +92,6 @@",
  " " + EXPAND_OLD_LINES[91],
  " " + EXPAND_OLD_LINES[92],
  " " + EXPAND_OLD_LINES[93],
  "-" + EXPAND_OLD_LINES[94],
  "+" + EXPAND_NEW_LINES[94],
  " " + EXPAND_OLD_LINES[95],
  " " + EXPAND_OLD_LINES[96],
  "",
].join("\\n")

const loadExpandFiles: LoadDiffFiles = async () => ({
  oldText: EXPAND_OLD_LINES.join("\\n") + "\\n",
  newText: EXPAND_NEW_LINES.join("\\n") + "\\n",
})

// HTML in both file name and code lines — must remain literal text, never execute or inject elements.
const PATCH_HTML = [
  'diff --git a/src/<img src=x onerror=window.__xss=1>.ts b/src/<img src=x onerror=window.__xss=1>.ts',
  "new file mode 100644",
  "--- /dev/null",
  '+++ b/src/<img src=x onerror=window.__xss=1>.ts',
  "@@ -0,0 +1,4 @@",
  '+const raw = "<script>window.__xss = 2</script>"',
  '+const tag = "<img src=x onerror=window.__xss=3>"',
  '+export function renderSafe(v: string) { return v.replace(/</g, "&lt;") }',
  '+// <svg onload=window.__xss=4></svg>',
  "",
].join("\\n")

// Unsupported language extension — must render as text with zero console errors.
const PATCH_UNKNOWN_LANG = [
  "diff --git a/legacy/calc.cobol b/legacy/calc.cobol",
  "--- a/legacy/calc.cobol",
  "+++ b/legacy/calc.cobol",
  "@@ -1,2 +1,2 @@",
  "-       DISPLAY 'OLD'.",
  "+       DISPLAY 'NEW'.",
  "        STOP RUN.",
  "",
].join("\\n")

// 20,000-line new file to test virtualization inside a scrolling element.
function buildHugePatch(lineCount: number): string {
  const out = [
    "diff --git a/src/huge-generated.ts b/src/huge-generated.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/huge-generated.ts",
    \`@@ -0,0 +1,\${lineCount} @@\`,
  ]
  for (let i = 1; i <= lineCount; i++) {
    out.push(\`+export const line_\${i}: number = \${i * 2} // row \${i}\`)
  }
  out.push("")
  return out.join("\\n")
}

const PATCH_BROKEN = "not a real diff\\n@@ -abc +def @@\\n<<< broken >>>"
const BLOCK_HEADERLESS = [
  ' const host = "127.0.0.1"',
  '-const port = 4100',
  '+const port = 4200',
  ' export { host, port }',
].join("\\n")
const BLOCK_BROKEN = "just some plain words\\nwith no diff headers"

function Harness() {
  const [mode, setMode] = useState<"main" | "huge" | "fail-lazy" | "fail-worker" | "empty">("main")
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified")
  const [wrap, setWrap] = useState(false)
  const [folded, setFolded] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)

  const listItems: DiffListItem[] = [
    {
      id: "sample",
      patch: PATCH_EXPAND,
      folded,
      markedLine: 5,
      loadFiles: loadExpandFiles,
    },
    {
      id: "html-xss",
      patch: PATCH_HTML,
    },
    {
      id: "unknown-lang",
      patch: PATCH_UNKNOWN_LANG,
    },
    {
      id: "broken",
      patch: PATCH_BROKEN,
    },
  ]

  const hugeItems: DiffListItem[] = mode === "huge"
    ? [{ id: "huge-20k", patch: buildHugePatch(20_000) }]
    : []

  // Expose deterministic test controls on window for CDP.
  ;(window as any).__test = {
    setMode,
    setDiffStyle,
    setWrap,
    setFolded,
    async testLazyFailure() {
      let failedOnce = false
      setDiffModuleLoader(async () => {
        if (!failedOnce) {
          failedOnce = true
          throw new Error("Simulated chunk 404 after deploy")
        }
        return await import(${JSON.stringify(diffPath)})
      })
      setMode("fail-lazy")
    },
    async testWorkerFallback() {
      setMode("empty")
      await new Promise(r => setTimeout(r, 150))
      const mod = await import(${JSON.stringify(diffPath)})
      mod.setDiffWorkerUrl("/does-not-exist-worker.js")
      setMode("fail-worker")
    },
  }

  return (
    <div className="test-shell">
      <div className="test-bar">
        <strong>Changes</strong>
        <button id="btn-unified" type="button" className={diffStyle === "unified" ? "go" : undefined} onClick={() => setDiffStyle("unified")}>Unified</button>
        <button id="btn-split" type="button" className={diffStyle === "split" ? "go" : undefined} onClick={() => setDiffStyle("split")}>Split</button>
        <button id="btn-wrap" type="button" onClick={() => setWrap(w => !w)}>{wrap ? "Unwrap" : "Wrap"}</button>
        <button id="btn-fold" type="button" onClick={() => setFolded(f => !f)}>{folded ? "Unfold" : "Fold"}</button>
      </div>
      <div className="test-scroll" ref={scrollRef} id="scroller">
        <div className="test-stack">
          {mode === "main" && (
            <>
              <section className="test-section" id="sec-list">
                <h2>Files</h2>
                <DiffList items={listItems} style={diffStyle} wrap={wrap} />
              </section>
              <section className="test-section" id="sec-blocks">
                <h2>Diff blocks in text</h2>
                <div id="block-headerless"><DiffBlock text={BLOCK_HEADERLESS} lang="typescript" wrap={wrap} /></div>
                <div id="block-broken"><DiffBlock text={BLOCK_BROKEN} wrap={wrap} /></div>
              </section>
            </>
          )}
          {mode === "huge" && (
            <section className="test-section" id="sec-huge">
              <h2>20,000-line virtualized file</h2>
              <DiffList items={hugeItems} style={diffStyle} wrap={wrap} />
            </section>
          )}
          {mode === "fail-lazy" && (
            <section className="test-section" id="sec-fail-lazy">
              <DiffFile patch={PATCH_HTML} style="unified" />
            </section>
          )}
          {mode === "fail-worker" && (
            <section className="test-section" id="sec-fail-worker">
              <DiffFile patch={PATCH_EXPAND} style="unified" />
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

createRoot(document.getElementById("root")!).render(<Harness />)
`,
  )

  return htmlFile
}

// --- 3. Real browser verification under src/main.ts CSP ---

async function checkInBrowser(writeShots: boolean, shotsDir: string) {
  const chromeBin = findChromium()
  if (!chromeBin) {
    console.log("SKIP browser checks: headless Chromium not found via findChromium()")
    return
  }

  const csp = readMainCsp()
  const tmp = mkdtempSync(join(tmpdir(), "ichor-diff-lib-"))
  if (writeShots) mkdirSync(shotsDir, { recursive: true })

  let server: ReturnType<typeof Bun.serve> | undefined
  let chromeProc: ReturnType<typeof Bun.spawn> | undefined

  try {
    const htmlEntry = writeTestHarness(tmp)
    const files = await bundleWeb({ dev: false, entry: htmlEntry })
    const port = await freePort()
    const baseUrl = `http://127.0.0.1:${port}`

    const requests: { path: string; bytes: number; gz: number }[] = []
    server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      async fetch(r) {
        const url = new URL(r.url)
        const file = files.get(url.pathname)
        if (!file) return new Response("Nothing here.", { status: 404, headers: { "content-security-policy": csp } })
        const buf = Buffer.from(await file.body.arrayBuffer())
        requests.push({ path: url.pathname, bytes: buf.length, gz: gzipSync(buf).length })
        return new Response(buf, {
          headers: {
            "content-type": file.body.type,
            "cache-control": file.cache,
            "content-security-policy": csp,
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "referrer-policy": "same-origin",
            "cross-origin-opener-policy": "same-origin",
            "cross-origin-resource-policy": "same-origin",
          },
        })
      },
    })

    const cdpPort = await freePort()
    const isShell = chromeBin.includes("headless-shell") || chromeBin.endsWith("headless_shell")
    chromeProc = Bun.spawn([
      chromeBin,
      ...(isShell ? [] : ["--headless=new"]),
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${join(tmp, "chrome-profile")}`,
      "about:blank",
    ], { stdout: "ignore", stderr: "pipe" })

    let pageWs = ""
    for (let i = 0; i < 120; i++) {
      try {
        const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as { type: string; webSocketDebuggerUrl?: string }[]
        const page = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
        if (page?.webSocketDebuggerUrl) { pageWs = page.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(100)
    }
    need(pageWs, "Could not connect to headless Chromium CDP")

    const cdp = new CDP(pageWs)
    await cdp.ready()
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("Network.enable")

    const consoleErrors: string[] = []
    const externalRequests: string[] = []
    let ignoreConsole = false

    cdp.on("Runtime.consoleAPICalled", p => {
      if (ignoreConsole) return
      if (p.type === "error" || p.type === "warning") {
        const txt = (p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ")
        consoleErrors.push(`console.${p.type}: ${txt}`)
      }
    })
    cdp.on("Runtime.exceptionThrown", p => {
      if (ignoreConsole) return
      consoleErrors.push(`exception: ${p.exceptionDetails?.text ?? ""} ${p.exceptionDetails?.exception?.description ?? ""}`)
    })
    cdp.on("Network.requestWillBeSent", p => {
      const reqUrl: string = p.request?.url ?? ""
      if (!reqUrl || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:") || reqUrl === "about:blank") return
      if (!reqUrl.startsWith(baseUrl)) externalRequests.push(reqUrl)
    })

    async function waitFor(expr: string, label: string, ms = 15_000) {
      const end = Date.now() + ms
      while (Date.now() < end) {
        if (await cdp.eval<boolean>(`Boolean(${expr})`)) return
        await Bun.sleep(80)
      }
      throw new Error(`Timed out waiting for: ${label}`)
    }

    // 1. Desktop 1280px, dark mode
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await cdp.send("Page.navigate", { url: `${baseUrl}/` })

    // Wait for syntax highlighting tokens to arrive from the Web Worker in sample.ts.
    await waitFor(`(() => {
      const host = document.querySelector('[data-diff-id="sample"] diffs-container');
      const spans = host?.shadowRoot?.querySelectorAll('[data-line] span[style*="--diffs-token"]') ?? [];
      return spans.length >= 6;
    })()`, "syntax-coloured tokens from worker")

    // Verify worker requests happened and at most 2 workers were created.
    const workerReqs = requests.filter(r => r.path === DIFF_WORKER_URL)
    need(workerReqs.length >= 1 && workerReqs.length <= 2, `Expected 1..2 worker requests, saw ${workerReqs.length}`)

    // Verify unified mode, word-level diffs, marked line, i18n plain words, broken patch fallback, HTML safety, DiffBlock.
    const unifiedCheck = await cdp.eval<{
      diffType: string | null
      wordSpans: number
      selectedLines: number
      separatorText: string
      htmlHeaderText: string
      htmlCodeText: string
      xss: unknown
      brokenText: string
      headerlessBlockLines: number
      brokenBlockText: string
      unknownLangLines: number
    }>(`(() => {
      const sample = document.querySelector('[data-diff-id="sample"] diffs-container')?.shadowRoot;
      const htmlHost = document.querySelector('[data-diff-id="html-xss"] diffs-container')?.shadowRoot;
      const unknownHost = document.querySelector('[data-diff-id="unknown-lang"] diffs-container')?.shadowRoot;
      const headerlessHost = document.querySelector('#block-headerless diffs-container')?.shadowRoot;
      return {
        diffType: sample?.querySelector('[data-diff]')?.getAttribute('data-diff-type') ?? null,
        wordSpans: sample?.querySelectorAll('[data-diff-span]').length ?? 0,
        selectedLines: sample?.querySelectorAll('[data-selected-line]').length ?? 0,
        separatorText: [...(sample?.querySelectorAll('[data-separator-content]') ?? [])].map(e => e.textContent?.trim() || '').join(' | '),
        htmlHeaderText: htmlHost?.querySelector('[data-title]')?.textContent?.trim() ?? '',
        htmlCodeText: [...(htmlHost?.querySelectorAll('[data-line]') ?? [])].map(e => e.textContent || '').join('\\n'),
        xss: window.__xss ?? null,
        brokenText: document.querySelector('[data-diff-id="broken"] .ichor-diff-plain')?.textContent?.trim() ?? '',
        headerlessBlockLines: headerlessHost?.querySelectorAll('[data-line]').length ?? 0,
        brokenBlockText: document.querySelector('#block-broken .ichor-diff-plain')?.textContent?.trim() ?? '',
        unknownLangLines: unknownHost?.querySelectorAll('[data-line]').length ?? 0,
      };
    })()`)

    need(unifiedCheck.diffType === "single" || unifiedCheck.diffType === "unified", `Expected unified diff, got ${unifiedCheck.diffType}`)
    need(unifiedCheck.wordSpans >= 2, `Expected word-level diff spans, got ${unifiedCheck.wordSpans}`)
    need(unifiedCheck.selectedLines >= 1, `Expected marked line [data-selected-line], got ${unifiedCheck.selectedLines}`)
    need(
      unifiedCheck.separatorText.includes("lines that did not change"),
      `Expected Ichor i18n separator text, got: ${JSON.stringify(unifiedCheck.separatorText)}`,
    )
    need(unifiedCheck.xss === null, `HTML injection triggered XSS: ${unifiedCheck.xss}`)
    need(unifiedCheck.htmlHeaderText.includes("<img src=x onerror=window.__xss=1>.ts"), `HTML filename not preserved as literal text: ${unifiedCheck.htmlHeaderText}`)
    need(unifiedCheck.htmlCodeText.includes("<script>window.__xss = 2</script>"), `HTML code not preserved as literal text: ${unifiedCheck.htmlCodeText}`)
    need(unifiedCheck.brokenText.includes("not a real diff"), `Broken patch did not fall back to plain text: ${unifiedCheck.brokenText}`)
    need(unifiedCheck.headerlessBlockLines >= 4, `Headerless DiffBlock did not render diff lines: ${unifiedCheck.headerlessBlockLines}`)
    need(unifiedCheck.brokenBlockText.includes("just some plain words"), `Broken DiffBlock did not fall back to plain text: ${unifiedCheck.brokenBlockText}`)
    need(unifiedCheck.unknownLangLines >= 2, `Unsupported language file failed to render as text: ${unifiedCheck.unknownLangLines}`)

    // Verify no <img> or <script> was injected inside html-xss shadow DOM.
    const injectedNodes = await cdp.eval<number>(`(() => {
      const sr = document.querySelector('[data-diff-id="html-xss"] diffs-container')?.shadowRoot;
      return (sr?.querySelectorAll('img, script')?.length ?? 0);
    })()`)
    need(injectedNodes === 0, `Unexpected img/script elements inside diff shadow root: ${injectedNodes}`)

    // Measure actual rendered WCAG contrast in DARK mode across normal, addition, deletion, word-emphasis, and gutter.
    const contrastExpr = `(() => {
      function parseRgb(s) {
        const m = s.match(/rgba?\\((\\d+(?:\\.\\d+)?)[,\\s]+(\\d+(?:\\.\\d+)?)[,\\s]+(\\d+(?:\\.\\d+)?)(?:[,\\/\\s]+(\\d+(?:\\.\\d+)?))?\\)/);
        if (!m) return null;
        return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
      }
      function blend(fg, bg) {
        const a = fg[3];
        return [fg[0]*a + bg[0]*(1-a), fg[1]*a + bg[1]*(1-a), fg[2]*a + bg[2]*(1-a), 1];
      }
      function lum([r, g, b]) {
        const c = [r, g, b].map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
      }
      function cr(a, b) {
        const l1 = lum(a), l2 = lum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }
      const sr = document.querySelector('[data-diff-id="sample"] diffs-container')?.shadowRoot;
      if (!sr) return { ok: false, min: 0, worst: 'missing shadowRoot' };
      const preBg = parseRgb(getComputedStyle(sr.querySelector('pre')).backgroundColor) || [10,11,14,1];
      let min = 99, worst = '', checked = 0;
      for (const line of sr.querySelectorAll('[data-line]')) {
        let lineBg = parseRgb(getComputedStyle(line).backgroundColor) || preBg;
        if (lineBg[3] < 1) lineBg = blend(lineBg, preBg);
        for (const sp of line.querySelectorAll('span')) {
          if (!sp.textContent?.trim()) continue;
          let bg = lineBg;
          const ds = sp.closest('[data-diff-span]');
          if (ds) {
            const dsBg = parseRgb(getComputedStyle(ds).backgroundColor);
            if (dsBg && dsBg[3] > 0) bg = dsBg[3] < 1 ? blend(dsBg, lineBg) : dsBg;
          }
          const fg = parseRgb(getComputedStyle(sp).color);
          if (!fg) continue;
          const r = cr(fg, bg);
          checked++;
          if (r < min) { min = r; worst = sp.textContent.trim().slice(0, 20) + ' ' + getComputedStyle(sp).color + ' on ' + bg.slice(0,3).map(Math.round).join(','); }
        }
      }
      for (const num of sr.querySelectorAll('[data-column-number]')) {
        if (!num.textContent?.trim()) continue;
        let bg = parseRgb(getComputedStyle(num).backgroundColor) || preBg;
        if (bg[3] < 1) bg = blend(bg, preBg);
        const fg = parseRgb(getComputedStyle(num).color);
        if (!fg) continue;
        const r = cr(fg, bg);
        checked++;
        if (r < min) { min = r; worst = 'gutter ' + num.textContent.trim() + ' ' + getComputedStyle(num).color + ' on ' + bg.slice(0,3).map(Math.round).join(','); }
      }
      return { ok: checked > 10 && min >= 4.5, min: Number(min.toFixed(2)), worst, checked };
    })()`

    const darkContrast = await cdp.eval<{ ok: boolean; min: number; worst: string; checked: number }>(contrastExpr)
    need(darkContrast.ok, `Dark mode contrast < 4.5: ${JSON.stringify(darkContrast)}`)

    // 2. Expand folded unchanged lines (hunk separator 1, between the two hunks) via loadDiffFiles!
    const beforeLines = await cdp.eval<number>(`document.querySelector('[data-diff-id="sample"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0`)
    await cdp.eval(`(() => {
      const sr = document.querySelector('[data-diff-id="sample"] diffs-container')?.shadowRoot;
      const btn = sr?.querySelector('[data-expand-index="1"] [data-expand-button]') ?? sr?.querySelector('[data-expand-button]');
      if (!btn) throw new Error('No expand button found');
      btn.click();
    })()`)
    await waitFor(`(document.querySelector('[data-diff-id="sample"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) > ${beforeLines + 5}`, "expanded folded unchanged lines")
    const afterLines = await cdp.eval<number>(`document.querySelector('[data-diff-id="sample"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0`)
    need(afterLines > beforeLines + 5, `Expanding folded lines failed: before=${beforeLines}, after=${afterLines}`)

    // Capture dark desktop shot (unified + expanded)
    const darkUnifiedPng = join(tmp, "dark-unified.png")
    if (writeShots) await cdp.shot(darkUnifiedPng)

    // 3. Switch to split view at 1280 px
    await cdp.eval(`document.querySelector('#btn-split').click()`)
    await waitFor(`document.querySelector('[data-diff-id="sample"] diffs-container')?.shadowRoot?.querySelector('[data-diff]')?.getAttribute('data-diff-type') === 'split'`, "split view rendered")
    await Bun.sleep(150)
    const darkSplitPng = join(tmp, "dark-split.png")
    if (writeShots) await cdp.shot(darkSplitPng)

    // 4. Emulate a light device (1280 px): Ichor is always dark, so theme stays dark and contrast stays >= 4.5
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await Bun.sleep(200)
    const staysDarkDesk = await cdp.eval<string | null>(`document.querySelector('[data-diff-id="sample"] .ichor-diff')?.getAttribute('data-theme')`)
    need(staysDarkDesk === "dark", `Diff switched away from dark on a light device: ${staysDarkDesk}`)
    const lightContrast = await cdp.eval<{ ok: boolean; min: number; worst: string; checked: number }>(contrastExpr)
    need(lightContrast.ok, `Contrast on light device < 4.5: ${JSON.stringify(lightContrast)}`)
    const lightSplitPng = join(tmp, "light-split.png")
    if (writeShots) await cdp.shot(lightSplitPng)

    // 5. Phone width 390 px (unified, dark & light device preference) — ensure zero page horizontal overflow
    await cdp.eval(`document.querySelector('#btn-unified').click()`)
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await waitFor(`document.querySelector('[data-diff-id="sample"] .ichor-diff')?.getAttribute('data-theme') === 'dark'`, "phone dark theme")
    await Bun.sleep(200)
    const phoneOverflowDark = await cdp.eval<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)
    need(!phoneOverflowDark, "390px dark layout overflowed horizontally")
    const phoneDarkPng = join(tmp, "phone-dark.png")
    if (writeShots) await cdp.shot(phoneDarkPng)

    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await Bun.sleep(200)
    const staysDarkPhone = await cdp.eval<string | null>(`document.querySelector('[data-diff-id="sample"] .ichor-diff')?.getAttribute('data-theme')`)
    need(staysDarkPhone === "dark", `Phone diff switched away from dark on a light device: ${staysDarkPhone}`)
    const phoneOverflowLight = await cdp.eval<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)
    need(!phoneOverflowLight, "390px light-device layout overflowed horizontally")
    const phoneLightPng = join(tmp, "phone-light.png")
    if (writeShots) await cdp.shot(phoneLightPng)

    // 6. 20,000-line file virtualized inside the scrolling element (#scroller): < 1,500 lines in DOM!
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await cdp.eval(`window.__test.setMode("huge")`)
    await waitFor(`(document.querySelector('[data-diff-id="huge-20k"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) > 20`, "20k-line file rendered")
    await Bun.sleep(250)
    const hugeTopCount = await cdp.eval<number>(`document.querySelector('[data-diff-id="huge-20k"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0`)
    need(hugeTopCount > 20 && hugeTopCount < 1500, `Expected 20..1499 DOM lines for 20,000-line file at top, got ${hugeTopCount}`)

    // Scroll halfway down #scroller and verify new lines render while DOM line count stays < 1,500!
    await cdp.eval(`(() => {
      const sc = document.querySelector('#scroller');
      sc.scrollTop = Math.floor(sc.scrollHeight / 2);
    })()`)
    await waitFor(`(() => {
      const sr = document.querySelector('[data-diff-id="huge-20k"] diffs-container')?.shadowRoot;
      const lines = [...(sr?.querySelectorAll('[data-line]') ?? [])];
      return lines.some(l => (l.textContent || '').includes('line_10'));
    })()`, "scrolled 20k-line file rendered middle lines")
    const hugeMidCount = await cdp.eval<number>(`document.querySelector('[data-diff-id="huge-20k"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0`)
    need(hugeMidCount > 20 && hugeMidCount < 1500, `Expected 20..1499 DOM lines after scroll, got ${hugeMidCount}`)

    // Assert zero console errors and zero external requests across all normal operations!
    need(consoleErrors.length === 0, `Browser console was not empty:\n${consoleErrors.join("\n")}`)
    need(externalRequests.length === 0, `Unexpected external network requests:\n${externalRequests.join("\n")}`)

    // Compute what was transferred over the network when opening changes (unique paths).
    const seenPaths = new Map<string, { bytes: number; gz: number }>()
    for (const r of requests) if (!seenPaths.has(r.path)) seenPaths.set(r.path, { bytes: r.bytes, gz: r.gz })
    let loadedRaw = 0, loadedGz = 0
    for (const v of seenPaths.values()) { loadedRaw += v.bytes; loadedGz += v.gz }

    // 7. Lazy-load failure recovery button & worker-failure main-thread fallback
    // (Simulated errors are expected here, so mute expected React error-boundary logging.)
    ignoreConsole = true
    await cdp.eval(`window.__test.testLazyFailure()`)
    await waitFor(`document.querySelector('#sec-fail-lazy [role="alert"] button')`, "lazy failure retry button")
    await cdp.eval(`document.querySelector('#sec-fail-lazy [role="alert"] button').click()`)
    await waitFor(`(document.querySelector('#sec-fail-lazy diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) >= 3`, "lazy retry recovered diff")

    await cdp.eval(`window.__test.testWorkerFallback()`)
    await waitFor(`(() => {
      const sr = document.querySelector('#sec-fail-worker diffs-container')?.shadowRoot;
      return (sr?.querySelectorAll('[data-line] span[style*="--diffs-token"]').length ?? 0) >= 4;
    })()`, "main-thread fallback syntax colours when worker fails")

    // Verify still zero external requests even during failure recovery.
    need(externalRequests.length === 0, `Unexpected external requests during fallback:\n${externalRequests.join("\n")}`)

    if (writeShots) {
      const compose = async (outFile: string, title: string, panels: { label: string; file: string; w: number; h: number }[], cols: number) => {
        const gap = 20, pad = 24, headH = 44, labelH = 26
        const rows = Math.ceil(panels.length / cols)
        const maxW = Math.max(...panels.map(p => p.w))
        const maxH = Math.max(...panels.map(p => p.h))
        const totalW = pad * 2 + cols * maxW + (cols - 1) * gap
        const totalH = pad * 2 + headH + rows * (maxH + labelH) + (rows - 1) * gap
        const html = `<!doctype html><meta charset="utf-8"><style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          html, body { background: #111318; color: #eceef3; font: 14px/1.3 system-ui, sans-serif; overflow: hidden; }
          body { width: ${totalW}px; height: ${totalH}px; padding: ${pad}px; display: grid; gap: 12px; align-content: start; }
          h1 { font-size: 16px; font-weight: 650; height: 32px; display: flex; align-items: center; }
          .grid { display: grid; grid-template-columns: repeat(${cols}, ${maxW}px); gap: ${gap}px; }
          figure { display: grid; gap: 6px; }
          figcaption { font-size: 12.5px; color: #969cab; font-weight: 600; height: 20px; }
          img { width: ${maxW}px; height: ${maxH}px; object-fit: cover; object-position: top; border-radius: 12px; border: 1px solid #2b2f3a; display: block; }
        </style><body><h1>${title}</h1><div class="grid">${panels.map(p =>
          `<figure><figcaption>${p.label}</figcaption><img src="${pathToFileURL(p.file).href}"></figure>`
        ).join("")}</div></body>`
        const f = join(tmp, `sheet-${Math.random().toString(36).slice(2)}.html`)
        writeFileSync(f, html)
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: totalW, height: totalH, deviceScaleFactor: 1, mobile: false })
        await cdp.send("Page.navigate", { url: pathToFileURL(f).href })
        await Bun.sleep(250)
        await cdp.shot(outFile)
        console.log(`SHOT ${outFile}`)
      }

      await compose(
        join(shotsDir, "q15-3-diff-desktop.png"),
        "@pierre/diffs 1.7.3 in Ichor colours — Split dark & light (1280 px)",
        [
          { label: "Dark split (1280×860)", file: darkSplitPng, w: 1024, h: 688 },
          { label: "Light split (1280×860)", file: lightSplitPng, w: 1024, h: 688 },
        ],
        1,
      )
      await compose(
        join(shotsDir, "q15-3-diff-phone.png"),
        "@pierre/diffs 1.7.3 in Ichor colours — Phone unified dark & light (390 px)",
        [
          { label: "Dark unified (390×844)", file: phoneDarkPng, w: 390, h: 844 },
          { label: "Light unified (390×844)", file: phoneLightPng, w: 390, h: 844 },
        ],
        2,
      )
    }

    cdp.close()
    console.log(
      `Browser check PASS: unified+split, word diffs=${unifiedCheck.wordSpans}, expanded=${beforeLines}->${afterLines} lines, 20k-line DOM=${hugeTopCount}/${hugeMidCount} lines, contrast dark=${darkContrast.min}:1 light=${lightContrast.min}:1, workers=${workerReqs.length}, loaded=${seenPaths.size} files (${(loadedRaw / 1024).toFixed(1)} KB raw / ${(loadedGz / 1024).toFixed(1)} KB gz), console empty, 0 external requests`,
    )
  } finally {
    try { server?.stop(true) } catch {}
    try { chromeProc?.kill() } catch {}
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

const args = process.argv.slice(2)
const shotIdx = args.indexOf("--shots")
const writeShots = shotIdx >= 0
const shotsDir = writeShots && args[shotIdx + 1] && !args[shotIdx + 1]!.startsWith("-")
  ? resolve(args[shotIdx + 1]!)
  : join(process.env.HOME || homedir(), "ichor", "shots")

await checkFirstPageBundle()
await checkInBrowser(writeShots, shotsDir)
