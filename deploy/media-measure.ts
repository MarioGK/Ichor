/**
 * Measures before vs after media upload performance and first-load gzip bundle size in the real page.
 * Usage: bun deploy/media-measure.ts OLD_FOLDER
 *
 * Runs the same uploads from deploy/tests/samples/ (photo.png, turned.jpg, photo.heic, screen.png,
 * talk.mp4, silent.mp4) in OLD_FOLDER and this repository, at normal speed and on a slowed phone
 * connection (50 KB/s up/down, 300 ms RTT), 3 times each, and prints the median bytes sent, times,
 * and first-load gzip size.
 */
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { gzipSync } from "node:zlib"
import type { Project, User } from "../src/types.ts"
import { findChromium, launchPage, startIchor, type IchorServer, type Page } from "./page-kit.ts"

const REPO = resolve(import.meta.dir, "..")
const SAMPLES_DIR = join(REPO, "deploy/tests/samples")
const SAMPLE_FILES = [
  { name: "photo.png", video: false },
  { name: "turned.jpg", video: false },
  { name: "photo.heic", video: false },
  { name: "screen.png", video: false },
  { name: "talk.mp4", video: true },
  { name: "silent.mp4", video: true },
] as const

const TRIALS = 3

type BuildSize = {
  totalGz: number
  jsGz: number
  cssGz: number
  htmlGz: number
  lazyChunks: number
  lazyGz: number
}

type TrialResult = {
  bytes: number
  videoBytes: number
  filmBytes: number
  storedMs: number
  readyMs: number
  hasFilm: boolean
  error?: string
}

type SampleMedian = {
  name: string
  video: boolean
  bytes: number
  videoBytes: number
  filmBytes: number
  storedMs: number
  readyMs: number
  hasFilm: boolean
  error?: string
}

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function fmtKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`
}

function fmtSignedKb(delta: number): string {
  const sign = delta >= 0 ? "+" : "-"
  return `${sign}${(Math.abs(delta) / 1024).toFixed(1)} KB`
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "-"
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`
  return `${Math.round(ms)} ms`
}

