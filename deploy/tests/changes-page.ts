/**
 * Verifies src/web/changes.tsx and src/web/changes.css:
 * 1. ChangeCount tree-shaking check: importing ChangeCount pulls zero @pierre/diffs / shiki code.
 * 2. Static SSR HTML checks (renderToStaticMarkup) for all states around the lines:
 *    loading, error/no connection + retry, empty, server notes, too much to show, uncommitted banner,
 *    commit short hash, missing path, changed/renamed/deleted/large/generated/hidden/binary/image files,
 *    XSS escaping in filenames & paths, pure tree & search helpers, and zero T3 Code mentions.
 * 3. Real Chromium test (using findChromium from deploy/logo-shots.ts; skips cleanly when absent):
 *    mounts ChangesView with changesRoute over a real local bare Git repository, bundled by src/bundle.ts
 *    and served with the exact Content-Security-Policy of src/main.ts.
 *    Verifies 390 px and 1280 px in dark and light: zero sideways scrolling, huge 24,000-line file
 *    virtualized (< 1,500 DOM lines, no pause > 200 ms while scrolling, whole=false has no expand button,
 *    second part loads on button click), folded unchanged lines open via /text and fit, find words +
 *    find file + copy path + localStorage prefs work, deep-link path/line & missing path work,
 *    <img onerror> in file content and filename stays inert text, empty console, zero external requests.
 *
 * Usage: bun deploy/tests/changes-page.ts [--shots [dir]]
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { deflateSync } from "node:zlib"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { bundleWeb } from "../../src/bundle.ts"
import type { ChangeFile, ChangeFilePatch, ChangesSummary, ChangesViews } from "../../src/changes.ts"
import {
  buildFileTree,
  ChangeCount,
  ChangesView,
  searchLoadedPatches,
} from "../../src/web/changes.tsx"
import { spawnSandboxedChrome } from "../browser-harness.ts"
import { findChromium } from "../logo-shots.ts"

const REPO = resolve(import.meta.dir, "../..")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

// Re-exec in an isolated HOME/ICHOR_HOME/T3CODE_HOME when invoked directly so we never touch real user state.
if (!process.env.ICHOR_CHANGES_PAGE_ISOLATED) {
  const args = process.argv.slice(2)
  const shotIdx = args.indexOf("--shots")
  const forwardedArgs = [...args]
  if (shotIdx >= 0) {
    const next = args[shotIdx + 1]
    const resolvedShots = next && !next.startsWith("-")
      ? resolve(next)
      : join(process.env.HOME || homedir(), "ichor", "shots")
    if (next && !next.startsWith("-")) forwardedArgs[shotIdx + 1] = resolvedShots
    else forwardedArgs.splice(shotIdx + 1, 0, resolvedShots)
  }
  const iso = mkdtempSync(join(tmpdir(), "ichor-changes-page-iso-"))
  let exit = 1
  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path, ...forwardedArgs], {
      cwd: REPO,
      stdout: "inherit",
      stderr: "inherit",
      env: {
        PATH: process.env.PATH!,
        HOME: iso,
        TMPDIR: tmpdir(),
        ICHOR_HOME: `${iso}/ichor`,
        T3CODE_HOME: `${iso}/t3`,
        ICHOR_CHANGES_PAGE_ISOLATED: "1",
        ...(process.env.ICHOR_CHROME && { ICHOR_CHROME: process.env.ICHOR_CHROME }),
        ...(process.env.PLAYWRIGHT_BROWSERS_PATH && { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH }),
      },
    })
    exit = child.exitCode ?? 1
  } finally {
    rmSync(iso, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  process.exit(exit)
}

// --- Minimal real PNG generator (for crisp Before/After pictures in the bare repo & screenshots) ---

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, "ascii")
  const body = Buffer.concat([tag, Buffer.from(data)])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

function makePng(w: number, h: number, bg: [number, number, number], accent: [number, number, number]): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1)
    raw[row] = 0
    for (let x = 0; x < w; x++) {
      const px = row + 1 + x * 4
      const dx = Math.abs(x - w / 2)
      const dy = Math.abs(y - h / 2)
      const inDiamond = dx + dy < Math.min(w, h) * 0.34
      const c = inDiamond ? accent : bg
      raw[px] = c[0]
      raw[px + 1] = c[1]
      raw[px + 2] = c[2]
      raw[px + 3] = 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", new Uint8Array(0)),
  ])
}

// --- Part 1: Bundle check for ChangeCount & Static SSR HTML checks ---

async function checkChangeCountBundle() {
  const dir = mkdtempSync(join(tmpdir(), "ichor-changecount-"))
  try {
    const entry = join(dir, "entry.tsx")
    writeFileSync(
      entry,
      `import { ChangeCount } from ${JSON.stringify(join(REPO, "src/web/changes.tsx"))}\nexport { ChangeCount }\n`,
    )
    const built = await Bun.build({
      entrypoints: [entry],
      splitting: true,
      minify: true,
      external: ["react", "react-dom", "react/jsx-runtime"],
    })
    need(built.success, "ChangeCount bundle failed")
    const entryOut = built.outputs.find(o => o.kind === "entry-point")
    need(entryOut, "ChangeCount bundle produced no entry-point")
    const code = await entryOut.text()
    need(!code.includes("@pierre/diffs"), "ChangeCount entry pulled in @pierre/diffs")
    need(!code.includes("diffs-container"), "ChangeCount entry pulled in diffs-container")
    need(!code.includes("shiki"), "ChangeCount entry pulled in shiki")
    need(!code.includes("ichor-dark"), "ChangeCount entry pulled in diff themes")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function checkStaticSsr() {
  // ChangeCount rendering
  const countHtml = renderToStaticMarkup(createElement(ChangeCount, { added: 12, removed: 3 }))
  need(countHtml.includes("+12") && countHtml.includes("-3"), `ChangeCount missing +12 -3: ${countHtml}`)
  need(countHtml.includes("12 lines added, 3 lines removed"), `ChangeCount missing plain aria-label: ${countHtml}`)
  const zeroCount = renderToStaticMarkup(createElement(ChangeCount, { added: 0, removed: 0 }))
  need(zeroCount === "", `Zero ChangeCount should render empty, got: ${zeroCount}`)

  const noop = () => {}

  // 1. Loading state
  const loadingHtml = renderToStaticMarkup(createElement(ChangesView, {
    questId: "q1",
    view: "quest",
    onPlace: noop,
  }))
  need(loadingHtml.includes("Loading changes"), "Loading state missing plain words")
  need(loadingHtml.includes('role="status"'), "Loading state missing role=status")

  // 2. Error / no connection state
  const errHtml = renderToStaticMarkup(createElement(ChangesView, {
    questId: "q1",
    view: "quest",
    onPlace: noop,
    initial: { error: "No connection. Check your connection and try again." },
  }))
  need(errHtml.includes("No connection"), "Error state missing plain message")
  need(errHtml.includes("Try again"), "Error state missing Try again button")
  need(errHtml.includes('role="alert"'), "Error state missing role=alert")

  // 3. Empty state with server note
  const emptySummary: ChangesSummary = {
    view: "quest",
    title: "Quest 1",
    mark: "m-empty",
    note: "This quest is older than this view and has no earlier delivery to compare against.",
    files: [],
    total: 0,
    added: 0,
    removed: 0,
  }
  const emptyHtml = renderToStaticMarkup(createElement(ChangesView, {
    questId: "q1",
    view: "quest",
    onPlace: noop,
    initial: { summary: emptySummary },
  }))
  need(emptyHtml.includes("Nothing was changed."), "Empty state missing plain sentence")
  need(emptyHtml.includes("older than this view"), "Empty state missing server note")

  // 4. Uncommitted ("Not saved yet") view + commit view + rich file kinds + XSS path + too much to show
  const views: ChangesViews = {
    views: [
      { id: "quest", title: "Whole quest" },
      { id: "open-1", title: "Task 1: Build view (not committed yet)" },
      { id: "task-1", title: "Task 1: Build view" },
    ],
    commits: [
      { sha: "abcdef1234567890abcdef1234567890abcdef12", title: "Add changes view", at: Date.parse("2026-06-01T10:00:00Z"), task: 1 },
    ],
  }
  const xssName = `src/<img src=x onerror="alert(1)">.ts`
  const richFiles: ChangeFile[] = [
    { path: "src/app.ts", state: "changed", added: 8, removed: 2, kind: "text" },
    { path: "src/renamed.ts", old: "src/old.ts", state: "renamed", added: 3, removed: 1, kind: "text" },
    { path: "src/removed.ts", state: "deleted", added: 0, removed: 15, kind: "text" },
    { path: "data/huge.txt", state: "changed", added: 900, removed: 0, kind: "text", large: true },
    { path: "package-lock.json", state: "changed", added: 50, removed: 10, kind: "text", generated: true },
    { path: ".env", state: "added", added: 0, removed: 0, kind: "hidden" },
    { path: "assets/data.bin", state: "added", added: 0, removed: 0, kind: "binary", size: 4096 },
    { path: "assets/logo.png", state: "changed", added: 0, removed: 0, kind: "image", size: 2048 },
    { path: "assets/added.png", state: "added", added: 0, removed: 0, kind: "image", size: 1024 },
    { path: "assets/gone.png", state: "deleted", added: 0, removed: 0, kind: "image", size: 512 },
    { path: xssName, state: "added", added: 2, removed: 0, kind: "text" },
  ]
  const richSummary: ChangesSummary = {
    view: "open-1",
    title: "Task 1: Build view (not committed yet)",
    mark: "m-rich",
    open: true,
    note: "This quest is older than this view and may also show what came to the main branch in between.",
    files: richFiles,
    total: 1250,
    added: 963,
    removed: 28,
    more: true,
  }
  const richHtml = renderToStaticMarkup(createElement(ChangesView, {
    questId: "q1",
    view: "open-1",
    path: `missing/<img onerror=1>.ts`,
    now: Date.parse("2026-06-01T12:00:00Z"),
    onPlace: noop,
    initial: { views, summary: richSummary },
  }))

  need(richHtml.includes("Not saved yet"), "Missing Not saved yet marker")
  need(richHtml.includes("can still change"), "Missing uncommitted sentence")
  need(richHtml.includes("The whole quest"), "Missing plain whole quest option")
  need(richHtml.includes("Task 1: Build view"), "Missing task option")
  need(richHtml.includes("abcdef1"), "Missing short commit number in picker")
  need(richHtml.includes("Too many files to show at once"), "Missing truncation notice for more=true")
  need(richHtml.includes("older than this view"), "Missing server note")
  need(richHtml.includes("is not in these changes"), "Missing not-in-view path notice")
  need(richHtml.includes("This file holds a key, so it is not shown."), "Missing hidden key file sentence")
  need(richHtml.includes("Binary file (4 KB)"), "Missing binary file line with size")
  need(richHtml.includes("Added — there was no earlier picture."), "Missing added picture placeholder")
  need(richHtml.includes("Large file (900 changed lines)"), "Missing large file folded reason")
  need(richHtml.includes("Generated file"), "Missing generated file folded reason")
  need(richHtml.includes("Deleted file"), "Missing deleted file folded reason")

  // Deleted image targeted by path unfolds and shows its deleted placeholder
  const deletedImgHtml = renderToStaticMarkup(createElement(ChangesView, {
    questId: "q1",
    view: "open-1",
    path: "assets/gone.png",
    now: Date.parse("2026-06-01T12:00:00Z"),
    onPlace: noop,
    initial: { views, summary: richSummary },
  }))
  need(deletedImgHtml.includes("Deleted — this picture was removed."), "Missing deleted picture placeholder when unfolded")
  need(richHtml.includes("src/old.ts") && richHtml.includes("src/renamed.ts"), "Missing rename old -> new")
  need(richHtml.includes("Copy path"), "Missing Copy path button")
  need(!richHtml.includes("<img src=x"), "Raw <img tag leaked from untrusted filename")
  need(!richHtml.includes("<img onerror"), "Raw <img tag leaked from missing path")
  need(!richHtml.includes("<a "), "Unexpected <a> link inside changes view")
  need(!/t3\s*code|t3\.codes/i.test(richHtml), "Unexpected T3 Code mention in changes view HTML")

  // 5. Commit view short hash badge beside selector
  const commitHtml = renderToStaticMarkup(createElement(ChangesView, {
    questId: "q1",
    view: "commit-abcdef1234567890abcdef1234567890abcdef12",
    now: Date.parse("2026-06-01T12:00:00Z"),
    onPlace: noop,
    initial: { views, summary: { ...richSummary, view: "commit-abcdef1234567890abcdef1234567890abcdef12", open: false } },
  }))
  need(commitHtml.includes('<code class="chg-sha"'), "Commit view missing small short-hash badge")
  need(!commitHtml.includes('class="chg-open-banner"'), "Commit view should not show uncommitted banner")

  // 5b. Multi-repo quest keeps plain whole-quest wording with repository qualifier and repo switcher
  const multiViews: ChangesViews = {
    views: [
      { id: "quest", title: "Whole quest (api)" },
      { id: "repo-web", title: "Repository: web" },
    ],
    commits: [],
  }
  const multiHtml = renderToStaticMarkup(createElement(ChangesView, {
    questId: "q1",
    view: "quest",
    now: Date.parse("2026-06-01T12:00:00Z"),
    onPlace: noop,
    initial: { views: multiViews, summary: { ...richSummary, view: "quest", open: false } },
  }))
  need(multiHtml.includes("The whole quest (api)"), "Multi-repo picker missing plain whole quest label with repo name")
  need(multiHtml.includes('aria-label="Choose repository"'), "Multi-repo changes view missing repository switcher")
  need(multiHtml.includes('data-repo-view="repo-web"') && multiHtml.includes("Repository: web"), "Multi-repo changes view missing secondary repo option")

  // 6. Pure helpers: buildFileTree & searchLoadedPatches
  const tree = buildFileTree(richFiles)
  const firstFolder = tree.findIndex(r => r.kind === "folder")
  const rootFile = tree.findIndex(r => r.kind === "file" && r.depth === 0)
  need(firstFolder >= 0 && rootFile > firstFolder, "Tree should list folders before root files")

  const samplePatches = new Map<string, ChangeFilePatch[]>([
    ["src/app.ts", [{
      path: "src/app.ts",
      whole: true,
      patch: [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -4,3 +4,4 @@",
        " const keep = 1",
        "-const oldToken = 'needle'",
        "+const newToken = 'needle needle'",
        " const end = 2",
      ].join("\n"),
    }]],
  ])
  const hits = searchLoadedPatches(richFiles, samplePatches, "NEEDLE")
  need(hits.length === 3, `Expected 3 search hits (1 deleted + 2 added), got ${hits.length}`)
  need(hits[0]!.side === "deletions" && hits[0]!.line === 5, `Unexpected first hit: ${JSON.stringify(hits[0])}`)
  need(hits[1]!.side === "additions" && hits[1]!.line === 5, `Unexpected second hit: ${JSON.stringify(hits[1])}`)

  console.log("Static SSR + ChangeCount bundle check PASS")
}

// --- Part 2: Real Chromium browser check with bare Git repo + changesRoute + src/bundle.ts + CSP ---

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
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true })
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

function sh(cwd: string, cmd: string[]) {
  const r = Bun.spawnSync(cmd, {
    cwd,
    env: {
      PATH: process.env.PATH!,
      HOME: process.env.HOME!,
      GIT_AUTHOR_NAME: "Builder",
      GIT_AUTHOR_EMAIL: "builder@example.test",
      GIT_COMMITTER_NAME: "Builder",
      GIT_COMMITTER_EMAIL: "builder@example.test",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (r.exitCode !== 0) {
    throw new Error(`Command failed (${cmd.join(" ")}): ${r.stderr.toString() || r.stdout.toString()}`)
  }
  return r.stdout.toString().trim()
}

function writeTestPage(dir: string, questId: string): string {
  const stylePath = join(REPO, "src/web/style.css")
  const countCssPath = join(REPO, "src/web/change-count.css")
  const changesPath = join(REPO, "src/web/changes.tsx")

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
<title>Ichor Changes View Test</title>
<style>
  .harness-shell { display: flex; flex-direction: column; height: 100dvh; background: var(--ground); color: var(--text); }
  .harness-top { flex: none; display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-bottom: 1px solid var(--seam); background: var(--plate); }
  .harness-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 14px; }
  .harness-wrap { max-width: 1220px; margin: 0 auto; }
  @media (max-width: 759px) { .harness-scroll { padding: 10px 8px; } }
</style>
</head>
<body><div id="root"></div><script type="module" src="./harness.tsx"></script></body>
</html>`,
  )

  writeFileSync(
    appFile,
    `import { useState } from "react"
import { createRoot } from "react-dom/client"
import ${JSON.stringify(stylePath)}
import ${JSON.stringify(countCssPath)}
import { ChangesView } from ${JSON.stringify(changesPath)}

function App() {
  const [place, setPlace] = useState<{ view: string; path?: string; line?: number }>({ view: "quest" })
  ;(window as any).__changesTest = {
    setPlace(view: string, path?: string, line?: number) {
      setPlace({ view, path, line })
    },
    getPlace() {
      return place
    },
  }
  return (
    <div className="harness-shell">
      <div className="harness-top">
        <strong>Quest 15 · Changes</strong>
      </div>
      <div className="harness-scroll" id="scroller">
        <div className="harness-wrap">
          <ChangesView
            questId=${JSON.stringify(questId)}
            view={place.view}
            path={place.path}
            line={place.line}
            onPlace={(v, p) => setPlace({ view: v, path: p })}
          />
        </div>
      </div>
    </div>
  )
}

createRoot(document.getElementById("root")!).render(<App />)
`,
  )

  return htmlFile
}

async function checkInBrowser(writeShots: boolean, shotsDir: string) {
  const chromeBin = findChromium()
  if (!chromeBin) {
    console.log("SKIP browser checks: headless Chromium not found via findChromium()")
    return
  }

  const { changesRoute } = await import("../../src/changes.ts")
  const { save } = await import("../../src/store.ts")
  type Me = import("../../src/auth.ts").Me
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest & { base?: string }
  type Task = import("../../src/types.ts").Task & { base?: string }

  const csp = readMainCsp()
  const tmp = mkdtempSync(join(tmpdir(), "ichor-changes-page-"))
  if (writeShots) mkdirSync(shotsDir, { recursive: true })

  let server: ReturnType<typeof Bun.serve> | undefined
  let browser: Awaited<ReturnType<typeof spawnSandboxedChrome>> | undefined

  try {
    // 1. Create a real local bare repository with every file kind
    const bare = join(tmp, "bare.git")
    const work = join(tmp, "author")
    mkdirSync(bare, { recursive: true })
    mkdirSync(work, { recursive: true })
    sh(bare, ["git", "init", "--bare", "-b", "main"])
    sh(work, ["git", "init", "-b", "main"])
    sh(work, ["git", "remote", "add", "origin", bare])

    mkdirSync(join(work, "src"), { recursive: true })
    mkdirSync(join(work, "assets"), { recursive: true })
    mkdirSync(join(work, "data"), { recursive: true })

    // Main commit M0
    const appBaseLines = Array.from({ length: 110 }, (_, i) =>
      `export const row_${i + 1} = ${i + 1} // unchanged context line ${i + 1}`,
    )
    writeFileSync(join(work, "src/app.ts"), appBaseLines.join("\n") + "\n")
    writeFileSync(
      join(work, "src/old-name.ts"),
      Array.from({ length: 12 }, (_, i) => `export const helper_${i + 1} = ${i + 1}`).join("\n") + "\n",
    )
    writeFileSync(join(work, "src/obsolete.ts"), "export const goneA = 1\nexport const goneB = 2\nexport const goneC = 3\n")
    writeFileSync(join(work, "assets/badge.png"), makePng(72, 72, [20, 22, 27], [212, 19, 40]))
    writeFileSync(join(work, "assets/removed.png"), makePng(64, 64, [35, 38, 47], [242, 182, 50]))
    sh(work, ["git", "add", "."])
    sh(work, ["git", "commit", "-m", "Initial main commit"])
    const M0 = sh(work, ["git", "rev-parse", "HEAD"])
    sh(work, ["git", "push", "-u", "origin", "main"])

    // Quest branch ichor/q15 with changed, renamed, deleted, picture, binary, generated, hidden, XSS, and 24,000-line huge file
    sh(work, ["git", "checkout", "-b", "ichor/q15"])

    const appNextLines = [...appBaseLines]
    appNextLines[4] = `export const row_5 = 500 // CRIMSON_SIGNAL updated top`
    appNextLines[5] = `export const xssLiteral = '<img src=x onerror="window.__xss=(window.__xss||0)+1">'`
    appNextLines[94] = `export const row_95 = 950 // CRIMSON_SIGNAL updated bottom`
    writeFileSync(join(work, "src/app.ts"), appNextLines.join("\n") + "\n")

    // Renamed + modified
    rmSync(join(work, "src/old-name.ts"))
    const renamedLines = Array.from({ length: 12 }, (_, i) =>
      i === 2
        ? `export const helper_3 = 300 // CRIMSON_SIGNAL renamed target`
        : `export const helper_${i + 1} = ${i + 1}`,
    )
    writeFileSync(join(work, "src/renamed.ts"), renamedLines.join("\n") + "\n")

    // Deleted
    rmSync(join(work, "src/obsolete.ts"))

    // XSS in filename AND file body
    const xssFilePath = `src/<img src=x onerror=window.__xssName=1>.ts`
    writeFileSync(
      join(work, xssFilePath),
      `export const note = '<img src=x onerror="window.__xssBody=1">'\n`,
    )

    // Images: changed, added, deleted
    writeFileSync(join(work, "assets/badge.png"), makePng(72, 72, [20, 22, 27], [94, 203, 152]))
    writeFileSync(join(work, "assets/new-mark.png"), makePng(64, 64, [20, 22, 27], [242, 182, 50]))
    rmSync(join(work, "assets/removed.png"))

    // Binary file
    writeFileSync(join(work, "assets/data.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00, 0x89, 0x50, 0x4e]))

    // Generated file
    writeFileSync(
      join(work, "package-lock.json"),
      JSON.stringify({ name: "ichor-test", lockfileVersion: 3, packages: { "": { version: "1.0.0" } } }, null, 2) + "\n",
    )

    // Hidden key file
    const fakeKeyVal = ["sk", "live", "SuperSecretNeverShown123456"].join("_")
    writeFileSync(join(work, ".env"), `API_KEY=${fakeKeyVal}\n`)

    // Huge 24,000-line file (> 20,000 lines -> split into Part 1 with whole=false & next, and Part 2)
    const hugeLines = new Array<string>(24_000)
    for (let i = 0; i < 24_000; i++) {
      hugeLines[i] = `line_${String(i + 1).padStart(5, "0")}: export const big_${i + 1} = ${i + 1}`
    }
    writeFileSync(join(work, "data/huge.txt"), hugeLines.join("\n") + "\n")

    sh(work, ["git", "add", "."])
    sh(work, ["git", "commit", "-m", "Add changes view fixtures"])
    const Q1 = sh(work, ["git", "rev-parse", "HEAD"])
    sh(work, ["git", "push", "-u", "origin", "ichor/q15"])

    // Register local server, project, quest, and task in isolated store
    const owner: Me = { id: "owner", owner: true, session: "s-owner" }
    save("server", {
      id: "local",
      ssh: null,
      on: true,
      load: { at: Date.now(), online: true, cores: 4, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 },
    })
    const models: Project["models"] = {
      god: "claudeAgent/claude-opus-5-6:medium",
      leader: "claudeAgent/claude-opus-5-6:high",
      party: "claudeAgent/claude-opus-5-6:medium",
      judge: "claudeAgent/claude-opus-5-6:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    }
    const project = save("project", {
      id: "proj-changes-page",
      name: "ChangesPageRepo",
      url: bare,
      branch: "main",
      rule: "any",
      servers: [],
      push: "ask",
      models,
    })
    const quest = save("quest", {
      id: "q-changes-15",
      project: project.id,
      n: 15,
      title: "Show changes inside Ichor",
      goal: "Render every file kind safely",
      state: "working",
      round: 1,
      at: Date.now() - 60_000,
      base: M0,
      commit: Q1,
    } as Quest)
    save("task", {
      id: "t-changes-1",
      quest: quest.id,
      n: 1,
      title: "Changes view fixtures",
      brief: "Add fixtures",
      role: "builder",
      after: [],
      state: "done",
      tries: 1,
      base: M0,
      commit: Q1,
    } as Task)

    // Also create a real builder worktree under $T3CODE_HOME/worktrees for Task 2 ("Not saved yet")
    const projClone = join(process.env.HOME!, "ichor", "projects", "proj-changes-page")
    const wtDir = join(process.env.T3CODE_HOME!, "worktrees", "wt-task-2")
    mkdirSync(join(process.env.HOME!, "ichor", "projects"), { recursive: true })
    mkdirSync(join(process.env.T3CODE_HOME!, "worktrees"), { recursive: true })
    sh(tmp, ["git", "clone", bare, projClone])
    sh(projClone, ["git", "worktree", "add", "-b", "ichor/q15-2-live", wtDir, "origin/ichor/q15"])
    writeFileSync(join(wtDir, "src/wip.ts"), "export const inProgress = 'still editing'\n")

    save("task", {
      id: "t-changes-2",
      quest: quest.id,
      n: 2,
      title: "Live builder task",
      brief: "Work in progress",
      role: "builder",
      after: [1],
      state: "running",
      tries: 1,
      run: {
        server: "local",
        thread: "th-live-2",
        link: "",
        model: "claudeAgent/claude-opus-5-6:medium",
        started: Date.now() - 30_000,
        branch: "ichor/q15-2-live",
      },
    } as Task)

    // 2. Bundle test page via src/bundle.ts & start HTTP server with src/main.ts CSP
    const htmlEntry = writeTestPage(tmp, quest.id)
    const files = await bundleWeb({ dev: false, entry: htmlEntry })
    const port = await freePort()
    const baseUrl = `http://127.0.0.1:${port}`

    server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      async fetch(r) {
        const url = new URL(r.url)
        if (url.pathname.startsWith("/changes/")) {
          return await changesRoute(r, url, owner)
        }
        const file = files.get(url.pathname)
        if (!file) return new Response("Nothing here.", { status: 404, headers: { "content-security-policy": csp } })
        const buf = Buffer.from(await file.body.arrayBuffer())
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

    // 3. Launch headless Chromium & attach CDP
    browser = await spawnSandboxedChrome(chromeBin, "page")
    const cdpPort = new URL(browser.wsUrl).port
    let wsUrl = ""
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      try {
        const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as { type: string; webSocketDebuggerUrl?: string }[]
        const page = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
        if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(100)
    }
    need(wsUrl, "Chromium CDP did not start in time")

    const cdp = new CDP(wsUrl)
    await cdp.ready()
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("Network.enable")
    try {
      await cdp.send("Page.bringToFront")
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true })
    } catch {}
    try {
      await cdp.send("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"], origin: baseUrl })
    } catch {}

    const consoleErrors: string[] = []
    const externalRequests: string[] = []

    cdp.on("Runtime.consoleAPICalled", p => {
      if (p.type === "error" || p.type === "warning") {
        const text = (p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ")
        consoleErrors.push(`[console.${p.type}] ${text}`)
      }
    })
    cdp.on("Runtime.exceptionThrown", p => {
      consoleErrors.push(`[exception] ${p.exceptionDetails?.text} ${p.exceptionDetails?.exception?.description ?? ""}`)
    })
    cdp.on("Network.requestWillBeSent", p => {
      const u = String(p.request?.url ?? "")
      if (u && !u.startsWith(baseUrl) && !u.startsWith("data:") && !u.startsWith("blob:") && !u.startsWith("file:")) {
        externalRequests.push(u)
      }
    })

    const waitFor = async (expr: string, what: string, timeoutMs = 20_000) => {
      const end = Date.now() + timeoutMs
      while (Date.now() < end) {
        if (await cdp.eval<boolean>(`Boolean(${expr})`)) return
        await Bun.sleep(80)
      }
      throw new Error(`Timed out waiting for: ${what}`)
    }

    // 4. Desktop 1280 x 860, Dark theme
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await cdp.send("Page.navigate", { url: `${baseUrl}/` })

    // Wait for src/app.ts (near the top) to render inside @pierre/diffs shadow root
    await waitFor(
      `(document.querySelector('[data-file-card="src/app.ts"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) >= 8`,
      "src/app.ts diff rendered by @pierre/diffs",
    )
    // Scroll src/renamed.ts into view to verify IntersectionObserver lazy loading
    await cdp.eval(`document.querySelector('[data-file-card="src/renamed.ts"]')?.scrollIntoView({ block: 'center' })`)
    await waitFor(
      `(document.querySelector('[data-file-card="src/renamed.ts"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) >= 3`,
      "src/renamed.ts diff rendered by @pierre/diffs",
    )
    await cdp.eval(`document.querySelector('#scroller').scrollTop = 0`)
    await waitFor(
      `document.querySelectorAll('[data-file-card="assets/badge.png"] img').length === 2 && [...document.querySelectorAll('[data-file-card="assets/badge.png"] img')].every(i => i.complete && i.naturalWidth > 0)`,
      "before & after badge.png images loaded",
    )

    // Verify all file kinds present and initial folded states
    const summaryCheck = await cdp.eval<{
      overflowX: boolean
      appDiffType: string | null
      tokenCount: number
      deletedFolded: boolean
      largeFolded: boolean
      genFolded: boolean
      hiddenMsg: string
      binaryMsg: string
      addedImgMsg: string
      deletedImgMsg: string
      xssRan: boolean
      xssImgCount: number
      linksInTreeOrHead: number
      hasT3Mention: boolean
      secretLeaked: boolean
    }>(`(() => {
      const appSr = document.querySelector('[data-file-card="src/app.ts"] diffs-container')?.shadowRoot;
      const allDiffImgs = [...document.querySelectorAll('diffs-container')].reduce((n, d) => n + (d.shadowRoot?.querySelectorAll('img, script')?.length ?? 0), 0);
      const pathImgs = document.querySelectorAll('.chg-file-path img, .chg-tree-name img').length;
      const links = document.querySelectorAll('.chg-file-head a, .chg-tree-nav a').length;
      const hiddenEl = document.querySelector('[data-file-card=".env"]');
      const binEl = document.querySelector('[data-file-card="assets/data.bin"]');
      const addImgEl = document.querySelector('[data-file-card="assets/new-mark.png"]');
      const delImgEl = document.querySelector('[data-file-card="assets/removed.png"]');
      const txt = document.body.innerText;
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        appDiffType: appSr?.querySelector('[data-diff]')?.getAttribute('data-diff-type') ?? null,
        tokenCount: appSr?.querySelectorAll('[data-line] span[style*="--diffs-token"]').length ?? 0,
        deletedFolded: document.querySelector('[data-file-card="src/obsolete.ts"]')?.hasAttribute('data-folded') ?? false,
        largeFolded: document.querySelector('[data-file-card="data/huge.txt"]')?.hasAttribute('data-folded') ?? false,
        genFolded: document.querySelector('[data-file-card="package-lock.json"]')?.hasAttribute('data-folded') ?? false,
        hiddenMsg: hiddenEl?.textContent ?? '',
        binaryMsg: binEl?.textContent ?? '',
        addedImgMsg: addImgEl?.textContent ?? '',
        deletedImgMsg: delImgEl?.textContent ?? '',
        xssRan: Boolean(window.__xss || window.__xssName || window.__xssBody),
        xssImgCount: allDiffImgs + pathImgs,
        linksInTreeOrHead: links,
        hasT3Mention: /t3\\s*code|t3\\.codes/i.test(txt),
        secretLeaked: txt.includes('SuperSecretNeverShown'),
      };
    })()`)

    need(!summaryCheck.overflowX, "1280px dark layout overflowed horizontally")
    need(summaryCheck.appDiffType === "split", `Expected automatic split at 1280px, got ${summaryCheck.appDiffType}`)
    need(summaryCheck.deletedFolded, "Deleted file did not start folded")
    need(summaryCheck.largeFolded, "Huge file did not start folded")
    need(summaryCheck.genFolded, "Generated file did not start folded")
    need(summaryCheck.hiddenMsg.includes("This file holds a key, so it is not shown."), `Hidden file message wrong: ${summaryCheck.hiddenMsg}`)
    need(summaryCheck.binaryMsg.includes("Binary file"), `Binary file message wrong: ${summaryCheck.binaryMsg}`)
    need(summaryCheck.addedImgMsg.includes("Added"), `Added image note wrong: ${summaryCheck.addedImgMsg}`)
    need(!summaryCheck.xssRan && summaryCheck.xssImgCount === 0, `XSS check failed: ${JSON.stringify(summaryCheck)}`)
    need(summaryCheck.linksInTreeOrHead === 0, `Unexpected links in file headers/tree: ${summaryCheck.linksInTreeOrHead}`)
    need(!summaryCheck.hasT3Mention, "Found unexpected T3 Code mention")
    need(!summaryCheck.secretLeaked, "Secret value leaked into page")

    // Verify deleted image shows deleted placeholder when unfolded
    await cdp.eval(`document.querySelector('[data-file-card="assets/removed.png"] .chg-file-toggle').click()`)
    await waitFor(
      `(document.querySelector('[data-file-card="assets/removed.png"]')?.textContent || '').includes('Deleted — this picture was removed.')`,
      "deleted image placeholder",
    )

    // 5. Open folded unchanged lines on src/app.ts via /text -> loadDiffFiles, verify lines expand and still no sideways scroll
    const beforeExpand = await cdp.eval<number>(
      `document.querySelector('[data-file-card="src/app.ts"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0`,
    )
    await cdp.eval(`(() => {
      const sr = document.querySelector('[data-file-card="src/app.ts"] diffs-container')?.shadowRoot;
      const btn = sr?.querySelector('[data-expand-index="1"] [data-expand-button]') ?? sr?.querySelector('[data-expand-button]');
      if (!btn) throw new Error('No expand button in src/app.ts');
      btn.click();
    })()`)
    await waitFor(
      `(document.querySelector('[data-file-card="src/app.ts"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) > ${beforeExpand + 10}`,
      "folded context expanded in src/app.ts",
    )
    const afterExpand = await cdp.eval<number>(
      `document.querySelector('[data-file-card="src/app.ts"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0`,
    )
    const overflowAfterExpand = await cdp.eval<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)
    need(!overflowAfterExpand, "Expanding folded lines caused sideways scroll")

    // Capture desktop dark screenshot focused on src/app.ts (tree + split diff + expanded context)
    await cdp.eval(`document.querySelector('[data-file-card="src/app.ts"]')?.scrollIntoView({ block: 'start' })`)
    await Bun.sleep(150)
    const desktopDarkPng = join(tmp, "desktop-dark.png")
    if (writeShots) await cdp.shot(desktopDarkPng)

    // 6. Desktop with prefers-color-scheme: light (1280 x 860): Ichor stays dark
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await Bun.sleep(180)
    const staysDarkDesk = await cdp.eval<string | null>(`document.querySelector('[data-file-card="src/app.ts"] .ichor-diff')?.getAttribute('data-theme')`)
    need(staysDarkDesk === "dark", `ChangesView switched away from dark on a light device: ${staysDarkDesk}`)
    const overflowLight1280 = await cdp.eval<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)
    need(!overflowLight1280, "1280px light-device layout overflowed horizontally")
    const desktopLightPng = join(tmp, "desktop-light.png")
    if (writeShots) await cdp.shot(desktopLightPng)

    // 7. Find words, forward & back, find file by name, copy path, and localStorage prefs
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await waitFor(
      `document.querySelector('[data-file-card="src/app.ts"] .ichor-diff')?.getAttribute('data-theme') === 'dark'`,
      "dark theme restored",
    )

    // Type search word via React input value setter
    await cdp.eval(`(() => {
      const inp = document.querySelector('input[aria-label="Find in changes"]');
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      set.call(inp, 'CRIMSON_SIGNAL');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await waitFor(`(document.querySelector('.chg-hits')?.textContent || '').includes('hit')`, "word search hit count")
    const hitsBefore = await cdp.eval<string>(`document.querySelector('.chg-hits')?.textContent || ''`)
    await cdp.eval(`document.querySelector('button[aria-label="Next match"]').click()`)
    await waitFor(`(document.querySelector('.chg-hits')?.textContent || '').startsWith('1 of ')`, "stepped to first match")
    await cdp.eval(`document.querySelector('button[aria-label="Next match"]').click()`)
    await waitFor(`(document.querySelector('.chg-hits')?.textContent || '').startsWith('2 of ')`, "stepped to second match")
    await cdp.eval(`document.querySelector('button[aria-label="Previous match"]').click()`)
    await waitFor(`(document.querySelector('.chg-hits')?.textContent || '').startsWith('1 of ')`, "stepped back to first match")
    await cdp.eval(`document.querySelector('button[aria-label="Clear search"]').click()`)

    // Find a file by name
    await cdp.eval(`(() => {
      const inp = document.querySelector('input[aria-label="Find a file"]');
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      set.call(inp, 'renamed');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await waitFor(`document.querySelectorAll('.chg-tree-file').length === 1`, "file tree filtered to 1 match")
    await cdp.eval(`document.querySelector('button[aria-label="Clear file filter"]').click()`)
    await waitFor(`document.querySelectorAll('.chg-tree-file').length >= 10`, "file tree restored")

    // Clipboard access requires an active document even with permission.
    await cdp.send("Page.bringToFront")
    await waitFor("document.hasFocus()", "foreground changes page before copying")
    await cdp.eval(`document.querySelector('[data-file-card="src/app.ts"] .chg-copy').click()`)
    await waitFor(
      `(document.querySelector('[data-file-card="src/app.ts"] .chg-copy')?.textContent || '').includes('Copied')`,
      "copy path feedback",
    )

    need(await cdp.eval('navigator.clipboard.readText().then(text => text === "src/app.ts")'), "Copied a different path")
    console.log("Focused Copy path put src/app.ts on the browser clipboard.")

    // Preferences remembered in localStorage (wrap & hide generated)
    await cdp.eval(`(() => {
      const btns = [...document.querySelectorAll('.chg-toggle')];
      btns.find(b => b.textContent.includes('Hide generated')).click();
    })()`)
    await waitFor(`!document.querySelector('[data-file-card="package-lock.json"]')`, "generated file hidden")
    const storedPrefs = await cdp.eval<string | null>(`localStorage.getItem('ichor.changes.prefs')`)
    need(storedPrefs && JSON.parse(storedPrefs).hideGenerated === true, `Prefs not persisted: ${storedPrefs}`)
    await cdp.eval(`(() => {
      const btns = [...document.querySelectorAll('.chg-toggle')];
      btns.find(b => b.textContent.includes('Hide generated')).click();
    })()`)
    await waitFor(`document.querySelector('[data-file-card="package-lock.json"]')`, "generated file shown again")

    // 8. Phone 390 x 844, Dark & Light (no sideways scroll, tree folded above, unified auto-selected, >= 44px touch targets)
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await waitFor(
      `document.querySelector('[data-file-card="src/app.ts"] diffs-container')?.shadowRoot?.querySelector('[data-diff]')?.getAttribute('data-diff-type') === 'single'`,
      "phone auto-switched to unified",
    )
    await cdp.eval(`document.querySelector('#scroller').scrollTop = 0`)
    await Bun.sleep(180)
    const phoneCheck = await cdp.eval<{
      overflowX: boolean
      treeFolded: boolean
      minTouchPx: number
    }>(`(() => {
      const toggle = document.querySelector('.chg-tree-toggle');
      const btns = [...document.querySelectorAll('.chg-toolbar button, .chg-tree-toggle, .chg-copy')];
      const minH = Math.min(...btns.map(b => b.getBoundingClientRect().height).filter(h => h > 0));
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        treeFolded: toggle?.getAttribute('aria-expanded') === 'false',
        minTouchPx: Math.round(minH),
      };
    })()`)
    need(!phoneCheck.overflowX, "390px dark layout overflowed horizontally")
    need(phoneCheck.treeFolded, "Phone file list did not start folded above")
    need(phoneCheck.minTouchPx >= 44, `Phone touch target too small: ${phoneCheck.minTouchPx}px < 44px`)

    await cdp.eval(`document.querySelector('[data-file-card="src/app.ts"]')?.scrollIntoView({ block: 'start' })`)
    await Bun.sleep(180)
    const phoneDarkPng = join(tmp, "phone-dark.png")
    if (writeShots) await cdp.shot(phoneDarkPng)

    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await Bun.sleep(180)
    const staysDarkPhone = await cdp.eval<string | null>(`document.querySelector('[data-file-card="src/app.ts"] .ichor-diff')?.getAttribute('data-theme')`)
    need(staysDarkPhone === "dark", `Phone ChangesView switched away from dark on a light device: ${staysDarkPhone}`)
    const phoneLightOverflow = await cdp.eval<boolean>(`document.documentElement.scrollWidth > document.documentElement.clientWidth + 1`)
    need(!phoneLightOverflow, "390px light-device layout overflowed horizontally")
    const phoneLightPng = join(tmp, "phone-light.png")
    if (writeShots) await cdp.shot(phoneLightPng)

    // 9. Huge 24,000-line file: click to load, < 1,500 lines in DOM, whole=false has no expand buttons,
    //    scroll with no frame pause > 200 ms, and click "Load more of this file" to load Part 2!
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await Bun.sleep(120)

    await cdp.eval(`(() => {
      const card = document.querySelector('[data-file-card="data/huge.txt"]');
      card.scrollIntoView({ block: 'start' });
      card.querySelector('.chg-file-toggle').click();
    })()`)
    await waitFor(
      `(document.querySelector('[data-file-card="data/huge.txt"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) > 20`,
      "huge file part 1 rendered",
    )
    await Bun.sleep(200)

    const hugeMetrics = await cdp.eval<{
      part1Lines: number
      expandButtons: number
      hasLoadMoreBtn: boolean
    }>(`(() => {
      const card = document.querySelector('[data-file-card="data/huge.txt"]');
      const sr = card?.querySelector('diffs-container')?.shadowRoot;
      return {
        part1Lines: sr?.querySelectorAll('[data-line]').length ?? 0,
        expandButtons: sr?.querySelectorAll('[data-expand-button]').length ?? 0,
        hasLoadMoreBtn: Boolean(card?.querySelector('.chg-more-bar button')),
      };
    })()`)
    need(hugeMetrics.part1Lines > 20 && hugeMetrics.part1Lines < 1500, `Huge file DOM lines out of range: ${hugeMetrics.part1Lines}`)
    need(hugeMetrics.expandButtons === 0, `Huge file (whole=false) should have 0 expand buttons, got ${hugeMetrics.expandButtons}`)
    need(hugeMetrics.hasLoadMoreBtn, "Huge file missing Load more button for part 2")

    // Scroll through huge file measuring max frame gap (must be <= 200 ms) and DOM lines (< 1,500)
    const scrollStats = await cdp.eval<{ maxPauseMs: number; maxDomLines: number }>(`(async () => {
      const sc = document.querySelector('#scroller');
      const card = document.querySelector('[data-file-card="data/huge.txt"]');
      const startTop = card.offsetTop;
      const span = Math.max(2000, card.offsetHeight - 600);
      let maxPause = 0;
      let maxLines = 0;
      let prev = performance.now();
      for (let i = 1; i <= 12; i++) {
        sc.scrollTop = startTop + Math.floor((span * i) / 12);
        await new Promise(r => requestAnimationFrame(() => r()));
        const now = performance.now();
        maxPause = Math.max(maxPause, now - prev);
        prev = now;
        const n = card.querySelector('diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0;
        maxLines = Math.max(maxLines, n);
      }
      return { maxPauseMs: Math.round(maxPause), maxDomLines: maxLines };
    })()`)
    need(scrollStats.maxDomLines > 0 && scrollStats.maxDomLines < 1500, `Huge file DOM lines while scrolling: ${scrollStats.maxDomLines}`)
    need(scrollStats.maxPauseMs <= 200, `Huge file scroll pause exceeded 200 ms: ${scrollStats.maxPauseMs} ms`)

    // Load Part 2 via the button
    await cdp.eval(`(() => {
      const btn = document.querySelector('[data-file-card="data/huge.txt"] .chg-more-bar button');
      btn.scrollIntoView({ block: 'center' });
      btn.click();
    })()`)
    await waitFor(
      `document.querySelectorAll('[data-file-card="data/huge.txt"] .chg-part').length === 2 && !document.querySelector('[data-file-card="data/huge.txt"] .chg-more-bar')`,
      "huge file part 2 loaded",
    )

    // Capture a screenshot of before/after pictures + binary + hidden + folded files
    await cdp.eval(`document.querySelector('[data-file-card="assets/badge.png"]').scrollIntoView({ block: 'start' })`)
    await Bun.sleep(150)
    const imagesCardPng = join(tmp, "images-and-kinds.png")
    if (writeShots) await cdp.shot(imagesCardPng)

    // 10. Switch view picker to open-2 ("Not saved yet") and verify banner + uncommitted diff
    await waitFor(`document.querySelector('.chg-pick option[value="open-2"]')`, "running task in the picker")
    await cdp.eval(`(() => {
      const picker = document.querySelector('select[aria-label="Choose which changes to show"]')
      if (!picker || picker.disabled || picker.value !== "quest") throw new Error("Whole quest must be selected initially")
      const options = [...picker.options].filter(o => o.value === "quest")
      if (options.length !== 1 || options[0].disabled || options[0].label !== "The whole quest") throw new Error("Missing whole quest choice")
      picker.value = "open-2"
      picker.dispatchEvent(new Event("change", { bubbles: true }))
    })()`)
    await waitFor(
      `Boolean(document.querySelector('.chg-open-banner')) && (document.querySelector('[data-file-card="src/wip.ts"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) >= 1`,
      "open-2 uncommitted view rendered",
    )
    const openPng = join(tmp, "open-uncommitted.png")
    if (writeShots) await cdp.shot(openPng)

    await cdp.eval(`(() => {
      const picker = document.querySelector(".chg-pick")
      if (picker.value !== "open-2") throw new Error("Running task choice was lost")
      picker.value = "quest"
      picker.dispatchEvent(new Event("change", { bubbles: true }))
    })()`)
    await waitFor(`document.querySelector(".chg-pick")?.value === "quest" &&
      !document.querySelector(".chg-open-banner") && document.querySelector('[data-file-card="src/app.ts"]')`, "whole quest restored")
    console.log("The live picker switched from the whole quest to unsaved work and back.")

    // 11. Deep-link path & line + missing path notice
    await cdp.eval(`window.__changesTest.setPlace("quest", "src/renamed.ts", 3)`)
    await waitFor(
      `Boolean(document.querySelector('[data-file-card="src/renamed.ts"] diffs-container')?.shadowRoot?.querySelector('[data-selected-line]'))`,
      "deep-link marked line 3 on src/renamed.ts",
    )
    await cdp.eval(`window.__changesTest.setPlace("quest", "no/such/file.ts")`)
    await waitFor(
      `(document.querySelector('.chg-notice')?.textContent || '').includes('is not in these changes')`,
      "missing path notice shown",
    )

    // Final safety checks: empty console & zero external network requests
    need(consoleErrors.length === 0, `Browser console was not empty:\n${consoleErrors.join("\n")}`)
    need(externalRequests.length === 0, `Unexpected external network requests:\n${externalRequests.join("\n")}`)

    // Compose clean proof screenshots under shotsDir when --shots is passed
    if (writeShots) {
      const compose = async (
        outFile: string,
        title: string,
        panels: { label: string; file: string; w: number; h: number }[],
        cols: number,
      ) => {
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
          `<figure><figcaption>${p.label}</figcaption><img src="${pathToFileURL(p.file).href}"></figure>`,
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
        join(shotsDir, "q15-4-changes-desktop.png"),
        "Ichor ChangesView — Desktop dark & light (1280 px, file tree + split diff + expanded context)",
        [
          { label: "Dark desktop (1280×860)", file: desktopDarkPng, w: 1024, h: 688 },
          { label: "Light desktop (1280×860)", file: desktopLightPng, w: 1024, h: 688 },
        ],
        1,
      )
      await compose(
        join(shotsDir, "q15-4-changes-phone.png"),
        "Ichor ChangesView — Phone dark & light (390 px, folded tree + unified diff)",
        [
          { label: "Dark phone (390×844)", file: phoneDarkPng, w: 390, h: 844 },
          { label: "Light phone (390×844)", file: phoneLightPng, w: 390, h: 844 },
        ],
        2,
      )
      await compose(
        join(shotsDir, "q15-4-changes-kinds.png"),
        "Ichor ChangesView — Pictures, binary, hidden key & uncommitted work (1280 px)",
        [
          { label: "Pictures, binary & folded files (1280×860)", file: imagesCardPng, w: 1024, h: 688 },
          { label: "Not saved yet — running builder worktree (1280×860)", file: openPng, w: 1024, h: 688 },
        ],
        1,
      )
    }

    cdp.close()
    console.log(
      `Browser check PASS: 1280+390 dark+light no-overflow, expanded=${beforeExpand}->${afterExpand} lines, hits=${hitsBefore}, huge=24k (DOM=${hugeMetrics.part1Lines}/${scrollStats.maxDomLines}, maxPause=${scrollStats.maxPauseMs}ms, 2 parts), XSS inert, console empty, 0 external requests`,
    )
  } finally {
    try { server?.stop(true) } catch {}
    try { await browser?.close() }
    finally { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  }
}

const args = process.argv.slice(2)
const shotIdx = args.indexOf("--shots")
const writeShots = shotIdx >= 0
const shotsDir = writeShots && args[shotIdx + 1] && !args[shotIdx + 1]!.startsWith("-")
  ? resolve(args[shotIdx + 1]!)
  : join(process.env.HOME || homedir(), "ichor", "shots")

await checkChangeCountBundle()
checkStaticSsr()
await checkInBrowser(writeShots, shotsDir)
