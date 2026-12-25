/**
 * Full-stack end-to-end test for Quest 15 ("Show everything inside Ichor, no links to T3 Code"):
 *
 * 1. Starts real `src/main.ts` in its own process with empty ICHOR_HOME, ICHOR_EMPTY=1, and NO ICHOR_DEV
 *    (real production bundle via src/bundle.ts and real Content-Security-Policy), using a local bare Git
 *    repository and the shared make-believe T3 Code CLI from deploy/fake-t3.ts.
 * 2. Seeds a realistic quest with running, finished, failed, and lost agents plus an earlier try and a God turn;
 *    renamed, deleted, binary, before/after PNG picture, huge (>22,000 lines), generated, and secret-bearing files;
 *    uncommitted worktree edits; an agent question; and an agent message containing a ```diff block and local paths.
 * 3. Verifies guest & unauthenticated isolation across every /agents/* and /changes/* endpoint, WebSocket /live
 *    hello/changes, and every owner-only socket order.
 * 4. Searches every asset the browser receives (full production bundle + chunks + worker, CSS, sw.js, manifest,
 *    socket hello/changes, API JSON, and every visited page DOM + shadow roots) for `t3.codes` and `T3 Code`,
 *    allowing ONLY explicitly named server-settings exceptions.
 * 5. Verifies made-up keys appear in no HTTP answer, no socket frame, no kept transcript on disk, no DOM/shadow DOM,
 *    and no payload posted to `@pierre/diffs` Web Workers.
 * 6. Speed & weight: opens the huge diff and a 2 MB transcript concurrently while polling `/health` (< 500 ms max,
 *    RSS stays within 60 MB of baseline), verifies zero `@pierre/diffs` loaded on first page, and prints exact
 *    first-page vs changes-page sizes (raw & gzipped), boot time, and memory.
 * 7. Verifies `@pierre/diffs` is pinned to 1.7.3 and `src/main.ts` CSP is unchanged.
 * 8. In real Chromium (via findChromium from deploy/logo-shots.ts; skips cleanly if absent): clicks through card,
 *    quest, all 4 tabs, every agent, writes to the running agent (verifying thread + quest words), sees a live
 *    message appear on its own, toggles unified/side-by-side, expands folded unchanged lines, inspects uncommitted
 *    changes and a single commit, clicks Back; then delivers the quest, deletes branches/worktree/threads, removes
 *    one agent's server, restarts Ichor, and verifies the same agent & changes pages still work.
 *    With `--shots [dir]`, writes all 8 desktop/phone light/dark PNGs for Agent page and Changes page.
 *
 * Usage: bun deploy/tests/inside.ts [--shots [dir]]
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { deflateSync, gzipSync } from "node:zlib"
import { bundleWeb, DIFF_WORKER_PREFIX } from "../../src/bundle.ts"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { forOwner } from "../../src/rooms.ts"
import type { Message, Project, Quest, Server, Task } from "../../src/types.ts"
import {
  appendFakeMessage,
  deleteFakeThread,
  gitCmd,
  installFakeT3,
  makeBareRepo,
  readFakeThread,
  startFakeAgentServer,
  writeFakeThread,
} from "../fake-t3.ts"
import { findChromium } from "../logo-shots.ts"

const REPO = resolve(import.meta.dir, "../..")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

// Re-exec in an isolated temporary directory when invoked directly so we never touch real user state.
if (!process.env.ICHOR_INSIDE_ISOLATED) {
  const args = process.argv.slice(2)
  const forwarded = [...args]
  const shotIdx = forwarded.indexOf("--shots")
  if (shotIdx >= 0) {
    const next = forwarded[shotIdx + 1]
    const resolvedShots = next && !next.startsWith("-")
      ? resolve(next)
      : join(process.env.HOME || homedir(), "ichor", "shots")
    if (next && !next.startsWith("-")) forwarded[shotIdx + 1] = resolvedShots
    else forwarded.splice(shotIdx + 1, 0, resolvedShots)
  }
  const iso = mkdtempSync("/tmp/ichor-inside-")
  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path, ...forwarded], {
      cwd: REPO,
      stdout: "inherit",
      stderr: "inherit",
      env: {
        PATH: process.env.PATH!,
        HOME: iso,
        ICHOR_HOME: join(iso, "ichor"),
        T3CODE_HOME: join(iso, "t3"),
        ICHOR_INSIDE_ISOLATED: "1",
        ...(process.env.ICHOR_CHROME ? { ICHOR_CHROME: process.env.ICHOR_CHROME } : {}),
      },
    })
    process.exit(child.exitCode ?? 1)
  } finally {
    rmSync(iso, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

const args = process.argv.slice(2)
const shotIdx = args.indexOf("--shots")
const shotsDir = shotIdx >= 0 ? resolve(args[shotIdx + 1]!) : undefined
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

// --- Named exceptions for `T3 Code` (ONLY allowed in Server settings diagnostics) ---

const T3_FORBIDDEN_RE = /t3\.codes|t3 code/gi
const SERVER_SETTINGS_T3_EXCEPTIONS = [
  "T3 Code does not run there.",
  "T3 Code did not start.",
] as const

function stripNamedServerT3Exceptions(text: string): string {
  let out = text
  for (const allowed of SERVER_SETTINGS_T3_EXCEPTIONS) {
    out = out.split(allowed).join("")
  }
  return out
}

function assertNoForbiddenT3(where: string, text: string, allowServerExceptions = false) {
  const check = allowServerExceptions ? stripNamedServerT3Exceptions(text) : text
  const hits = [...check.matchAll(T3_FORBIDDEN_RE)]
  if (hits.length) {
    const first = hits[0]!
    const i = first.index ?? 0
    const ctx = check.slice(Math.max(0, i - 40), Math.min(check.length, i + 60))
    throw new Error(`Forbidden T3 Code / t3.codes mention in ${where}: ${JSON.stringify(ctx)}`)
  }
}

// --- Made-up keys (must NEVER appear anywhere in answers, pages, kept transcripts, or diff workers) ---

const makeKey = (tail: string) => ["sk", "live", tail].join("_")
const SECRET_COMMITTED = makeKey("InsideTestKey9876543210ABC")
const SECRET_ENV_FILE = makeKey("EnvSecret9876543210XYZ")
const SECRET_UNCOMMITTED = makeKey("UncommittedKey1234567890")
const SECRET_PROMPT = makeKey("PromptSecret1234567890")
const SECRET_REPLY = makeKey("ReplySecret1234567890")
const ALL_SECRETS = [
  SECRET_COMMITTED,
  SECRET_ENV_FILE,
  SECRET_UNCOMMITTED,
  SECRET_PROMPT,
  SECRET_REPLY,
] as const

function assertNoSecrets(where: string, text: string) {
  for (const sec of ALL_SECRETS) {
    if (text.includes(sec)) {
      throw new Error(`Made-up key leaked in ${where}: ${sec.slice(0, 14)}…`)
    }
  }
}

// --- Minimal valid PNG generator for crisp Before/After picture diffs ---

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
      const inMark = dx + dy < Math.min(w, h) * 0.34
      const c = inMark ? accent : bg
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
  ihdr[9] = 6
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

// --- Helper utilities ---

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer()
    s.once("error", fail)
    s.listen(0, "127.0.0.1", () => {
      const a = s.address()
      const p = typeof a === "object" && a ? a.port : 0
      s.close(() => ok(p))
    })
  })
}

function rssBytes(pid: number): number {
  try {
    const parts = readFileSync(`/proc/${pid}/statm`, "utf8").trim().split(/\s+/)
    return Number(parts[1]) * 4096
  } catch {
    const r = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" })
    const kb = Number(r.stdout.toString().trim())
    return Number.isFinite(kb) ? kb * 1024 : 0
  }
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

// ============================================================================
// 1. Static checks: @pierre/diffs 1.7.3 pin, CSP unchanged, full bundle scan
// ============================================================================

const EXPECTED_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

{
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { dependencies?: Record<string, string> }
  need(
    pkg.dependencies?.["@pierre/diffs"] === "1.7.3",
    `Expected @pierre/diffs pinned to 1.7.3, got ${JSON.stringify(pkg.dependencies?.["@pierre/diffs"])}`,
  )

  const mainSrc = readFileSync(join(REPO, "src/main.ts"), "utf8")
  const cspMatch = mainSrc.match(/"content-security-policy"\s*:\s*"([^"]+)"/)
  need(cspMatch?.[1] === EXPECTED_CSP, `src/main.ts CSP changed!\nExpected: ${EXPECTED_CSP}\nGot:      ${cspMatch?.[1]}`)

  // Scan every file of the production bundle (including all chunks, CSS, manifest, worker entry + worker chunks).
  const bundled = await bundleWeb({ dev: false })
  let scannedBundle = 0
  for (const [path, file] of bundled) {
    const buf = Buffer.from(await file.body.arrayBuffer())
    if (/\.(js|css|html|json|webmanifest|svg|txt|map)$/.test(path) || path === "/") {
      assertNoForbiddenT3(`bundle:${path}`, buf.toString("utf8"), false)
      scannedBundle++
    }
  }
  assertNoForbiddenT3("src/web/sw.js", readFileSync(join(REPO, "src/web/sw.js"), "utf8"), false)
  assertNoForbiddenT3("src/web/app.webmanifest", readFileSync(join(REPO, "src/web/app.webmanifest"), "utf8"), false)

  // Verify what a real person wrote stays untouched, while engine-written God text is scrubbed.
  const humanMsg: Message = {
    id: "000000000000000000000001",
    project: "lantern",
    from: "you",
    by: "owner",
    text: "Does T3 Code still run on my spare box?",
    at: 1000,
  }
  need(forOwner("message", humanMsg).text === humanMsg.text, "Person's own message containing T3 Code must stay as written.")
  const engineMsg: Message = {
    id: "000000000000000000000002",
    project: "lantern",
    from: "god",
    text: "Open the thread in T3 Code at https://t3.codes/t/abc",
    at: 2000,
  }
  assertNoForbiddenT3("scrubbed engine message", forOwner("message", engineMsg).text, false)

  console.log(`Static contract PASS: @pierre/diffs@1.7.3 pinned, CSP exact, ${scannedBundle} bundled files + sw.js + manifest clean.`)
}

// ============================================================================
// 2. Build local bare repo, shared fake T3 Code, and boot Ichor cleanly
// ============================================================================

const homeRoot = process.env.HOME!
const ichorHome = process.env.ICHOR_HOME!
const t3Home = process.env.T3CODE_HOME!
mkdirSync(ichorHome, { recursive: true })
mkdirSync(t3Home, { recursive: true })
writeFileSync(join(homeRoot, ".gitconfig"), "[user]\n\tname = Lantern Builder\n\temail = builder@lantern.invalid\n[init]\n\tdefaultBranch = main\n")

const gitEnv = {
  PATH: process.env.PATH!,
  HOME: homeRoot,
  GIT_AUTHOR_NAME: "Lantern Builder",
  GIT_AUTHOR_EMAIL: "builder@lantern.invalid",
  GIT_COMMITTER_NAME: "Lantern Builder",
  GIT_COMMITTER_EMAIL: "builder@lantern.invalid",
}

installFakeT3(t3Home)

const receivedLiveTurns: { thread: string; message: string }[] = []
const agentServer = startFakeAgentServer({
  t3Home,
  getAgent: () => t => {
    receivedLiveTurns.push({ thread: t.thread, message: t.message })
    return {
      status: "running",
      pendingRequestCount: 0,
      text: `Understood: applying "${t.message.trim()}" to the weekly reset rule now.`,
    }
  },
  gitEnv,
})

let serverProc: Bun.Subprocess | undefined
let chromeProc: Bun.Subprocess | undefined
async function stopServer() {
  if (!serverProc) return
  try { serverProc.kill("SIGTERM") } catch {}
  await Promise.race([serverProc.exited, Bun.sleep(2_000)])
  if (serverProc.exitCode === null) {
    try { serverProc.kill("SIGKILL") } catch {}
    await serverProc.exited
  }
  serverProc = undefined
}
async function stopAllProcs() {
  await stopServer()
  if (chromeProc) {
    try { chromeProc.kill("SIGTERM") } catch {}
    await Promise.race([chromeProc.exited, Bun.sleep(1_000)])
    if (chromeProc.exitCode === null) { try { chromeProc.kill("SIGKILL") } catch {} }
    chromeProc = undefined
  }
}

try {
  // --- 2a. Clean boot on a truly empty ICHOR_HOME (no ICHOR_DEV, ICHOR_EMPTY=1) to measure real boot & RSS ---
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`

  const spawnIchor = () => {
    const p = Bun.spawn([process.execPath, "src/main.ts"], {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH!,
        HOME: homeRoot,
        ICHOR_HOME: ichorHome,
        T3CODE_HOME: t3Home,
        ICHOR_PORT: String(port),
        ICHOR_HOST: "127.0.0.1",
        ICHOR_ORIGIN: baseUrl,
        ICHOR_OWNER: "owner@lantern.invalid",
        ICHOR_EMPTY: "1",
      },
    })
    serverProc = p
    return p
  }

  const waitHealthy = async (p: Bun.Subprocess) => {
    const t0 = performance.now()
    for (let i = 0; i < 400; i++) {
      if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false)) return Math.round(performance.now() - t0)
      if (p.exitCode !== null) {
        const err = p.stderr && typeof p.stderr !== "number" ? await new Response(p.stderr).text() : ""
        throw new Error(`Ichor exited ${p.exitCode} before /health: ${err}`)
      }
      await Bun.sleep(20)
    }
    throw new Error("Timed out waiting for Ichor /health")
  }

  let app = spawnIchor()
  const emptyBootMs = await waitHealthy(app)
  await Bun.sleep(150)
  const emptyBootRssMB = Number((rssBytes(app.pid) / 1024 / 1024).toFixed(1))

  // Check CSP header on live `/` response
  const rootRes = await fetch(`${baseUrl}/`)
  need(rootRes.ok, `GET / returned ${rootRes.status}`)
  need(rootRes.headers.get("content-security-policy") === EXPECTED_CSP, `Live / CSP header mismatch: ${rootRes.headers.get("content-security-policy")}`)
  assertNoForbiddenT3("live /", await rootRes.text(), false)
  assertNoForbiddenT3("live /sw.js", await (await fetch(`${baseUrl}/sw.js`)).text(), false)

  // Stop the clean-boot server so we can populate the realistic bare repo + ichor.db + transcripts, then start it.
  await stopServer()

  // --- 2b. Build bare Git repository with all required file kinds ---
  const PNG_OLD = makePng(96, 96, [28, 34, 48], [217, 119, 6])
  const PNG_NEW = makePng(96, 96, [20, 44, 38], [52, 211, 153])
  const BIN_OLD = new Uint8Array([0x00, 0x01, 0x02, 0x89, 0xfe, 0xff, 0x00, 0x42, 0x11, 0x22])
  const BIN_NEW = new Uint8Array([0x00, 0x01, 0x02, 0x89, 0xfe, 0xff, 0x00, 0x99, 0xaa, 0xbb, 0xcc])

  const streakBaseLines = Array.from({ length: 120 }, (_, i) =>
    `export const streakRule_${i + 1} = ${i + 1} // baseline rule line ${i + 1}`,
  )
  const streakBase = [
    "export function countStreak(days: readonly number[]): number {",
    "  let run = 0",
    "  for (const d of days) if (d > 0) run++",
    "  return run",
    "}",
    ...streakBaseLines,
    "",
  ].join("\n")

  const bareRepo = makeBareRepo(
    join(homeRoot, "repos"),
    "lantern",
    {
      "README.md": "# Lantern\n\nQuiet reading tracker with weekly streaks and calm shelves.\n",
      "src/streak.ts": streakBase,
      "src/old-meter.ts": [
        "export type MeterStyle = 'short' | 'long'",
        "export function clampDays(n: number): number {",
        "  if (!Number.isFinite(n) || n < 0) return 0",
        "  return Math.floor(n)",
        "}",
        "export function formatMeter(n: number, style: MeterStyle = 'short'): string {",
        "  const days = clampDays(n)",
        "  if (style === 'short') return `${days}d`",
        "  return `${days} days`",
        "}",
        "",
      ].join("\n"),
      "src/legacy-note.ts": "export const legacyNote = 'Old retired streak notice'\n",
      "assets/seal.png": PNG_OLD,
      "assets/data.bin": BIN_OLD,
    },
    gitEnv,
  )

  const baseSha = gitCmd(["--git-dir", bareRepo, "rev-parse", "main"], undefined, gitEnv).trim()

  // Clone into $HOME/ichor/projects/lantern so gitRead and open-<n> worktree discovery use it locally.
  const projMirror = join(ichorHome, "projects", "lantern")
  mkdirSync(join(ichorHome, "projects"), { recursive: true })
  gitCmd(["clone", "-q", bareRepo, projMirror], undefined, gitEnv)

  // Task 1 commit on branch ichor/q1-1-meter:
  // - src/streak.ts: two distant hunks so ~85 folded unchanged lines can be expanded!
  // - src/old-meter.ts -> src/reading-meter.ts (renamed + modified)
  // - src/legacy-note.ts (deleted)
  // - assets/seal.png (updated PNG picture)
  // - assets/data.bin (updated binary)
  // - dist/bundle.min.js (generated file)
  // - src/huge-table.ts (>22,000 lines, >1 MB -> large + multi-part)
  // - src/config-notes.ts (contains SECRET_COMMITTED)
  // - .env.local (secret filename containing SECRET_ENV_FILE)
  const wtTask1 = join(homeRoot, "build-wt-1")
  gitCmd(["worktree", "add", "-q", "-B", "ichor/q1-1-meter", wtTask1, baseSha], projMirror, gitEnv)
  const streakModLines = [...streakBaseLines]
  streakModLines[2] = "export const streakRule_3 = 300 // reset boundary starts on Monday"
  streakModLines[94] = "export const streakRule_95 = 950 // shelf summary badge enabled"
  const streakAfterTask1 = [
    "export function countStreak(days: readonly number[], mondayReset = true): number {",
    "  let run = 0",
    "  for (const d of days) {",
    "    if (d > 0) run++",
    "    else if (mondayReset) break",
    "  }",
    "  return run",
    "}",
    ...streakModLines,
    "",
  ].join("\n")
  writeFileSync(join(wtTask1, "src/streak.ts"), streakAfterTask1)
  rmSync(join(wtTask1, "src/old-meter.ts"))
  writeFileSync(
    join(wtTask1, "src/reading-meter.ts"),
    [
      "export type MeterStyle = 'short' | 'long'",
      "export function clampDays(n: number): number {",
      "  if (!Number.isFinite(n) || n < 0) return 0",
      "  return Math.floor(n)",
      "}",
      "export function formatMeter(n: number, style: MeterStyle = 'short'): string {",
      "  const days = clampDays(n)",
      "  if (style === 'short') return `${days}d`",
      "  return days === 1 ? '1 day in a row' : `${days} days in a row`",
      "}",
      "",
    ].join("\n"),
  )
  rmSync(join(wtTask1, "src/legacy-note.ts"))
  writeFileSync(join(wtTask1, "assets/seal.png"), PNG_NEW)
  writeFileSync(join(wtTask1, "assets/data.bin"), BIN_NEW)
  mkdirSync(join(wtTask1, "dist"), { recursive: true })
  writeFileSync(join(wtTask1, "dist/bundle.min.js"), "/* @generated */ export const v=1;export function f(a){return a+1}\n")
  const hugeLines = Array.from({ length: 22_000 }, (_, i) => `export const tableRow_${i + 1} = "row_${i + 1}_lantern_shelf_entry_value_${(i + 1) * 7}"`)
  writeFileSync(join(wtTask1, "src/huge-table.ts"), `${hugeLines.join("\n")}\n`)
  writeFileSync(
    join(wtTask1, "src/config-notes.ts"),
    `export const sampleHeader = "Authorization: Bearer ${SECRET_COMMITTED}"\nexport const shelfMode = "calm"\n`,
  )
  writeFileSync(join(wtTask1, ".env.local"), `LANTERN_API_KEY=${SECRET_ENV_FILE}\n`)
  gitCmd(["add", "-A"], wtTask1, gitEnv)
  gitCmd(["commit", "-q", "-m", "Add streak meter, seal badge, and shelf table"], wtTask1, gitEnv)
  const task1Sha = gitCmd(["rev-parse", "HEAD"], wtTask1, gitEnv).trim()
  gitCmd(["push", "-q", "-u", "origin", "HEAD:ichor/q1-1-meter"], wtTask1, gitEnv)
  gitCmd(["worktree", "remove", "--force", wtTask1], projMirror, gitEnv)

  // Task 2 running builder worktree strictly under $T3CODE_HOME/worktrees/thr-run-2!
  const wtRun2 = join(t3Home, "worktrees", "thr-run-2")
  gitCmd(["worktree", "add", "-q", "-B", "ichor/q1-2-card", wtRun2, task1Sha], projMirror, gitEnv)
  writeFileSync(
    join(wtRun2, "src/card-summary.ts"),
    "export function cardSummary(days: number): string {\n  return `Active streak: ${days}`\n}\n",
  )
  gitCmd(["add", "-A"], wtRun2, gitEnv)
  gitCmd(["commit", "-q", "-m", "Add streak card summary component"], wtRun2, gitEnv)
  const task2Sha = gitCmd(["rev-parse", "HEAD"], wtRun2, gitEnv).trim()
  gitCmd(["push", "-q", "-u", "origin", "HEAD:ichor/q1-2-card"], wtRun2, gitEnv)
  // Also publish quest branch ichor/q1 pointing at task2Sha so whole-quest view sees both tasks.
  gitCmd(["push", "-q", "origin", `${task2Sha}:refs/heads/ichor/q1`], wtRun2, gitEnv)
  gitCmd(["fetch", "-q", "origin"], projMirror, gitEnv)

  // Leave uncommitted edits in thr-run-2's worktree (tracked change + untracked file with secret!).
  writeFileSync(
    join(wtRun2, "src/card-summary.ts"),
    "export function cardSummary(days: number, monday = true): string {\n  return `Active streak (${monday ? 'Mon' : 'Sun'}): ${days}`\n}\n",
  )
  writeFileSync(
    join(wtRun2, "src/draft-card.ts"),
    `export const draftTitle = "Weekly reading card"\n// made-up key in uncommitted draft: ${SECRET_UNCOMMITTED}\n`,
  )

  // --- 2c. Write fake T3 Code thread for the running builder thr-run-2 ---
  const NOW = Date.now()
  const runningDiffText = [
    "Checked the streak badge and meter helpers in file:///home/dev/lantern/src/streak.ts#L5 and /home/dev/.t3/worktrees/01a2aa13/lantern-q1-2/src/reading-meter.ts:2.",
    "",
    "Earlier reference to check: t3://trial/thr-done-1 (finished builder on hearth).",
    "",
    "Proposed adjustment to the summary card:",
    "",
    "```diff",
    "--- a/src/card-summary.ts",
    "+++ b/src/card-summary.ts",
    "@@ -1,3 +1,3 @@",
    "-export function cardSummary(days: number): string {",
    "-  return `Active streak: ${days}`",
    "+export function cardSummary(days: number, monday = true): string {",
    "+  return `Active streak (${monday ? 'Mon' : 'Sun'}): ${days}`",
    " }",
    "```",
    "",
    `Scratch token from test log: ${SECRET_REPLY}`,
    "",
    "Should the weekly streak reset on Sunday or Monday?",
  ].join("\n")

  writeFakeThread(t3Home, "thr-run-2", {
    threadId: "thr-run-2",
    projectDir: projMirror,
    title: "[BUILDER] Quest 1 Task 2: Streak card",
    provider: "atelier",
    model: "spark",
    effort: "medium",
    fullModel: "atelier/spark:medium",
    branch: "ichor/q1-2-card",
    worktree: wtRun2,
    link: "https://t3.codes/t/thr-run-2",
    status: "running",
    updatedAt: new Date(NOW - 10_000).toISOString(),
    runCount: 1,
    pendingRequestCount: 1,
    messages: [
      {
        role: "user",
        runId: "run-thr-run-2:ordinal:1",
        text: `Build the weekly streak card on branch ichor/q1-2-card.\nDebug header must be hidden: ${SECRET_PROMPT}`,
      },
      {
        role: "assistant",
        runId: "run-thr-run-2:ordinal:1",
        text: runningDiffText,
      },
    ],
  })

  // --- 2d. Write kept gzipped transcripts for ended/failed/lost/god agents + 2 MB transcript ---
  const trDir = join(ichorHome, "transcripts")
  mkdirSync(trDir, { recursive: true, mode: 0o700 })
  const writeGz = (id: string, data: unknown) => {
    writeFileSync(join(trDir, id), gzipSync(Buffer.from(JSON.stringify(data), "utf8")))
  }

  writeGz("tr-leader-1", {
    v: 1,
    size: 460,
    messages: [
      { turn: 1, who: "told", text: "Plan Quest 1: Weekly reading streak meter and summary card." },
      {
        turn: 1,
        who: "agent",
        text: "Reviewed README.md and split the work into three tasks.",
        result: {
          summary: "Build the streak meter, add the live card, and verify shelf accessibility.",
          hard: 2,
          tasks: [
            { n: 1, title: "Update streak meter and seal asset", role: "builder" },
            { n: 2, title: "Build weekly streak summary card", role: "builder" },
            { n: 3, title: "Check shelf keyboard focus order", role: "tester" },
          ],
          tests: ["Streak resets cleanly on Monday", "Seal picture shows before and after"],
        },
      },
    ],
  })

  writeGz("tr-fail-1", {
    v: 1,
    size: 320,
    messages: [
      { turn: 1, who: "told", text: "First try: Update streak meter and seal asset." },
      {
        turn: 1,
        who: "agent",
        text: "First attempt hit a type mismatch in src/streak.ts before renaming the old meter.",
        result: { done: false, result: "Type mismatch on mondayReset argument.", problems: ["Expected boolean parameter"] },
      },
    ],
  })

  writeGz("tr-done-1", {
    v: 1,
    size: 540,
    messages: [
      { turn: 1, who: "told", text: "Second try: Update streak meter, rename old-meter, refresh seal image, and add shelf table." },
      {
        turn: 1,
        who: "agent",
        text: "Updated src/streak.ts, renamed src/old-meter.ts to src/reading-meter.ts, removed src/legacy-note.ts, and refreshed assets/seal.png.",
        result: {
          done: true,
          result: "Updated streak meter, assets, and shelf table cleanly.",
          summary: "All meter checks passed on branch ichor/q1-1-meter.",
          checks: [{ what: "bun test streak", passed: true, saw: "6 pass, 0 fail" }],
        },
      },
    ],
  })

  writeGz("tr-check-1", {
    v: 1,
    size: 260,
    messages: [
      { turn: 1, who: "told", text: "Check Task 1 diff on branch ichor/q1-1-meter." },
      {
        turn: 1,
        who: "agent",
        text: "Verified rename, deletion, seal image, and streak tests.",
        result: { passed: true, checks: [{ what: "diff review", passed: true, saw: "clean" }], problems: [] },
      },
    ],
  })

  writeGz("tr-lost-3", {
    v: 1,
    size: 210,
    messages: [
      { turn: 1, who: "told", text: "Check shelf keyboard focus order across cards." },
      { turn: 1, who: "agent", text: "Started checking focus rings on the shelf list before the worker disconnected." },
    ],
  })

  const godStarted = NOW - 35 * 60_000
  writeGz("tr-god-1", {
    v: 1,
    size: 310,
    messages: [
      { turn: 1, who: "told", text: "Owner wrote: Add a weekly reading streak meter and summary card." },
      {
        turn: 1,
        who: "agent",
        text: "Opening Quest 1 for Lantern.",
        result: { reply: "Posted Quest 1 to add the weekly reading streak meter and card.", quests: [{ title: "Add weekly reading streak meter and summary card" }] },
      },
    ],
  })

  // 2 MB kept transcript on Quest 2 for Speed & Weight stress test (Requirement 5).
  const bigLine = "Checked shelf item alignment and spacing across narrow viewports cleanly.\n"
  const bigChunk = bigLine.repeat(1_300) // ~94 KB per message
  const bigMessages = [{ turn: 1, who: "told", text: "Audit all shelf entries and report timings." }]
  for (let i = 1; i <= 20; i++) {
    bigMessages.push({ turn: 1, who: "agent", text: `Pass ${i}:\n${bigChunk}` })
  }
  const bigTotalBytes = Buffer.byteLength(JSON.stringify(bigMessages), "utf8")
  need(bigTotalBytes > 1_800_000 && bigTotalBytes <= 2_100_000, `Unexpected 2 MB test transcript size: ${bigTotalBytes}`)
  writeGz("tr-big-2mb", {
    v: 1,
    size: bigTotalBytes,
    messages: bigMessages,
  })

  // --- 2e. Seed ichor.db and auth.db (guest session) ---
  const db = new Database(join(ichorHome, "ichor.db"), { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  const put = (kind: string, doc: { id: string } & Record<string, unknown>) =>
    db.run("INSERT OR REPLACE INTO docs VALUES (?, ?, ?)", [kind, doc.id, JSON.stringify(doc)])

  const min = (m: number) => NOW - m * 60_000
  const models: Project["models"] = {
    god: "atelier/quill:high",
    leader: "atelier/quill:high",
    party: "atelier/spark:medium",
    judge: "atelier/quill:high",
    helper: "atelier/swift:low",
  }

  const lanternProject: Project & Record<string, unknown> = {
    id: "lantern",
    name: "Lantern",
    url: bareRepo,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models,
    god: { server: "anvil", thread: "thr-god-1", link: "https://t3.codes/t/thr-god-1", model: models.god, started: godStarted, ended: godStarted + 18_000 },
    godTurns: [
      { started: godStarted, ended: godStarted + 18_000, thread: "thr-god-1", server: "anvil", model: models.god, state: "done", transcript: "tr-god-1", size: 310 },
    ],
  }
  put("project", lanternProject)

  put("user", { id: "owner", name: "Rowan", email: "owner@lantern.invalid", role: "owner", at: min(1200) })
  put("user", { id: "u-mira", name: "Mira", email: "mira@lantern.invalid", role: "guest", at: min(800) })
  put("room", { id: "guild-hall", name: "Guild Hall", owner: "owner", members: ["owner", "u-mira"], gods: ["lantern"], at: min(600) })

  put("leader", {
    id: "leader-sable",
    project: "lantern",
    name: "Sable",
    field: "Reading views",
    avatar: 2,
    xp: 60,
    level: 3,
    delivered: 4,
    memory: [],
    skills: [],
    at: min(2000),
    quest: "q-lantern-1",
  })

  const srvAnvil: Server = {
    id: "anvil",
    ssh: null,
    on: true,
    load: { at: NOW, online: true, cores: 8, load1: 0.4, freeGb: 18, totalGb: 32, diskGb: 120 },
  }
  const srvHearth: Server = {
    id: "hearth",
    ssh: null,
    on: true,
    load: { at: NOW, online: true, cores: 4, load1: 0.2, freeGb: 10, totalGb: 16, diskGb: 80 },
  }
  const srvForge: Server = {
    id: "forge",
    ssh: null,
    on: true,
    load: { at: NOW, online: false, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 40, error: "T3 Code does not run there." },
  }
  put("server", srvAnvil)
  put("server", srvHearth)
  put("server", srvForge)

  const quest1: Quest & Record<string, unknown> = {
    id: "q-lantern-1",
    n: 1,
    project: "lantern",
    room: "guild-hall",
    title: "Add weekly reading streak meter and summary card",
    goal: "Show weekly reading streaks with Monday reset, refreshed seal badge, and clear shelf layout.",
    state: "working",
    round: 1,
    hero: "leader-sable",
    base: baseSha,
    commit: task2Sha,
    at: min(32),
    words: ["Keep the streak counter calm and readable on narrow phones."],
    plan: {
      summary: "Update streak counting and assets in Task 1, build the summary card in Task 2, and check focus order in Task 3.",
      tests: ["Streak resets on Monday", "Seal picture compares before and after"],
      risks: ["Keep large generated tables folded by default"],
      assumed: ["Main branch stays clean during work"],
    },
    leader: { server: "anvil", thread: "thr-leader-1", link: "https://t3.codes/t/thr-leader-1", model: models.leader, started: min(31), ended: min(28) },
    evidence: ["Verified streak counting in file:///home/dev/lantern/src/streak.ts and refreshed assets/seal.png."],
    events: [
      { at: min(32), what: "posted" },
      { at: min(31), what: "leader", who: "leader-sable", server: "anvil", model: models.leader },
      { at: min(28), what: "planned" },
      { at: min(27), what: "begun", n: 1, server: "anvil", model: models.party },
      { at: min(23), what: "again", n: 1, server: "anvil", why: "Type mismatch on mondayReset argument." },
      { at: min(22), what: "begun", n: 1, server: "hearth", model: models.party },
      { at: min(14), what: "done", n: 1, server: "hearth" },
      { at: min(13), what: "check", n: 1, server: "anvil", model: models.helper },
      { at: min(12), what: "begun", n: 2, server: "anvil", model: models.party },
      { at: min(9), what: "begun", n: 3, server: "anvil", model: models.party },
      { at: min(7), what: "lost", n: 3, who: "task", server: "anvil", why: "The worker stopped answering." },
    ],
    agents: [
      { thread: "thr-leader-1", role: "leader", server: "anvil", model: models.leader, branch: "ichor/q1-plan-1", started: min(31), ended: min(28), state: "done", transcript: "tr-leader-1", size: 460 },
      { thread: "thr-fail-1", role: "builder", n: 1, server: "anvil", model: models.party, branch: "ichor/q1-1-meter", started: min(27), ended: min(23), state: "failed", why: "Type mismatch on mondayReset argument.", transcript: "tr-fail-1", size: 320 },
      { thread: "thr-done-1", role: "builder", n: 1, server: "hearth", model: models.party, branch: "ichor/q1-1-meter", started: min(22), ended: min(14), state: "done", transcript: "tr-done-1", size: 540 },
      { thread: "thr-check-1", role: "check", n: 1, server: "anvil", model: models.helper, branch: "ichor/q1-1-check", started: min(13), ended: min(11), state: "done", transcript: "tr-check-1", size: 260 },
      { thread: "thr-run-2", role: "builder", n: 2, server: "anvil", model: models.party, branch: "ichor/q1-2-card", started: min(12), state: "running" },
      { thread: "thr-lost-3", role: "tester", n: 3, server: "anvil", model: models.party, branch: "ichor/q1-3-focus", started: min(9), ended: min(7), state: "lost", why: "The worker stopped answering.", transcript: "tr-lost-3", size: 210 },
    ],
  }
  put("quest", quest1)

  const task1: Task & Record<string, unknown> = {
    id: "t-lantern-1-1",
    quest: "q-lantern-1",
    n: 1,
    title: "Update streak meter and seal asset",
    brief: "Rename old-meter to reading-meter, update streak counting, and refresh assets/seal.png.",
    role: "builder",
    after: [],
    state: "done",
    tries: 2,
    base: baseSha,
    commit: task1Sha,
    summary: "Updated streak meter, seal asset, and shelf table.",
    checked: "Helper check passed on branch ichor/q1-1-meter.",
    run: { server: "hearth", thread: "thr-done-1", link: "https://t3.codes/t/thr-done-1", model: models.party, branch: "ichor/q1-1-meter", started: min(22), ended: min(14) },
    check: { server: "anvil", thread: "thr-check-1", link: "https://t3.codes/t/thr-check-1", model: models.helper, branch: "ichor/q1-1-check", started: min(13), ended: min(11) },
  }
  const task2: Task & Record<string, unknown> = {
    id: "t-lantern-1-2",
    quest: "q-lantern-1",
    n: 2,
    title: "Build weekly streak summary card",
    brief: "Render the active streak summary card and confirm Monday vs Sunday reset.",
    role: "builder",
    after: [1],
    state: "running",
    tries: 1,
    base: task1Sha,
    commit: task2Sha,
    run: { server: "anvil", thread: "thr-run-2", link: "https://t3.codes/t/thr-run-2", model: models.party, branch: "ichor/q1-2-card", started: min(12) },
  }
  const task3: Task & Record<string, unknown> = {
    id: "t-lantern-1-3",
    quest: "q-lantern-1",
    n: 3,
    title: "Check shelf keyboard focus order",
    brief: "Walk through shelf cards with keyboard focus.",
    role: "tester",
    after: [1],
    state: "waiting",
    tries: 1,
    why: "The worker stopped answering.",
    run: { server: "anvil", thread: "thr-lost-3", link: "https://t3.codes/t/thr-lost-3", model: models.party, branch: "ichor/q1-3-focus", started: min(9), ended: min(7) },
  }
  put("task", task1)
  put("task", task2)
  put("task", task3)

  // Quest 2 holds the 2 MB kept transcript for the speed & memory stress test.
  put("quest", {
    id: "q-lantern-2",
    n: 2,
    project: "lantern",
    title: "Audit shelf alignment timings",
    goal: "Record shelf layout timings across viewports.",
    state: "delivered",
    round: 1,
    hero: "leader-sable",
    base: baseSha,
    commit: task1Sha,
    at: min(90),
    ended: min(75),
    built: "Measured shelf layout timings.",
    agents: [
      { thread: "thr-big-2mb", role: "scout", n: 1, server: "anvil", model: models.party, started: min(88), ended: min(78), state: "done", transcript: "tr-big-2mb", size: bigTotalBytes },
    ],
  })

  put("message", { id: "000000000000000000000001", project: "lantern", from: "you", by: "owner", text: "Add a weekly reading streak meter and summary card.", at: min(35), note: "done", became: { kind: "quest", quest: "q-lantern-1" } })
  put("message", { id: "000000000000000000000002", project: "lantern", from: "god", text: "Posted Quest 1 to add the weekly reading streak meter and card.", at: min(34), turn: godStarted, quest: "q-lantern-1" })
  put("message", { id: "000000000000000000000003", project: "lantern", room: "guild-hall", from: "you", by: "u-mira", text: "Looking forward to seeing the reading streak card.", at: min(20) })
  put("settings", { id: "main", rent: { ...rentDefaults } })
  db.close()

  // Seed guest session cookie token in auth.db
  const guestToken = "guest-session-token-inside-test"
  const guestHash = new Bun.CryptoHasher("sha256").update(guestToken).digest("hex")
  const sdb = new Database(join(ichorHome, "auth.db"))
  sdb.run("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
  sdb.run("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?)", [guestHash, "u-mira", "mira@lantern.invalid", "ts", Date.now() + 86_400_000])
  sdb.close()

  // --- Start Ichor with seeded data ---
  app = spawnIchor()
  const seededBootMs = await waitHealthy(app)
  const ownerKey = readFileSync(join(ichorHome, "key"), "utf8").trim()
  const openRes = await fetch(`${baseUrl}/open/${ownerKey}`, { redirect: "manual" })
  const ownerCookie = openRes.headers.getSetCookie().find(c => c.startsWith("ichor="))?.split(";")[0] ?? ""
  need(ownerCookie, "Owner sign-in via /open/<key> failed")
  const guestCookie = `ichor=${guestToken}`

  // ============================================================================
  // 3. Owner HTTP checks + Secret redaction + T3 Code search
  // ============================================================================

  const fetchAs = (cookie: string | null, path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    })

  // Owner reads all /agents/* routes
  const agentListRes = await fetchAs(ownerCookie, "/agents/quest/q-lantern-1")
  need(agentListRes.ok, `Owner /agents/quest/q-lantern-1 failed: ${agentListRes.status}`)
  const agentListTxt = await agentListRes.text()
  assertNoSecrets("/agents/quest/q-lantern-1", agentListTxt)
  assertNoForbiddenT3("/agents/quest/q-lantern-1", agentListTxt, false)
  const agentListJson = JSON.parse(agentListTxt) as { agents: { thread: string; state: string }[] }
  need(agentListJson.agents.length === 6, `Expected 6 agents on q-lantern-1, got ${agentListJson.agents.length}`)

  for (const th of ["thr-leader-1", "thr-fail-1", "thr-done-1", "thr-check-1", "thr-run-2", "thr-lost-3"]) {
    const r = await fetchAs(ownerCookie, `/agents/quest/q-lantern-1/${th}`)
    need(r.ok, `Owner /agents/quest/q-lantern-1/${th} failed: ${r.status}`)
    const txt = await r.text()
    assertNoSecrets(`/agents/quest/q-lantern-1/${th}`, txt)
    assertNoForbiddenT3(`/agents/quest/q-lantern-1/${th}`, txt, false)
    if (th === "thr-run-2") {
      const page = JSON.parse(txt) as { live: boolean; question?: { text: string; count: number }; messages: { text: string }[] }
      need(page.live, "thr-run-2 must be live")
      need(!!page.question && page.question.count === 1 && page.question.text.includes("Sunday or Monday"), `Missing agent question on thr-run-2: ${JSON.stringify(page.question)}`)
      need(page.messages.some(m => m.text.includes("```diff")), "thr-run-2 missing ```diff block")
    }
  }

  const godTurnRes = await fetchAs(ownerCookie, `/agents/god/lantern/${godStarted}`)
  need(godTurnRes.ok, `Owner /agents/god/lantern/${godStarted} failed: ${godTurnRes.status}`)
  const godTurnTxt = await godTurnRes.text()
  assertNoSecrets("god turn", godTurnTxt)
  assertNoForbiddenT3("god turn", godTurnTxt, false)

  // Owner reads /changes/* routes (views, quest, task-1, open-2, commit, file, text, image)
  const viewsRes = await fetchAs(ownerCookie, "/changes/q-lantern-1/views")
  need(viewsRes.ok, `Owner /changes/q-lantern-1/views failed: ${viewsRes.status}`)
  const viewsTxt = await viewsRes.text()
  assertNoSecrets("/changes/views", viewsTxt)
  assertNoForbiddenT3("/changes/views", viewsTxt, false)
  const viewsJson = JSON.parse(viewsTxt) as { views: { id: string }[]; commits: { sha: string }[] }
  need(viewsJson.views.some(v => v.id === "open-2"), `Missing open-2 in views: ${viewsTxt}`)
  need(viewsJson.views.some(v => v.id === "task-1"), `Missing task-1 in views: ${viewsTxt}`)
  need(viewsJson.commits.some(c => c.sha === task1Sha), `Missing task1 commit in views: ${viewsTxt}`)

  const questSumRes = await fetchAs(ownerCookie, "/changes/q-lantern-1/quest")
  need(questSumRes.ok, `Owner /changes/q-lantern-1/quest failed: ${questSumRes.status}`)
  const questSumTxt = await questSumRes.text()
  assertNoSecrets("/changes/quest", questSumTxt)
  assertNoForbiddenT3("/changes/quest", questSumTxt, false)
  const questSum = JSON.parse(questSumTxt) as {
    mark: string
    files: { path: string; old?: string; state: string; kind: string; generated?: boolean; large?: boolean }[]
  }
  const byPath = new Map(questSum.files.map(f => [f.path, f]))
  need(byPath.get("src/reading-meter.ts")?.state === "renamed" && byPath.get("src/reading-meter.ts")?.old === "src/old-meter.ts", "Missing renamed file")
  need(byPath.get("src/legacy-note.ts")?.state === "deleted", "Missing deleted file")
  need(byPath.get("assets/data.bin")?.kind === "binary", "Missing binary file")
  need(byPath.get("assets/seal.png")?.kind === "image", "Missing image file")
  need(byPath.get("dist/bundle.min.js")?.generated === true, "Missing generated file")
  need(byPath.get("src/huge-table.ts")?.large === true, "Missing huge/large file")
  need(byPath.get(".env.local")?.kind === "hidden", "Secret filename .env.local must be kind=hidden")

  // Verify secret-bearing files are scrubbed or refused
  const cfgPatchRes = await fetchAs(ownerCookie, `/changes/q-lantern-1/quest/file?mark=${encodeURIComponent(questSum.mark)}&path=src/config-notes.ts`)
  need(cfgPatchRes.ok, "src/config-notes.ts patch failed")
  const cfgPatchTxt = await cfgPatchRes.text()
  assertNoSecrets("src/config-notes.ts patch", cfgPatchTxt)
  need(cfgPatchTxt.includes("(hidden)"), "Expected (hidden) marker in src/config-notes.ts patch")

  const cfgTextRes = await fetchAs(ownerCookie, `/changes/q-lantern-1/quest/text?mark=${encodeURIComponent(questSum.mark)}&path=src/config-notes.ts`)
  need(cfgTextRes.ok, "src/config-notes.ts text failed")
  assertNoSecrets("src/config-notes.ts text", await cfgTextRes.text())

  const envPatchRes = await fetchAs(ownerCookie, `/changes/q-lantern-1/quest/file?mark=${encodeURIComponent(questSum.mark)}&path=.env.local`)
  need(envPatchRes.status === 404, `.env.local patch must be refused with 404, got ${envPatchRes.status}`)
  assertNoSecrets(".env.local 404", await envPatchRes.text())

  // Verify uncommitted work (open-2) and redaction of SECRET_UNCOMMITTED
  const openSumRes = await fetchAs(ownerCookie, "/changes/q-lantern-1/open-2")
  need(openSumRes.ok, `Owner /changes/q-lantern-1/open-2 failed: ${openSumRes.status}`)
  const openSum = JSON.parse(await openSumRes.text()) as { mark: string; open?: boolean; files: { path: string }[] }
  need(openSum.open === true, "open-2 summary must have open=true")
  need(openSum.files.some(f => f.path === "src/draft-card.ts"), `Missing untracked src/draft-card.ts in open-2: ${JSON.stringify(openSum.files)}`)
  const draftPatchRes = await fetchAs(ownerCookie, `/changes/q-lantern-1/open-2/file?mark=${encodeURIComponent(openSum.mark)}&path=src/draft-card.ts`)
  need(draftPatchRes.ok, "open-2 src/draft-card.ts patch failed")
  const draftPatchTxt = await draftPatchRes.text()
  assertNoSecrets("open-2 src/draft-card.ts", draftPatchTxt)
  need(draftPatchTxt.includes("(hidden)"), "Expected (hidden) marker in uncommitted src/draft-card.ts patch")

  // Verify before/after PNG image endpoints
  for (const side of ["old", "new"] as const) {
    const imgRes = await fetchAs(ownerCookie, `/changes/q-lantern-1/quest/image?mark=${encodeURIComponent(questSum.mark)}&path=assets/seal.png&side=${side}`)
    need(imgRes.ok && imgRes.headers.get("content-type") === "image/png", `assets/seal.png ${side} image failed: ${imgRes.status}`)
  }

  // Verify kept transcript files on disk contain zero secrets
  for (const name of readdirSync(trDir)) {
    const raw = Bun.gunzipSync(readFileSync(join(trDir, name)))
    assertNoSecrets(`transcript file ${name}`, new TextDecoder().decode(raw))
  }

  // ============================================================================
  // 4. Guest & Unauthenticated isolation (HTTP + WebSocket + all owner orders)
  // ============================================================================

  const protectedPaths = [
    "/agents/quest/q-lantern-1",
    "/agents/quest/q-lantern-1/thr-run-2",
    "/agents/quest/q-lantern-1/thr-done-1",
    "/agents/quest/q-lantern-1/thr-fail-1",
    "/agents/quest/q-lantern-1/thr-lost-3",
    "/agents/quest/q-lantern-2/thr-big-2mb",
    "/agents/god/lantern",
    `/agents/god/lantern/${godStarted}`,
    "/changes/q-lantern-1/views",
    "/changes/q-lantern-1/quest",
    "/changes/q-lantern-1/task-1",
    "/changes/q-lantern-1/open-2",
    `/changes/q-lantern-1/commit-${task1Sha}`,
    `/changes/q-lantern-1/quest/file?mark=${encodeURIComponent(questSum.mark)}&path=src/streak.ts`,
    `/changes/q-lantern-1/quest/text?mark=${encodeURIComponent(questSum.mark)}&path=src/streak.ts`,
    `/changes/q-lantern-1/quest/image?mark=${encodeURIComponent(questSum.mark)}&path=assets/seal.png&side=new`,
    `/changes/q-lantern-1/open-2/file?mark=${encodeURIComponent(openSum.mark)}&path=src/draft-card.ts`,
  ]

  const GUEST_FORBIDDEN_STRINGS = [
    "thr-run-2", "thr-done-1", "thr-leader-1", "thr-big-2mb",
    "src/streak.ts", "src/reading-meter.ts", "src/draft-card.ts", "assets/seal.png",
    "mondayReset", "cardSummary",
    "anvil", "hearth", "forge",
    "atelier/spark", "atelier/quill", "atelier/swift",
    ...ALL_SECRETS,
  ]

  const assertGuestClean = (where: string, body: string) => {
    assertNoForbiddenT3(where, body, false)
    for (const s of GUEST_FORBIDDEN_STRINGS) {
      if (body.includes(s)) throw new Error(`Guest/unauth leak (${JSON.stringify(s)}) in ${where}`)
    }
  }

  for (const p of protectedPaths) {
    const rUnauth = await fetchAs(null, p)
    need(rUnauth.status === 401, `Unauth GET ${p} expected 401, got ${rUnauth.status}`)
    assertGuestClean(`unauth ${p}`, await rUnauth.text())

    const rGuest = await fetchAs(guestCookie, p)
    need(rGuest.status === 404, `Guest GET ${p} expected 404, got ${rGuest.status}`)
    assertGuestClean(`guest ${p}`, await rGuest.text())
  }

  // Unauthenticated WebSocket /live must be 401
  const liveUnauth = await fetch(`${baseUrl}/live`)
  need(liveUnauth.status === 401, `Unauth /live expected 401, got ${liveUnauth.status}`)

  // Connect WebSocket /live as guest and as owner
  const connectWs = (cookie: string) => {
    const rawFrames: string[] = []
    const parsed: any[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: baseUrl } } as never)
    ws.onmessage = ev => {
      const s = String(ev.data)
      rawFrames.push(s)
      parsed.push(JSON.parse(s))
    }
    return {
      rawFrames,
      parsed,
      async waitFor<T>(label: string, fn: (m: any) => T, ms = 4000): Promise<NonNullable<T>> {
        for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(15)) {
          for (const m of parsed) {
            const v = fn(m)
            if (v) return v as NonNullable<T>
          }
        }
        throw new Error(`WS timeout: ${label}`)
      },
      send(obj: Record<string, unknown>) { ws.send(JSON.stringify(obj)) },
      close() { ws.close() },
    }
  }

  const wsGuest = connectWs(guestCookie)
  const guestHello = await wsGuest.waitFor("guest hello", m => m.hello ? m : undefined)
  need(guestHello.me?.role === "guest", "Expected guest role in hello")
  assertGuestClean("guest hello", JSON.stringify(guestHello))

  // Guest sends every owner-only order and must be refused on every single one!
  const ownerOnlyOrders: Record<string, unknown>[] = [
    { order: "agent.say", quest: "q-lantern-1", thread: "thr-run-2", text: "Guest attempt" },
    { order: "quest", id: "q-lantern-1", what: "pause" },
    { order: "project", id: "lantern", name: "Hijack" },
    { order: "logo", project: "lantern", pick: "none" },
    { order: "server", id: "evil", ssh: "evil", on: true },
    { order: "server.gone", id: "anvil" },
    { order: "leader", id: "leader-sable", name: "Bad" },
    { order: "leader.forget", id: "leader-sable", memory: "m1" },
    { order: "memory.add", project: "lantern", text: "Bad" },
    { order: "memory.forget", project: "lantern", memory: "m1" },
    { order: "fresh", project: "lantern", after: "" },
    { order: "tavern", project: "lantern", text: "Bad" },
    { order: "room", name: "BadRoom", gods: ["lantern"] },
    { order: "room.invite", id: "guild-hall" },
    { order: "room.kick", id: "guild-hall", user: "owner" },
    { order: "care", project: "lantern", kind: "tidy" },
    { order: "routine.undo", id: "r1" },
    { order: "suggestion", id: "s1", what: "no" },
    { order: "habit", project: "lantern", when: "every day at 09:00", text: "x" },
    { order: "habit.gone", id: "h1" },
    { order: "rent", on: true },
    { order: "rent.stop" },
    { order: "rent.go" },
    { order: "home", url: "" },
    { order: "home.list", ask: 1 },
    { order: "home.read", path: "god/INSTRUCTIONS.md", ask: 2 },
    { order: "home.save", ops: [], why: "no", ask: 3 },
    { order: "home.history", ask: 4 },
    { order: "home.takeBack", version: "aaaaaaa", ask: 5 },
    { order: "home.refresh", ask: 6 },
  ]
  for (const payload of ownerOnlyOrders) {
    const beforeCount = wsGuest.parsed.length
    wsGuest.send(payload)
    const reply = await wsGuest.waitFor(`guest refusal for ${payload.order}`, () =>
      wsGuest.parsed.length > beforeCount ? wsGuest.parsed[wsGuest.parsed.length - 1] : undefined)
    need(typeof reply.wrong === "string" && reply.wrong.length > 0, `Guest order ${payload.order} was not refused: ${JSON.stringify(reply)}`)
    assertGuestClean(`guest refusal ${payload.order}`, JSON.stringify(reply))
  }

  // Owner WebSocket hello check: verify no Run.link, no Quest.agents, no Project.godTurns, and T3 Code ONLY on server `forge`!
  const wsOwner = connectWs(ownerCookie)
  const ownerHello = await wsOwner.waitFor("owner hello", m => m.hello ? m : undefined)
  const ownerHelloJson = JSON.stringify(ownerHello)
  assertNoSecrets("owner hello", ownerHelloJson)
  // Check non-server docs have ZERO T3 Code mentions at all!
  const { server: ownerServers, ...nonServerDocs } = ownerHello.docs as Record<string, unknown>
  assertNoForbiddenT3("owner hello non-server docs", JSON.stringify(nonServerDocs), false)
  // Server docs may ONLY have the named server-settings exceptions!
  assertNoForbiddenT3("owner hello server docs", JSON.stringify(ownerServers), true)
  need(JSON.stringify(ownerServers).includes("T3 Code does not run there."), "Expected named server-settings diagnostic on forge")
  need(!ownerHelloJson.includes("t3.codes"), "Run.link leaked t3.codes into owner hello")
  need(!("agents" in (ownerHello.docs.quest[0] ?? {})), "Quest.agents must be stripped from owner hello")
  need(!("godTurns" in (ownerHello.docs.project[0] ?? {})), "Project.godTurns must be stripped from owner hello")

  wsGuest.close()
  wsOwner.close()
  console.log(`Auth, guest (${ownerOnlyOrders.length} orders + ${protectedPaths.length} HTTP routes), secret & socket checks PASS.`)

  // ============================================================================
  // 5. Speed & Weight: huge change + 2 MB transcript while polling /health
  // ============================================================================

  await Bun.sleep(200)
  const rssBeforeStress = rssBytes(app.pid)
  let pollingHealth = true
  let maxHealthMs = 0
  let healthSamples = 0
  const healthLoop = (async () => {
    while (pollingHealth) {
      const t0 = performance.now()
      const r = await fetch(`${baseUrl}/health`)
      const ms = performance.now() - t0
      need(r.ok, `/health failed during load: ${r.status}`)
      if (ms > maxHealthMs) maxHealthMs = ms
      healthSamples++
      await Bun.sleep(25)
    }
  })()

  for (let round = 0; round < 3; round++) {
    const [huge1Res, bigTrRes] = await Promise.all([
      fetchAs(ownerCookie, `/changes/q-lantern-1/quest/file?mark=${encodeURIComponent(questSum.mark)}&path=src/huge-table.ts`),
      fetchAs(ownerCookie, "/agents/quest/q-lantern-2/thr-big-2mb"),
    ])
    need(huge1Res.ok, `Huge file part 1 failed: ${huge1Res.status}`)
    need(bigTrRes.ok, `2 MB transcript fetch failed: ${bigTrRes.status}`)
    const huge1 = await huge1Res.json() as { patch: string; whole: boolean; next?: string }
    const bigTr = await bigTrRes.json() as { first: number; total: number; messages: { i: number; parts?: number }[] }
    need(huge1.whole === false && !!huge1.next, "Huge file must be paged (whole=false, next set)")
    need(bigTr.total === 21, `Expected 21 messages in 2 MB transcript, got ${bigTr.total}`)

    const [huge2Res, bigPartRes, bigOlderRes] = await Promise.all([
      fetchAs(ownerCookie, `/changes/q-lantern-1/quest/file?mark=${encodeURIComponent(questSum.mark)}&path=src/huge-table.ts&part=${encodeURIComponent(huge1.next!)}`),
      fetchAs(ownerCookie, `/agents/quest/q-lantern-2/thr-big-2mb?message=${bigTr.messages.at(-1)!.i}&part=1`),
      bigTr.first > 0 ? fetchAs(ownerCookie, `/agents/quest/q-lantern-2/thr-big-2mb?before=${bigTr.first}`) : Promise.resolve(new Response("{}", { status: 200 })),
    ])
    need(huge2Res.ok, `Huge file part 2 failed: ${huge2Res.status}`)
    need(bigPartRes.ok, `2 MB transcript message part 1 failed: ${bigPartRes.status}`)
    need(bigOlderRes.ok, `2 MB transcript older page failed: ${bigOlderRes.status}`)
    await Promise.all([huge2Res.text(), bigPartRes.text(), bigOlderRes.text()])
  }

  pollingHealth = false
  await healthLoop
  await Bun.sleep(400)
  const rssAfterStress = rssBytes(app.pid)
  const rssDeltaMB = (rssAfterStress - rssBeforeStress) / 1024 / 1024
  need(healthSamples >= 3, `Expected multiple /health samples during load, got ${healthSamples}`)
  need(maxHealthMs < 500, `/health took ${maxHealthMs.toFixed(1)} ms during huge diff + 2 MB transcript (limit 500 ms)`)
  need(rssDeltaMB <= 60, `Process RSS grew by ${rssDeltaMB.toFixed(1)} MB after huge diff + 2 MB transcript (limit 60 MB)`)
  console.log(
    `Speed & memory PASS: emptyBoot=${emptyBootMs}ms (${emptyBootRssMB}MB), seededBoot=${seededBootMs}ms, healthMax=${maxHealthMs.toFixed(1)}ms (${healthSamples} samples), rssDelta=${rssDeltaMB >= 0 ? "+" : ""}${rssDeltaMB.toFixed(1)}MB.`,
  )

  // ============================================================================
  // 6. Real Chromium browser walkthrough, delivery + restart, and 8 screenshots
  // ============================================================================

  const chromeBin = findChromium()
  if (!chromeBin) {
    console.log("Chromium not found via findChromium(); non-browser checks passed, skipping browser walkthrough and screenshots.")
    process.exit(0)
  }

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
    `--user-data-dir=${join(homeRoot, "chrome-profile")}`,
    "about:blank",
  ], { stdout: "ignore", stderr: "pipe" })

  let pageWs = ""
  for (let i = 0; i < 120; i++) {
    try {
      const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as { type: string; webSocketDebuggerUrl?: string }[]
      const pg = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
      if (pg?.webSocketDebuggerUrl) { pageWs = pg.webSocketDebuggerUrl; break }
    } catch {}
    await Bun.sleep(100)
  }
  need(pageWs, `Could not connect to Chromium CDP (${chromeBin})`)

  const cdp = new CDP(pageWs)
  await cdp.ready()
  await cdp.send("Page.enable")
  await cdp.send("Runtime.enable")
  await cdp.send("Network.enable")
  await cdp.send("Log.enable")
  await cdp.send("DOM.enable")

  // Track every network request, console error, exception, CSP violation, and Worker.postMessage payload.
  const externalRequests: string[] = []
  const consoleErrors: string[] = []
  const loadedUrls = new Set<string>()
  let trackPhase: "first" | "changes" | "other" = "first"
  const phaseAssets = { first: new Set<string>(), changes: new Set<string>() }

  cdp.on("Network.requestWillBeSent", p => {
    const u = String(p.request?.url ?? "")
    if (!u || u.startsWith("data:") || u.startsWith("blob:") || u.startsWith("about:")) return
    if (!u.startsWith(baseUrl) && !u.startsWith(`ws://127.0.0.1:${port}`)) {
      externalRequests.push(u)
      return
    }
    const path = new URL(u).pathname
    loadedUrls.add(path)
    if (trackPhase === "first" && (path === "/" || path.endsWith(".js") || path.endsWith(".css"))) {
      phaseAssets.first.add(path)
    } else if (trackPhase === "changes" && (path.endsWith(".js") || path.endsWith(".css"))) {
      if (!phaseAssets.first.has(path)) phaseAssets.changes.add(path)
    }
  })
  cdp.on("Runtime.exceptionThrown", p => {
    consoleErrors.push(`exception: ${p.exceptionDetails?.text ?? ""} ${p.exceptionDetails?.exception?.description ?? ""}`.trim())
  })
  cdp.on("Runtime.consoleAPICalled", p => {
    if (p.type === "error") {
      const txt = (p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ")
      consoleErrors.push(`console.error: ${txt}`)
    }
  })
  cdp.on("Log.entryAdded", p => {
    if (p.entry?.level === "error") consoleErrors.push(`log.error: ${p.entry.text}`)
  })

  // Inject CSP violation listener + Worker.prototype.postMessage inspector before any page script runs.
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__ichorCspViolations = [];
      document.addEventListener("securitypolicyviolation", e => {
        window.__ichorCspViolations.push({
          violatedDirective: e.violatedDirective,
          blockedURI: e.blockedURI,
          sourceFile: e.sourceFile,
        });
      });
      window.__ichorWorkerPayloads = [];
      const origPost = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(msg, ...rest) {
        try {
          const s = typeof msg === "string" ? msg : JSON.stringify(msg);
          if (s && window.__ichorWorkerPayloads.length < 400) {
            window.__ichorWorkerPayloads.push(s.slice(0, 60000));
          }
        } catch {}
        return origPost.call(this, msg, ...rest);
      };
    })();`,
  })

  const setViewport = async (width: number, height: number, mobile: boolean, scheme: "dark" | "light") => {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] })
    await Bun.sleep(150)
  }

  const waitFor = async (expr: string, label: string, ms = 30_000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (await cdp.eval<boolean>(`Boolean(${expr})`)) return
      await Bun.sleep(60)
    }
    const diag = await cdp.eval<string>(`JSON.stringify({
      hash: location.hash,
      tree: !!document.querySelector(".chg-tree-list"),
      diffs: document.querySelectorAll("diffs-container").length,
      err: document.querySelector(".chg-state-err")?.textContent?.trim(),
      text: (document.body?.textContent || "").replace(/\\s+/g, " ").slice(0, 400),
    })`).catch(() => "{}")
    throw new Error(`Browser timeout waiting for: ${label} | diag=${diag} | console=${JSON.stringify(consoleErrors)}`)
  }

  // Deep DOM + Shadow DOM audit run on every visited page!
  const auditPage = async (label: string, opts: { allowServerT3?: boolean; phone?: boolean } = {}) => {
    const res = await cdp.eval<{
      text: string
      html: string
      badLinks: string[]
      csp: unknown[]
      workerJoined: string
      overflowX: boolean
      scrollW: number
      clientW: number
    }>(`(() => {
      const texts = [];
      const htmls = [];
      const badLinks = [];
      const walk = root => {
        if (!root) return;
        if (root.innerHTML) htmls.push(root.innerHTML);
        if (root.textContent) texts.push(root.textContent);
        const links = root.querySelectorAll ? root.querySelectorAll("a[href]") : [];
        for (const a of links) {
          const h = (a.getAttribute("href") || "").trim();
          if (/^(file:|t3:|t3code:)/i.test(h) || /t3\\.codes/i.test(h)) badLinks.push(h);
        }
        const all = root.querySelectorAll ? root.querySelectorAll("*") : [];
        for (const el of all) {
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document.documentElement);
      const scrollW = document.documentElement.scrollWidth;
      const clientW = document.documentElement.clientWidth;
      return {
        text: texts.join("\\n"),
        html: htmls.join("\\n"),
        badLinks,
        csp: window.__ichorCspViolations || [],
        workerJoined: (window.__ichorWorkerPayloads || []).join("\\n"),
        overflowX: scrollW > clientW + 1,
        scrollW,
        clientW,
      };
    })()`)

    need(res.csp.length === 0, `CSP violation on ${label}: ${JSON.stringify(res.csp)}`)
    need(res.badLinks.length === 0, `Forbidden links on ${label}: ${JSON.stringify(res.badLinks)}`)
    need(!res.overflowX, `Horizontal overflow on ${label}: scrollWidth=${res.scrollW} > clientWidth=${res.clientW}`)
    assertNoSecrets(`DOM text on ${label}`, res.text)
    assertNoSecrets(`DOM html on ${label}`, res.html)
    assertNoSecrets(`Worker.postMessage on ${label}`, res.workerJoined)
    assertNoForbiddenT3(`DOM text on ${label}`, res.text, !!opts.allowServerT3)
    assertNoForbiddenT3(`DOM html on ${label}`, res.html, !!opts.allowServerT3)

    if (opts.phone) {
      const phoneCheck = await cdp.eval<{ smallButtons: string[]; textareaFont: number | null }>(`(() => {
        const small = [];
        for (const el of document.querySelectorAll("button, a.button, [role=tab]")) {
          const st = getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden") continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.height < 43.5 && !el.closest(".chg-file-actions, .chg-tree-row, .ag-prompt-sum, .more-btn, .chg-hit-nav, .chg-inline-actions")) {
            const name = (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 30);
            if (name) small.push(name + ":" + Math.round(r.height) + "px");
          }
        }
        const ta = document.querySelector("textarea");
        const taFont = ta ? parseFloat(getComputedStyle(ta).fontSize) : null;
        return { smallButtons: small, textareaFont: taFont };
      })()`)
      if (phoneCheck.textareaFont !== null) {
        need(phoneCheck.textareaFont >= 16, `Phone textarea font < 16px on ${label}: ${phoneCheck.textareaFont}px`)
      }
    }
  }

  // --- 6a. Sign in as owner on desktop dark, check first page loads ZERO diff library ---
  await setViewport(1440, 900, false, "dark")
  trackPhase = "first"
  await cdp.send("Page.navigate", { url: `${baseUrl}/open/${ownerKey}` })
  await waitFor(`document.querySelector(".rail .mn-row")`, "owner first page loaded")
  await Bun.sleep(250)
  await auditPage("first-page")

  // Verify first page loaded ZERO diff worker / @pierre/diffs chunks
  const firstPageDiffLeaks = [...phaseAssets.first].filter(p => p.startsWith(DIFF_WORKER_PREFIX))
  need(firstPageDiffLeaks.length === 0, `First page loaded diff worker prematurely: ${firstPageDiffLeaks.join(", ")}`)
  let firstRaw = 0, firstGz = 0
  for (const path of phaseAssets.first) {
    const buf = Buffer.from(await (await fetch(`${baseUrl}${path}`)).arrayBuffer())
    firstRaw += buf.length
    firstGz += gzipSync(buf).length
    if (path.endsWith(".js")) {
      const txt = buf.toString("utf8")
      need(!txt.includes("diffs-container") && !txt.includes("@pierre/diffs"), `First page JS ${path} included @pierre/diffs`)
    }
  }

  for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x: 700, y: 4, button: "left", clickCount: 1 })

  // --- 6b. Click like a person: Board -> Quest card -> Tabs -> Every agent ---
  trackPhase = "other"
  await cdp.send("Page.navigate", { url: `${baseUrl}/#w/lantern/board` })
  await waitFor(`document.querySelector("aside [data-quest]")`, "quest card on board")
  await auditPage("board")

  // Click Quest 1 card
  await waitFor(`document.querySelector('[data-quest="q-lantern-1"] a[href$="/quest/q-lantern-1"]')`, "the card of quest 1 links to its page")
  await cdp.eval(`document.querySelector('[data-quest="q-lantern-1"] a[href$="/quest/q-lantern-1"]').click()`)
  await waitFor(`document.querySelector('[role="tab"]') && location.hash.includes("q-lantern-1")`, "quest page opened from card")
  await Bun.sleep(200)
  await auditPage("quest-tab")

  const clickTab = async (name: string) => {
    const ok = await cdp.eval<boolean>(`(() => {
      const t = [...document.querySelectorAll('[role="tab"]')].find(el => (el.textContent || "").trim().startsWith(${JSON.stringify(name)}));
      if (!t) return false;
      t.click();
      return true;
    })()`)
    need(ok, `Could not find tab "${name}"`)
    await Bun.sleep(200)
  }

  // Proof tab
  await clickTab("Proof")
  await waitFor(`location.hash.includes("/proof")`, "Proof tab active")
  await auditPage("proof-tab")

  // Changes tab FIRST (before opening any agent's ```diff block) so we measure the true lazy weight of Changes + @pierre/diffs!
  trackPhase = "changes"
  await clickTab("Changes")
  await waitFor(`document.querySelector(".chg-tree-list") && document.querySelector("diffs-container")`, "Changes tab and @pierre/diffs rendered")
  for (let i = 0; i < 100 && ![...phaseAssets.changes].some(p => p.startsWith(DIFF_WORKER_PREFIX)); i++) await Bun.sleep(50)
  await Bun.sleep(400)
  trackPhase = "other"

  let changesRaw = 0, changesGz = 0
  for (const path of phaseAssets.changes) {
    const buf = Buffer.from(await (await fetch(`${baseUrl}${path}`)).arrayBuffer())
    changesRaw += buf.length
    changesGz += gzipSync(buf).length
  }
  need([...phaseAssets.changes].some(p => p.startsWith(DIFF_WORKER_PREFIX)), `Expected diff worker to load when opening Changes, got: ${[...phaseAssets.changes].join(", ")}`)

  // Click src/streak.ts in file tree
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll(".chg-tree-file")].find(b => (b.textContent || "").includes("streak.ts"));
    btn?.click();
  })()`)
  await waitFor(`document.querySelector('[data-file-card="src/streak.ts"] diffs-container')?.shadowRoot?.querySelector('[data-line]')`, "src/streak.ts diff rendered")
  await Bun.sleep(250)

  // Verify Unified & Side by side toggle
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll(".chg-seg button")].find(b => b.textContent?.trim() === "Side by side");
    btn?.click();
  })()`)
  await waitFor(`(() => {
    const btn = [...document.querySelectorAll(".chg-seg button")].find(b => b.textContent?.trim() === "Side by side");
    return btn?.getAttribute("aria-pressed") === "true";
  })()`, "Side by side mode active")
  await Bun.sleep(250)

  // --- 4 Changes Page screenshots (Desktop Dark/Light in Side by side, Phone 390 Dark/Light on src/streak.ts) ---
  await setViewport(1440, 900, false, "dark")
  await cdp.eval(`document.querySelector('[data-file-card="src/streak.ts"]')?.scrollIntoView({ block: 'start' })`)
  await Bun.sleep(250)
  await auditPage("changes-desktop-dark")
  if (shotsDir) await cdp.shot(join(shotsDir, "q15-7-changes-desktop-dark.png"))

  await setViewport(1440, 900, false, "light")
  await Bun.sleep(250)
  await auditPage("changes-desktop-light")
  if (shotsDir) await cdp.shot(join(shotsDir, "q15-7-changes-desktop-light.png"))

  await setViewport(390, 844, true, "dark")
  await cdp.eval(`document.querySelector('[data-file-card="src/streak.ts"]')?.scrollIntoView({ block: 'start' })`)
  await Bun.sleep(300)
  await auditPage("changes-phone-dark", { phone: true })
  if (shotsDir) await cdp.shot(join(shotsDir, "q15-7-changes-phone-dark.png"))

  await setViewport(390, 844, true, "light")
  await cdp.eval(`document.querySelector('[data-file-card="src/streak.ts"]')?.scrollIntoView({ block: 'start' })`)
  await Bun.sleep(300)
  await auditPage("changes-phone-light", { phone: true })
  if (shotsDir) await cdp.shot(join(shotsDir, "q15-7-changes-phone-light.png"))

  // Back to Desktop Dark: switch to Unified, then expand folded unchanged lines inside @pierre/diffs shadow root!
  await setViewport(1440, 900, false, "dark")
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll(".chg-seg button")].find(b => b.textContent?.trim() === "Unified");
    btn?.click();
  })()`)
  await Bun.sleep(200)

  const linesBeforeExpand = await cdp.eval<number>(
    `document.querySelector('[data-file-card="src/streak.ts"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0`,
  )
  const clickedExpand = await cdp.eval<boolean>(`(() => {
    const sr = document.querySelector('[data-file-card="src/streak.ts"] diffs-container')?.shadowRoot;
    const btn = sr?.querySelector('[data-expand-index="1"] [data-expand-button]') ?? sr?.querySelector('[data-expand-button]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`)
  need(clickedExpand, "Could not find expand folded lines button in src/streak.ts diff")
  await waitFor(
    `(document.querySelector('[data-file-card="src/streak.ts"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0) > ${linesBeforeExpand}`,
    "folded unchanged lines expanded",
  )
  const linesAfterExpand = await cdp.eval<number>(
    `document.querySelector('[data-file-card="src/streak.ts"] diffs-container')?.shadowRoot?.querySelectorAll('[data-line]').length ?? 0`,
  )

  // Verify Before & After images loaded for assets/seal.png
  await cdp.eval(`document.querySelector('[data-file-card="assets/seal.png"]')?.scrollIntoView({ block: 'start' })`)
  await waitFor(`(() => {
    const imgs = [...document.querySelectorAll('[data-file-card="assets/seal.png"] img')];
    return imgs.length >= 2 && imgs.every(i => i.complete && i.naturalWidth > 0);
  })()`, "Before and After images loaded for assets/seal.png")

  // Switch to uncommitted changes (open-2) via picker
  await cdp.eval(`(() => {
    const sel = document.querySelector("select.chg-pick");
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(sel, "open-2");
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  })()`)
  await waitFor(`document.querySelector(".chg-open-banner") && (document.body?.textContent || "").includes("draft-card.ts")`, "open-2 uncommitted view loaded")
  await auditPage("changes-open-2")

  // Switch to one commit (commit-<task1Sha>) via picker
  await cdp.eval(`(() => {
    const sel = document.querySelector("select.chg-pick");
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(sel, ${JSON.stringify(`commit-${task1Sha}`)});
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  })()`)
  await waitFor(`document.querySelector(".chg-sha") && (document.body?.textContent || "").includes("reading-meter.ts")`, "single commit view loaded")
  await auditPage("changes-commit")

  // Agents tab: inspect all agents (Leader, finished builder, earlier failed try, check, running builder, lost agent)
  await clickTab("Agents")
  await waitFor(`document.querySelectorAll(".ag-row").length >= 4`, "Agents list rendered")
  await auditPage("agents-tab")

  // Open Leader, finished builder, earlier failed try, and lost agent via links on Agents tab
  for (const th of ["thr-leader-1", "thr-done-1", "thr-fail-1", "thr-lost-3"]) {
    await cdp.send("Page.navigate", { url: `${baseUrl}/#w/lantern/quest/q-lantern-1/agent/${th}` })
    await waitFor(`document.querySelector(".ag-head") && document.querySelector(".ag-msg")`, `agent page ${th}`)
    await Bun.sleep(150)
    await auditPage(`agent-${th}`)
  }

  // Open God turn page
  await cdp.send("Page.navigate", { url: `${baseUrl}/#w/lantern/god/${godStarted}` })
  await waitFor(`document.querySelector(".ag-head") && document.querySelector(".ag-msg")`, "God turn page")
  await Bun.sleep(150)
  await auditPage("god-turn")

  // Navigate back to Agents tab and click running builder thr-run-2 like a person
  await cdp.send("Page.navigate", { url: `${baseUrl}/#w/lantern/quest/q-lantern-1/agents` })
  await waitFor(`document.querySelector('a.ag-row[href*="thr-run-2"]')`, "thr-run-2 row on Agents tab")
  await cdp.eval(`document.querySelector('a.ag-row[href*="thr-run-2"]').click()`)
  await waitFor(`document.querySelector(".ag-question") && document.querySelector(".ag-say textarea")`, "running agent page with question and composer")
  await waitFor(`document.querySelector("diffs-container")`, "```diff block drawn by @pierre/diffs on Agent page")
  await Bun.sleep(300)

  // Verify local paths became Changes links (never file:)
  const agentPathLinks = await cdp.eval<string[]>(`
    [...document.querySelectorAll(".ag-msg a[href]")].map(a => a.getAttribute("href") || "")
  `)
  need(agentPathLinks.some(h => h.includes("/changes/") && h.includes("streak.ts")), `Expected local file path to become Changes link, got: ${JSON.stringify(agentPathLinks)}`)
  need(agentPathLinks.some(h => h.includes("/agent/thr-done-1")), `Expected legacy t3.codes thread link to become in-Ichor agent link, got: ${JSON.stringify(agentPathLinks)}`)

  // --- 4 Agent Page screenshots (Desktop Dark/Light + Phone 390 Dark/Light) BEFORE sending message so question + diff block look crisp ---
  await setViewport(1440, 900, false, "dark")
  await Bun.sleep(200)
  await auditPage("agent-running-desktop-dark")
  if (shotsDir) await cdp.shot(join(shotsDir, "q15-7-agent-desktop-dark.png"))

  await setViewport(1440, 900, false, "light")
  await Bun.sleep(200)
  await auditPage("agent-running-desktop-light")
  if (shotsDir) await cdp.shot(join(shotsDir, "q15-7-agent-desktop-light.png"))

  await setViewport(390, 844, true, "dark")
  await Bun.sleep(250)
  await auditPage("agent-running-phone-dark", { phone: true })
  if (shotsDir) await cdp.shot(join(shotsDir, "q15-7-agent-phone-dark.png"))

  await setViewport(390, 844, true, "light")
  await Bun.sleep(250)
  await auditPage("agent-running-phone-light", { phone: true })
  if (shotsDir) await cdp.shot(join(shotsDir, "q15-7-agent-phone-light.png"))

  // --- 6c. Write to the running agent, verify thread + quest words + live message appearing by itself ---
  await setViewport(1440, 900, false, "dark")
  const ownerNote = "Reset on Monday please."
  await cdp.eval(`(() => {
    const ta = document.querySelector(".ag-say textarea");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, ${JSON.stringify(ownerNote)});
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  })()`)
  await Bun.sleep(80)
  const sentAt = Date.now()
  await cdp.eval(`document.querySelector(".ag-send").click()`)

  // Wait for message to reach fake thread AND appear on Agent page
  await waitFor(`(document.body?.textContent || "").includes(${JSON.stringify(ownerNote)}) && (document.body?.textContent || "").includes("applying")`, "owner message and agent reply on Agent page", 45_000)
  const shownAfterMs = Date.now() - sentAt
  console.log(`Said to the running agent: on the page after ${shownAfterMs} ms.`)
  const fakeThreadAfterSay = readFakeThread(t3Home, "thr-run-2")
  need(fakeThreadAfterSay?.messages.some(m => m.role === "user" && m.text.includes(ownerNote)), "Owner words did not reach fake thread")
  need(receivedLiveTurns.some(t => t.thread === "thr-run-2" && t.message.includes(ownerNote)), "Fake agent server did not receive owner words")

  // Push a brand-new message onto the running thread without reloading; wait for it to appear by itself!
  const autoMsg = "Wired the Monday reset boundary and checked leap weeks."
  appendFakeMessage(t3Home, "thr-run-2", autoMsg, { status: "running", pendingRequestCount: 0 })
  await waitFor(`(document.body?.textContent || "").includes(${JSON.stringify(autoMsg)})`, "new live message appeared by itself", 12_000)

  // Click Back -> Agents tab -> Quest tab -> verify ownerNote is kept in the quest's words!
  await cdp.eval(`document.querySelector(".ag-back").click()`)
  await waitFor(`location.hash.includes("/agents")`, "Back from Agent page returned to Agents tab")
  await clickTab("Quest")
  await waitFor(`(document.body?.textContent || "").includes(${JSON.stringify(ownerNote)})`, "Owner words kept in Quest words on Quest tab")

  // Visit Servers settings page (#servers): ONLY here is the named T3 Code exception allowed
  await cdp.send("Page.navigate", { url: `${baseUrl}/#servers` })
  await waitFor(`document.querySelector(".machine")`, "Servers page loaded")
  await Bun.sleep(150)
  await auditPage("servers-page", { allowServerT3: true })

  // Visit Quest page and click Back
  await cdp.send("Page.navigate", { url: `${baseUrl}/#w/lantern/quest/q-lantern-1` })
  await waitFor(`document.querySelector("[aria-label^=Back]")`, "Quest page for Back test")
  await cdp.eval(`document.querySelector("[aria-label^=Back]").click()`)
  await waitFor(`!location.hash.includes("/quest/q-lantern-1")`, "Back button left Quest page")

  // ============================================================================
  // 7. Deliver quest, delete branches/worktree/threads, remove server `hearth`,
  //    restart Ichor, and verify the exact same pages still work!
  // ============================================================================

  // Assert zero errors before intentional server restart, then park browser on about:blank during stop/start.
  need(externalRequests.length === 0, `External network requests detected before restart: ${externalRequests.join(", ")}`)
  need(consoleErrors.length === 0, `Browser console/runtime errors before restart:\n${consoleErrors.join("\n")}`)
  await cdp.send("Page.navigate", { url: "about:blank" })
  await Bun.sleep(100)

  await stopServer()

  // Deliver task2Sha onto main, then delete EVERY quest/task branch & worktree & thread!
  gitCmd(["worktree", "remove", "--force", wtRun2], projMirror, gitEnv)
  gitCmd(["merge", "-q", "--ff-only", task2Sha], projMirror, gitEnv)
  const deliveredSha = gitCmd(["rev-parse", "HEAD"], projMirror, gitEnv).trim()
  gitCmd(["push", "-q", "origin", "HEAD:main"], projMirror, gitEnv)

  // Delete all quest/task branches in BOTH bare repo and local mirror!
  for (const br of ["ichor/q1", "ichor/q1-1-meter", "ichor/q1-2-card"]) {
    gitCmd(["--git-dir", bareRepo, "branch", "-D", br], undefined, gitEnv)
    try { gitCmd(["branch", "-D", br], projMirror, gitEnv) } catch {}
    try { gitCmd(["update-ref", "-d", `refs/remotes/origin/${br}`], projMirror, gitEnv) } catch {}
  }

  // Persist final redacted transcript of thr-run-2 before deleting ALL fake threads!
  const finalThread2 = readFakeThread(t3Home, "thr-run-2")!
  writeGz("tr-run-2", {
    v: 1,
    size: 900,
    messages: finalThread2.messages.map((m, idx) => ({
      turn: idx === 0 ? 1 : idx < 2 ? 1 : 2,
      who: m.role === "user" ? (idx === 0 ? "told" : "owner") : "agent",
      text: m.text
        .replaceAll(SECRET_PROMPT, "(hidden)")
        .replaceAll(SECRET_REPLY, "(hidden)"),
    })),
  })
  // Delete ALL fake threads and worktree directory!
  for (const th of ["thr-run-2", "thr-done-1", "thr-fail-1", "thr-leader-1", "thr-check-1", "thr-lost-3"]) {
    deleteFakeThread(t3Home, th)
  }
  rmSync(join(t3Home, "worktrees"), { recursive: true, force: true })

  // Update ichor.db: mark quest delivered, remove server `hearth` completely!
  const db2 = new Database(join(ichorHome, "ichor.db"))
  db2.run("PRAGMA busy_timeout = 5000")
  const qRow = db2.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'quest' AND id = ?").get("q-lantern-1")!
  const qDelivered = JSON.parse(qRow.json)
  qDelivered.state = "delivered"
  qDelivered.commit = deliveredSha
  qDelivered.base = baseSha
  qDelivered.ended = Date.now()
  qDelivered.cleaned = Date.now()
  qDelivered.built = "Delivered weekly reading streak meter, seal badge, and summary card."
  qDelivered.agents = qDelivered.agents.map((a: any) =>
    a.thread === "thr-run-2"
      ? { ...a, ended: Date.now(), state: "done", transcript: "tr-run-2", size: 900 }
      : a,
  )
  db2.run("INSERT OR REPLACE INTO docs VALUES ('quest', 'q-lantern-1', ?)", [JSON.stringify(qDelivered)])
  const t2Row = db2.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'task' AND id = ?").get("t-lantern-1-2")!
  const t2Done = JSON.parse(t2Row.json)
  t2Done.state = "done"
  t2Done.run.ended = Date.now()
  db2.run("INSERT OR REPLACE INTO docs VALUES ('task', 't-lantern-1-2', ?)", [JSON.stringify(t2Done)])
  // Take server `hearth` away completely!
  db2.run("DELETE FROM docs WHERE kind = 'server' AND id = 'hearth'")
  db2.close()

  // Restart Ichor!
  app = spawnIchor()
  const restartBootMs = await waitHealthy(app)
  await setViewport(1440, 900, false, "dark")

  // Re-open thr-done-1 (whose server `hearth` is gone AND thread is deleted!): kept copy must still render!
  await cdp.send("Page.navigate", { url: `${baseUrl}/#w/lantern/quest/q-lantern-1/agent/thr-done-1` })
  await waitFor(`(document.body?.textContent || "").includes("reading-meter.ts") && (document.body?.textContent || "").includes("server is gone")`, "kept transcript shown after server hearth removed")
  await auditPage("post-delivery-gone-server-agent")

  // Re-open thr-run-2 (whose thread & worktree are deleted!): kept copy with owner's words & live update must still render!
  await cdp.send("Page.navigate", { url: `${baseUrl}/#w/lantern/quest/q-lantern-1/agent/thr-run-2` })
  await waitFor(`(document.body?.textContent || "").includes(${JSON.stringify(ownerNote)}) && (document.body?.textContent || "").includes(${JSON.stringify(autoMsg)})`, "kept transcript of delivered running agent shown")
  await auditPage("post-delivery-thr-run-2")

  // Re-open Changes tab after delivery + branch deletion: Whole quest diff & images must STILL work!
  await cdp.send("Page.navigate", { url: `${baseUrl}/#w/lantern/quest/q-lantern-1/changes/quest` })
  await waitFor(`document.querySelector(".chg-tree-list") && (document.body?.textContent || "").includes("reading-meter.ts") && document.querySelector("diffs-container")`, "delivered quest changes still work with branches gone")
  await auditPage("post-delivery-changes")

  need(externalRequests.length === 0, `External network requests detected: ${externalRequests.join(", ")}`)
  need(consoleErrors.length === 0, `Browser console/runtime errors detected:\n${consoleErrors.join("\n")}`)

  cdp.close()

  console.log(
    `Inside full-stack PASS: firstPage=${(firstRaw / 1024).toFixed(1)}KB (${(firstGz / 1024).toFixed(1)}KB gz), changesAdded=${(changesRaw / 1024).toFixed(1)}KB (${(changesGz / 1024).toFixed(1)}KB gz), expanded=${linesBeforeExpand}->${linesAfterExpand} lines, restartBoot=${restartBootMs}ms, 0 external reqs, 0 console errors, 0 CSP violations${shotsDir ? `, 8 shots in ${shotsDir}` : ""}.`,
  )
} finally {
  agentServer.stop(true)
  await stopAllProcs()
}
process.exit(0)