function fmtPct(before: number, after: number): string {
  if (before <= 0) return "-"
  const pct = ((after - before) / before) * 100
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(0)}%`
}

/** Measures the exact first-load gzip size (JS + CSS + HTML referenced by built index.html) using src/main.ts's Bun.build options. */
async function measureFirstLoad(folder: string): Promise<BuildSize> {
  const entry = join(folder, "src/web/index.html")
  const built = await Bun.build({
    entrypoints: [entry],
    splitting: true,
    minify: true,
    publicPath: "/",
    define: { "process.env.NODE_ENV": '"production"' },
  })
  if (!built.success) {
    throw new Error(`Bun.build failed for ${folder}: ${built.logs.map(l => l.message).join("\n")}`)
  }
  const htmlOut = built.outputs.find(o => o.path.endsWith(".html"))
  need(htmlOut, `No index.html output from Bun.build for ${folder}`)
  const htmlText = await htmlOut.text()

  let jsGz = 0
  let cssGz = 0
  let htmlGz = 0
  let lazyChunks = 0
  let lazyGz = 0

  for (const o of built.outputs) {
    const p = o.path.startsWith("./") ? o.path.slice(1) : o.path.startsWith("/") ? o.path : `/${o.path}`
    const buf = new Uint8Array(await o.arrayBuffer())
    const gz = gzipSync(buf).byteLength
    if (p.endsWith(".html")) {
      htmlGz += gz
    } else if (htmlText.includes(p) && p.endsWith(".js")) {
      jsGz += gz
    } else if (htmlText.includes(p) && p.endsWith(".css")) {
      cssGz += gz
    } else if (o.kind === "chunk") {
      lazyChunks++
      lazyGz += gz
    }
  }

  return {
    totalGz: jsGz + cssGz + htmlGz,
    jsGz,
    cssGz,
    htmlGz,
    lazyChunks,
    lazyGz,
  }
}

/** In-page probe injected before app scripts to measure exact upload body bytes and stored/film completion timestamps. */
const PROBE_SCRIPT = `(() => {
  if (window.__ichorMeasureInstalled) return;
  window.__ichorMeasureInstalled = true;
  const enc = new TextEncoder();

  function bodySize(body) {
    if (!body) return 0;
    if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
    if (typeof ArrayBuffer !== "undefined" && body instanceof ArrayBuffer) return body.byteLength;
    if (ArrayBuffer.isView(body)) return body.byteLength;
    if (typeof body === "string") return enc.encode(body).byteLength;
    if (typeof FormData !== "undefined" && body instanceof FormData) {
      let total = 0;
      for (const [k, v] of body.entries()) {
        total += enc.encode(k).byteLength + 64;
        if (typeof Blob !== "undefined" && v instanceof Blob) total += v.size;
        else total += enc.encode(String(v)).byteLength;
      }
      return total;
    }
    return 0;
  }

  window.__m = { startedAt: 0, storedAt: 0, filmAt: 0, videoBytes: 0, filmBytes: 0 };
  window.__resetMeasure = () => {
    window.__m = { startedAt: 0, storedAt: 0, filmAt: 0, videoBytes: 0, filmBytes: 0 };
  };

  document.addEventListener("change", ev => {
    const t = ev.target;
    if (t && t.tagName === "INPUT" && t.type === "file" && t.files && t.files.length) {
      if (!window.__m.startedAt) window.__m.startedAt = performance.now();
    }
  }, true);

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(method, url) {
    this.__mMethod = String(method || "GET").toUpperCase();
    this.__mUrl = String(url || "");
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function(body) {
    const url = this.__mUrl || "";
    const method = this.__mMethod || "GET";
    if (method === "POST" && (url.startsWith("/media?") || url === "/media" || url.startsWith("/media/up"))) {
      const sz = bodySize(body);
      window.__m.videoBytes += sz;
      this.addEventListener("load", () => {
        if (this.status >= 200 && this.status < 300) {
          try {
            const j = JSON.parse(this.responseText || "{}");
            const id = j && (j.id || (j.media && j.media.id));
            if (typeof id === "string" && !window.__m.storedAt) {
              window.__m.storedAt = performance.now();
            }
          } catch {}
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  const origFetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const method = ((init && init.method) || (typeof input !== "string" && input && input.method) || "GET").toUpperCase();
    let pathname = url;
    try { pathname = new URL(url, location.origin).pathname; } catch {}
    if (method === "POST" && pathname.startsWith("/media/") && pathname.endsWith("/film")) {
      window.__m.filmBytes += bodySize(init && init.body);
      const isPart = /[?&]part=/.test(url);
      return origFetch(input, init).then(res => {
        if (!isPart && res.ok) window.__m.filmAt = performance.now();
        return res;
      });
    }
    return origFetch(input, init);
  };
})();`

async function runSingleUpload(page: Page, samplePath: string, video: boolean, timeoutMs: number): Promise<TrialResult> {
  // Ensure tray is empty before starting.
  await page.eval(`(() => {
    for (const btn of document.querySelectorAll('.tray li button[aria-label^="Remove "]')) btn.click();
  })()`)
  await page.waitFor(`document.querySelectorAll(".tray li").length === 0`, { timeout: 5_000, label: "tray cleared" })

  await page.eval(`window.__resetMeasure()`)
  const hostStart = performance.now()
  await page.chooseFiles('.say input[type="file"]', [samplePath])

  await page.waitFor(
    `(() => {
      const li = document.querySelector(".tray li");
      if (!li) return false;
      if (li.hasAttribute("data-wrong")) return true;
      const st = li.getAttribute("data-state");
      if (st) return st === "ready" || st === "error";
      return !li.querySelector(":scope > i") && !li.querySelector(".chip-bar");
    })()`,
    { timeout: timeoutMs, interval: 25, label: `upload finished (${samplePath})` },
  )

  const snap = await page.eval<{
    now: number
    startedAt: number
    storedAt: number
    filmAt: number
    videoBytes: number
    filmBytes: number
    error: string | null
  }>(`({
    now: performance.now(),
    startedAt: window.__m.startedAt,
    storedAt: window.__m.storedAt,
    filmAt: window.__m.filmAt,
    videoBytes: window.__m.videoBytes,
    filmBytes: window.__m.filmBytes,
    error: document.querySelector(".tray li[data-wrong] .chip-error, .tray li[data-wrong] small")?.textContent ?? null,
  })`)

  const hostElapsed = performance.now() - hostStart
  const t0 = snap.startedAt > 0 ? snap.startedAt : snap.now - hostElapsed
  const hasFilm = snap.filmAt > 0
  const storedEnd = snap.storedAt > 0 ? snap.storedAt : snap.now
  const readyEnd = hasFilm
    ? Math.max(snap.filmAt, storedEnd)
    : video
      ? NaN
      : storedEnd

  // Clean up the tray card so the next run starts clean.
  await page.eval(`(() => {
    for (const btn of document.querySelectorAll('.tray li button[aria-label^="Remove "]')) btn.click();
  })()`)
  await page.waitFor(`document.querySelectorAll(".tray li").length === 0`, { timeout: 5_000, label: "tray cleared after trial" })

  return {
    bytes: snap.videoBytes + snap.filmBytes,
    videoBytes: snap.videoBytes,
    filmBytes: snap.filmBytes,
    storedMs: Math.max(0, storedEnd - t0),
    readyMs: Number.isFinite(readyEnd) ? Math.max(0, readyEnd - t0) : NaN,
    hasFilm,
    ...(snap.error ? { error: snap.error } : {}),
  }
}

async function measureServer(
  page: Page,
  _server: IchorServer,
  mode: "normal" | "slow",
): Promise<SampleMedian[]> {
  await page.setNetwork(mode === "slow" ? "slow" : "online")
  const timeoutMs = mode === "slow" ? 90_000 : 30_000
  const results: SampleMedian[] = []

  for (const sample of SAMPLE_FILES) {
    const samplePath = join(SAMPLES_DIR, sample.name)
    const runs: TrialResult[] = []
    for (let i = 0; i < TRIALS; i++) {
      runs.push(await runSingleUpload(page, samplePath, sample.video, timeoutMs))
    }
    const firstErr = runs.find(r => r.error)?.error
    const filmRuns = runs.filter(r => r.hasFilm && Number.isFinite(r.readyMs))
    const hasFilm = sample.video ? filmRuns.length > 0 : false
    const readyMs = sample.video
      ? (hasFilm ? median(filmRuns.map(r => r.readyMs)) : NaN)
      : median(runs.map(r => r.readyMs))
    results.push({
      name: sample.name,
      video: sample.video,
      bytes: Math.round(median(runs.map(r => r.bytes))),
      videoBytes: Math.round(median(runs.map(r => r.videoBytes))),
      filmBytes: Math.round(median(runs.map(r => r.filmBytes))),
      storedMs: median(runs.map(r => r.storedMs)),
      readyMs,
      hasFilm,
      ...(firstErr ? { error: firstErr } : {}),
    })
  }
  await page.setNetwork("online")
  return results
}

function pad(s: string, w: number, right = false): string {
  return right ? s.padStart(w) : s.padEnd(w)
}

function printTable(title: string, before: SampleMedian[], after: SampleMedian[]) {
  console.log(`\n${title} (median of ${TRIALS} runs):`)
  const headers = [
    "File",
    "Bytes before",
    "Bytes after",
    "Delta",
    "Stored before",
    "Stored after",
    "Ready before",
    "Ready after",
  ]
  const rows = before.map((b, i) => {
    const a = after[i]!
    const storedBefore = b.error ? `ERR: ${b.error}` : fmtMs(b.storedMs)
    const storedAfter = a.error ? `ERR: ${a.error}` : fmtMs(a.storedMs)
    const readyBefore = b.error
      ? "-"
      : b.video
        ? (b.hasFilm ? fmtMs(b.readyMs) : "not there before")
        : fmtMs(b.readyMs)
    const readyAfter = a.error
      ? "-"
      : a.video
        ? (a.hasFilm ? fmtMs(a.readyMs) : "not there")
        : fmtMs(a.readyMs)
    return [
      b.name,
      b.video && b.filmBytes > 0 ? `${fmtBytes(b.bytes)} (${fmtBytes(b.filmBytes)} film)` : fmtBytes(b.bytes),
      a.video && a.filmBytes > 0 ? `${fmtBytes(a.bytes)} (${fmtBytes(a.filmBytes)} film)` : fmtBytes(a.bytes),
      fmtPct(b.bytes, a.bytes),
      storedBefore,
      storedAfter,
      readyBefore,
      readyAfter,
    ]
  })
  const widths = headers.map((h, col) => Math.max(h.length, ...rows.map(r => r[col]!.length)))
  const line = (cols: string[]) => cols.map((c, i) => pad(c, widths[i]!, i > 0)).join("  ")
  console.log(line(headers))
  console.log(widths.map(w => "-".repeat(w)).join("  "))
  for (const r of rows) console.log(line(r))
}

function printRegressions(label: string, before: SampleMedian[], after: SampleMedian[]) {
  const worse: string[] = []
  for (let i = 0; i < before.length; i++) {
    const b = before[i]!, a = after[i]!
    if (!b.error && a.error) {
      worse.push(`${a.name} failed (${a.error})`)
      continue
    }
    if (b.error || a.error) continue

    if (a.bytes > b.bytes) {
      worse.push(`${a.name} bytes ${fmtBytes(b.bytes)} -> ${fmtBytes(a.bytes)} (${fmtPct(b.bytes, a.bytes)})`)
    }
    if (!a.video) {
      if (a.readyMs > b.readyMs * 1.1 && a.readyMs - b.readyMs > 40) {
        worse.push(`${a.name} time ${fmtMs(b.readyMs)} -> ${fmtMs(a.readyMs)}`)
      }
    } else {
      if (a.storedMs > b.storedMs * 1.1 && a.storedMs - b.storedMs > 40) {
        worse.push(`${a.name} stored ${fmtMs(b.storedMs)} -> ${fmtMs(a.storedMs)}`)
      }
      if (b.hasFilm && a.hasFilm) {
        if (a.readyMs > b.readyMs * 1.1 && a.readyMs - b.readyMs > 40) {
          worse.push(`${a.name} stills+words ready ${fmtMs(b.readyMs)} -> ${fmtMs(a.readyMs)}`)
        }
      } else if (!b.hasFilm && a.hasFilm) {
        if (a.readyMs > b.storedMs * 1.1 && a.readyMs - b.storedMs > 40) {
          worse.push(`${a.name} stills+words ready ${fmtMs(a.readyMs)} (not there before; stored before ${fmtMs(b.storedMs)})`)
        }
      } else if (b.hasFilm && !a.hasFilm) {
        worse.push(`${a.name} stills+words missing (was ${fmtMs(b.readyMs)})`)
      }
    }
  }
  if (worse.length) {
    console.log(`Worse (${label}): ${worse.join("; ")}`)
  } else {
    console.log(`Worse (${label}): none`)
  }
}

async function main() {
  const oldArg = process.argv[2]
  if (!oldArg) {
    console.error("Usage: bun deploy/media-measure.ts OLD_FOLDER")
    process.exit(1)
  }
  const oldFolder = resolve(oldArg)
  need(existsSync(join(oldFolder, "src/main.ts")), `OLD_FOLDER missing src/main.ts: ${oldFolder}`)
  need(existsSync(join(oldFolder, "src/web/index.html")), `OLD_FOLDER missing src/web/index.html: ${oldFolder}`)
  need(existsSync(join(oldFolder, "node_modules")), `OLD_FOLDER missing node_modules (link it first): ${oldFolder}`)
  need(findChromium(), "Headless Chromium not found")

  for (const s of SAMPLE_FILES) {
    need(existsSync(join(SAMPLES_DIR, s.name)), `Missing sample: ${join(SAMPLES_DIR, s.name)}`)
  }

  // Stand-in speech service so talk.mp4 exercises the full transcription path.
  const speechServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(r) {
      const url = new URL(r.url)
      if (url.pathname === "/audio/transcriptions" && r.method === "POST") {
        await r.formData()
        return Response.json({ text: "The harbor beacon turns amber before the cargo ferry docks at pier seven." })
      }
      return new Response("not found", { status: 404 })
    },
  })

  const now = Date.now()
  const ownerUser: User = { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: now - 60_000 }
  const proj: Project = {
    id: "proj-1",
    name: "Harbor",
    url: "https://example.invalid/harbor.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: {
      god: "claudeAgent/claude-opus-5-6:medium",
      leader: "claudeAgent/claude-opus-5-6:high",
      party: "claudeAgent/claude-opus-5-6:medium",
      judge: "claudeAgent/claude-opus-5-6:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
  }
  const seedDocs = [
    { kind: "user", id: ownerUser.id, doc: ownerUser as unknown as Record<string, unknown> },
    { kind: "project", id: proj.id, doc: proj as unknown as Record<string, unknown> },
  ]
  const speechEnv = {
    SPEECH: JSON.stringify({ url: `http://127.0.0.1:${speechServer.port}`, token: "measure-token", model: "whisper-1" }),
  }

  let oldServer: IchorServer | undefined
  let newServer: IchorServer | undefined
  let page: Page | undefined

  try {
    // Run independent setup work side by side: both Bun.build first-load measurements, both servers, and Chromium launch.
    const [oldBuild, newBuild, srvOld, srvNew, launchedPage] = await Promise.all([
      measureFirstLoad(oldFolder),
      measureFirstLoad(REPO),
      startIchor({ cwd: oldFolder, docs: seedDocs, env: speechEnv }),
      startIchor({ cwd: REPO, docs: seedDocs, env: speechEnv }),
      launchPage({ viewport: "phone", theme: "dark" }),
    ])
    oldServer = srvOld
    newServer = srvNew
    page = launchedPage

    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: PROBE_SCRIPT })

    // Run timing measurements strictly one after the other so servers/CPU/network never disturb each other.
    await oldServer.signIn(page, "w/proj-1/chat")
    await page.waitFor(`!!document.querySelector('.say input[type="file"]')`, { timeout: 20_000, label: "old chat composer ready" })
    const oldNormal = await measureServer(page, oldServer, "normal")
    const oldSlow = await measureServer(page, oldServer, "slow")

    await newServer.signIn(page, "w/proj-1/chat")
    await page.waitFor(`!!document.querySelector('.say input[type="file"]')`, { timeout: 20_000, label: "new chat composer ready" })
    const newNormal = await measureServer(page, newServer, "normal")
    const newSlow = await measureServer(page, newServer, "slow")

    console.log("First load (JS + CSS + HTML, gzip):")
    console.log(
      `  Before (${oldFolder}): ${fmtKb(oldBuild.totalGz)} ` +
      `(js ${fmtKb(oldBuild.jsGz)} + css ${fmtKb(oldBuild.cssGz)} + html ${fmtKb(oldBuild.htmlGz)}; ` +
      `${oldBuild.lazyChunks} lazy chunks ${fmtKb(oldBuild.lazyGz)})`,
    )
    console.log(
      `  After  (${REPO}): ${fmtKb(newBuild.totalGz)} ` +
      `(js ${fmtKb(newBuild.jsGz)} + css ${fmtKb(newBuild.cssGz)} + html ${fmtKb(newBuild.htmlGz)}; ` +
      `${newBuild.lazyChunks} lazy chunks ${fmtKb(newBuild.lazyGz)})`,
    )
    console.log(`  Delta: ${fmtSignedKb(newBuild.totalGz - oldBuild.totalGz)}`)

    printTable("Normal speed", oldNormal, newNormal)
    printTable("Slowed phone (50 KB/s up/down, 300 ms RTT)", oldSlow, newSlow)

    console.log("")
    printRegressions("normal", oldNormal, newNormal)
    printRegressions("slowed phone", oldSlow, newSlow)
  } finally {
    await page?.close().catch(() => {})
    await Promise.all([
      oldServer?.close().catch(() => {}),
      newServer?.close().catch(() => {}),
    ])
    speechServer.stop(true)
  }
}

await main()
