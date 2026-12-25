/**
 * Reproducible real-browser verification and screenshot generator for workspace logos (Quest 10 Task 2).
 * Seeds a temporary ICHOR_HOME with 6 workspaces (coloured SVG, black SVG, white SVG, wide wordmark,
 * no logo, and a 404 broken logo) plus a multi-workspace room, starts Ichor with ICHOR_EMPTY=1,
 * verifies every view, contrast plates in light/dark, 390px phone layout, and all 4 settings choices
 * across reload in headless Chromium, and writes 3 composite PNGs to $HOME/ichor/shots/.
 *
 * Usage: bun deploy/logo-shots.ts [--out <folder>] [--no-shots]
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const REPO = resolve(import.meta.dir, "..")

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

export function findChromium(): string | undefined {
  const homes = new Set<string>()
  if (process.env.HOME) homes.add(process.env.HOME)
  try { homes.add(userInfo().homedir) } catch {}
  homes.add(homedir())

  const subpaths = [
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
    "chrome-headless-shell-linux64/chrome-headless-shell",
    "chrome-linux/headless_shell",
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "chrome-headless-shell-mac-arm64/chrome-headless-shell",
    "chrome-headless-shell-mac-x64/chrome-headless-shell",
  ]

  const candidates: string[] = []
  const envChrome = process.env.ICHOR_CHROME?.trim()
  if (envChrome && existsSync(envChrome)) candidates.push(envChrome)

  for (const h of homes) {
    const base = join(h, ".cache", "ms-playwright")
    if (!existsSync(base)) continue
    let entries: string[]
    try { entries = readdirSync(base) } catch { continue }
    const dirs = entries
      .filter(d => d.startsWith("chromium"))
      .sort((a, b) => {
        // Prefer chromium_headless_shell on headless servers, newest revision first.
        const aShell = a.startsWith("chromium_headless_shell") ? 0 : 1
        const bShell = b.startsWith("chromium_headless_shell") ? 0 : 1
        if (aShell !== bShell) return aShell - bShell
        return b.localeCompare(a)
      })
    for (const d of dirs) {
      for (const sub of subpaths) {
        const bin = join(base, d, sub)
        if (existsSync(bin)) candidates.push(bin)
      }
    }
  }
  for (const bin of candidates) {
    try {
      const r = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" })
      if (r.exitCode === 0) return bin
    } catch {}
  }
}

const SVG_COLORED = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <polygon points="32,4 58,28 32,60 6,28" fill="#d97706"/>
  <polygon points="32,12 49,28 32,50 15,28" fill="#f59e0b"/>
  <polygon points="32,18 41,28 32,40 23,28" fill="#fef3c7"/>
</svg>`

const SVG_ALT_BLUE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <circle cx="32" cy="32" r="26" fill="#2563eb"/>
  <path d="M22 33l7 7 14-15" fill="none" stroke="#ffffff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`

const SVG_BLACK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <path d="M12 18h40v8l-10 10h10v10H12V36h10L12 26z" fill="#050608"/>
  <circle cx="32" cy="11" r="5" fill="#050608"/>
</svg>`

const SVG_WHITE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <path d="M36 8a24 24 0 1 0 18 39A19 19 0 1 1 36 8z" fill="#ffffff"/>
  <polygon points="46,16 49,23 56,24 50,28 52,35 46,31 40,35 42,28 36,24 43,23" fill="#ffffff"/>
</svg>`

const SVG_WORDMARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 52" width="200" height="52">
  <rect x="4" y="10" width="22" height="32" rx="4" fill="#d41328"/>
  <rect x="34" y="14" width="26" height="24" rx="3" fill="#0c0e12"/>
  <rect x="68" y="14" width="26" height="24" rx="3" fill="#0c0e12"/>
  <rect x="102" y="14" width="26" height="24" rx="3" fill="#0c0e12"/>
  <rect x="136" y="14" width="26" height="24" rx="3" fill="#0c0e12"/>
  <rect x="170" y="14" width="26" height="24" rx="3" fill="#0c0e12"/>
</svg>`

const SVG_OWN_GREEN = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect x="8" y="8" width="48" height="48" rx="14" fill="#16a34a"/>
  <circle cx="32" cy="32" r="14" fill="#dcfce7"/>
</svg>`

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl)
    this.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      }
    }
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

export async function verifyLogosInBrowser(opts: { writeShots?: boolean; shotsDir?: string } = {}): Promise<string[]> {
  const writeShots = opts.writeShots ?? false
  const shotsDir = opts.shotsDir ?? join(process.env.HOME || homedir(), "ichor", "shots")
  const chromeBin = findChromium()
  need(chromeBin, "Headless Chromium not found under ~/.cache/ms-playwright")

  const tmp = mkdtempSync(join(tmpdir(), "ichor-logo-browser-"))
  const ichorHome = join(tmp, "ichor")
  mkdirSync(ichorHome, { recursive: true })
  if (writeShots) mkdirSync(shotsDir, { recursive: true })

  let serverProc: ReturnType<typeof Bun.spawn> | undefined
  let chromeProc: ReturnType<typeof Bun.spawn> | undefined

  try {
    // Store logo bytes via Task 1's inspect() + keepLogoBytes() under the temporary ICHOR_HOME.
    const seedScript = `
      import { inspect, keepLogoBytes } from ${JSON.stringify(join(REPO, "src/logo.ts"))};
      import { createHash } from "node:crypto";
      const items = ${JSON.stringify([
        { key: "colored", svg: SVG_COLORED },
        { key: "altBlue", svg: SVG_ALT_BLUE },
        { key: "black", svg: SVG_BLACK },
        { key: "white", svg: SVG_WHITE },
        { key: "wordmark", svg: SVG_WORDMARK },
      ])};
      const out = {};
      for (const it of items) {
        const bytes = new TextEncoder().encode(it.svg);
        const meta = inspect(bytes);
        if (!meta) throw new Error("inspect failed for " + it.key);
        const id = createHash("sha256").update(bytes).digest("hex");
        await keepLogoBytes(id, bytes, meta.type);
        out[it.key] = { id, ...meta };
      }
      console.log(JSON.stringify(out));
    `
    const seedProc = Bun.spawnSync([process.execPath, "-e", seedScript], {
      env: { PATH: process.env.PATH!, HOME: tmp, ICHOR_HOME: ichorHome },
      stdout: "pipe",
      stderr: "pipe",
    })
    need(seedProc.exitCode === 0, `Logo seed failed: ${seedProc.stderr.toString()}`)
    const metas = JSON.parse(seedProc.stdout.toString().trim()) as Record<
      string,
      { id: string; type: string; size: number; w?: number; h?: number }
    >

    // Seed ichor.db docs table while Ichor is stopped.
    const db = new Database(join(ichorHome, "ichor.db"), { create: true })
    db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
    db.run("CREATE TABLE IF NOT EXISTS outbox (kind TEXT, id TEXT, json TEXT, rev INTEGER, PRIMARY KEY (kind, id))")
    const putDoc = db.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")

    const NOW = Date.now()
    const models = {
      god: "claude/opus:medium",
      leader: "claude/opus:high",
      party: "claude/sonnet:medium",
      judge: "claude/opus:high",
      helper: "claude/haiku:low",
    }

    const fColored = { ...metas.colored!, path: "public/logo.svg" }
    const fAltBlue = { ...metas.altBlue!, path: "assets/icon.svg" }
    const fBlack = { ...metas.black!, path: "assets/logo-dark.svg" }
    const fWhite = { ...metas.white!, path: "public/brand-white.svg" }
    const fWordmark = { ...metas.wordmark!, path: "docs/wordmark.svg" }
    const fMissing = { id: "f".repeat(64), type: "image/svg+xml", size: 120, w: 64, h: 64, path: "public/gone.svg" }

    const projects = [
      {
        id: "w-amber",
        name: "Amber",
        url: "https://github.com/acme/amber",
        branch: "main",
        rule: "any",
        servers: [],
        push: "ask",
        models,
        logo: { pick: "auto", show: fColored, found: fColored, list: [fColored, fAltBlue, fWhite], mark: "m1", commit: "a".repeat(40), at: NOW - 3600_000 },
      },
      {
        id: "w-obsidian",
        name: "Obsidian",
        url: "https://github.com/acme/obsidian",
        branch: "main",
        rule: "any",
        servers: [],
        push: "alone",
        models,
        logo: { pick: "auto", show: fBlack, found: fBlack, list: [fBlack], mark: "m2", commit: "b".repeat(40), at: NOW - 3600_000 },
      },
      {
        id: "w-ivory",
        name: "Ivory",
        url: "https://github.com/acme/ivory",
        branch: "main",
        rule: "any",
        servers: [],
        push: "alone",
        models,
        logo: { pick: "auto", show: fWhite, found: fWhite, list: [fWhite], mark: "m3", commit: "c".repeat(40), at: NOW - 3600_000 },
      },
      {
        id: "w-meridian",
        name: "Meridian",
        url: "https://github.com/acme/meridian",
        branch: "main",
        rule: "any",
        servers: [],
        push: "ask",
        models,
        logo: { pick: "auto", show: fWordmark, found: fWordmark, list: [fWordmark], mark: "m4", commit: "d".repeat(40), at: NOW - 3600_000 },
      },
      {
        id: "w-hearth",
        name: "Hearth",
        url: "https://github.com/acme/hearth",
        branch: "main",
        rule: "any",
        servers: [],
        push: "ask",
        models,
        logo: { pick: "auto", list: [], mark: "m5", commit: "e".repeat(40), at: NOW - 3600_000 },
      },
      {
        id: "w-broken",
        name: "Zephyr",
        url: "https://github.com/acme/zephyr",
        branch: "main",
        rule: "any",
        servers: [],
        push: "ask",
        models,
        logo: { pick: "auto", show: fMissing, found: fMissing, list: [fMissing], mark: "m6", commit: "f".repeat(40), at: NOW - 3600_000 },
      },
    ]
    for (const p of projects) putDoc.run("project", p.id, JSON.stringify(p))

    putDoc.run("room", "r-guild", JSON.stringify({
      id: "r-guild",
      name: "Guild Hall",
      owner: "owner",
      members: ["owner"],
      gods: ["w-amber", "w-obsidian", "w-ivory", "w-hearth"],
      at: NOW - 7200_000,
    }))

    for (const l of [
      { id: "l-amber", project: "w-amber", name: "Sable", field: "Interface", avatar: 3, xp: 45, level: 3, delivered: 3, memory: [], skills: [], at: NOW - 86400_000, quest: "q-amber-1" },
      { id: "l-obs", project: "w-obsidian", name: "Flint", field: "Core", avatar: 7, xp: 20, level: 2, delivered: 2, memory: [], skills: [], at: NOW - 86400_000, quest: "q-obs-1" },
    ]) putDoc.run("leader", l.id, JSON.stringify(l))

    for (const q of [
      {
        id: "q-amber-1", n: 4, project: "w-amber", title: "Show repository logos across the workspace",
        goal: "Show each repository's logo everywhere the workspace is named.",
        state: "asking", round: 1, hero: "l-amber", at: NOW - 1800_000,
        plan: { summary: "Wire Tile to read workspace logos and add the Logo section in settings.", tests: ["Plate contrast tests"], risks: ["Light and dark contrast"], assumed: ["Server already serves /logo/"] },
        events: [{ at: NOW - 1800_000, what: "posted" }, { at: NOW - 1700_000, what: "leader", who: "l-amber", server: "gamma" }, { at: NOW - 1200_000, what: "planned" }],
      },
      {
        id: "q-amber-2", n: 3, project: "w-amber", title: "Speed up initial search index",
        goal: "Make Ctrl+K search feel instant.",
        state: "delivered", round: 1, hero: "l-amber", at: NOW - 5400_000, ended: NOW - 3600_000,
        built: "Indexed workspace messages and quests on startup.",
        events: [
          { at: NOW - 5400_000, what: "posted" },
          { at: NOW - 5300_000, what: "leader", who: "l-amber", server: "gamma", model: "claude/opus:high" },
          { at: NOW - 5000_000, what: "planned" },
          { at: NOW - 4900_000, what: "begun", n: 1, server: "gamma", model: "claude/sonnet:medium" },
          { at: NOW - 4100_000, what: "done", n: 1, server: "gamma" },
          { at: NOW - 4100_000, what: "judge", n: 1, server: "delta", model: "claude/opus:high" },
          { at: NOW - 3700_000, what: "passed", n: 1, server: "delta" },
          { at: NOW - 3600_000, what: "delivered" },
        ],
      },
      {
        id: "q-obs-1", n: 2, project: "w-obsidian", title: "Tighten dark mode borders",
        goal: "Polish dark borders across cards.",
        state: "working", round: 1, hero: "l-obs", at: NOW - 2400_000,
        events: [{ at: NOW - 2400_000, what: "posted" }, { at: NOW - 2300_000, what: "leader", who: "l-obs", server: "gamma" }, { at: NOW - 2000_000, what: "begun", n: 1, server: "gamma" }],
      },
      {
        id: "q-room-1", n: 5, project: "w-amber", room: "r-guild", title: "Coordinate shared theme tokens",
        goal: "Align tokens across Amber and Obsidian.",
        state: "working", round: 1, hero: "l-amber", at: NOW - 1500_000,
      },
      {
        id: "q-room-2", n: 3, project: "w-obsidian", room: "r-guild", title: "Export high-contrast icons",
        goal: "Provide crisp icons for Obsidian.",
        state: "posted", round: 0, at: NOW - 1200_000,
      },
      {
        id: "q-room-3", n: 1, project: "w-ivory", room: "r-guild", title: "Add ivory moonlight accent",
        goal: "Add subtle light accent.",
        state: "delivered", round: 1, at: NOW - 4000_000, ended: NOW - 3200_000,
        built: "Added moonlight accent to Ivory.",
      },
    ]) putDoc.run("quest", q.id, JSON.stringify(q))

    for (const t of [
      { id: "t-amber-2-1", quest: "q-amber-2", n: 1, title: "Build index", brief: "Build index", role: "builder", after: [], state: "done", tries: 1 },
      { id: "t-obs-1-1", quest: "q-obs-1", n: 1, title: "Adjust seams", brief: "Adjust seams", role: "builder", after: [], state: "running", tries: 1, run: { server: "gamma", thread: "t1", link: "", model: "claude/sonnet:medium", started: NOW - 2000_000 } },
      { id: "t-room-1-1", quest: "q-room-1", n: 1, title: "Sync palette", brief: "Sync palette", role: "builder", after: [], state: "running", tries: 1 },
    ]) putDoc.run("task", t.id, JSON.stringify(t))

    for (const m of [
      { id: "000000000000000000000001", project: "w-amber", from: "you", by: "owner", text: "Auto find the skylight icons and logos for Amber.", at: NOW - 3000_000, note: "done", became: { kind: "quest", quest: "q-amber-1" } },
      { id: "000000000000000000000002", project: "w-amber", from: "god", text: "Posted quest 4 to show repository logos across every view.", at: NOW - 2900_000, quest: "q-amber-1" },
      { id: "000000000000000000000003", project: "w-obsidian", from: "you", by: "owner", text: "Tighten the skylight dark borders on Obsidian.", at: NOW - 2500_000, note: "done", became: { kind: "quest", quest: "q-obs-1" } },
      { id: "000000000000000000000004", project: "w-ivory", from: "you", by: "owner", text: "Check white logo contrast on light mode.", at: NOW - 2100_000, note: "done", became: { kind: "answer" } },
      { id: "000000000000000000000005", project: "w-meridian", from: "you", by: "owner", text: "Keep the wide wordmark crisp.", at: NOW - 1900_000, note: "done", became: { kind: "answer" } },
      { id: "000000000000000000000006", project: "w-hearth", from: "you", by: "owner", text: "No logo in repo yet — keep the sigil.", at: NOW - 1700_000, note: "done", became: { kind: "answer" } },
      { id: "000000000000000000000007", project: "w-amber", room: "r-guild", from: "you", by: "owner", text: "Shared skylight coordination across workspaces in the guild.", at: NOW - 1600_000, note: "done", became: { kind: "quest", quest: "q-room-1" } },
      { id: "000000000000000000000008", project: "w-amber", room: "r-guild", from: "god", text: "Coordinating Amber and Obsidian in Guild Hall.", at: NOW - 1550_000 },
    ]) putDoc.run("message", m.id, JSON.stringify(m))

    putDoc.run("tavern", "tv-1", JSON.stringify({
      id: "tv-1",
      project: "w-amber",
      quest: "q-amber-1",
      from: "god",
      kind: "god",
      text: "Keep the brand sigil as the God's face.",
      at: NOW - 1400_000,
    }))

    db.close()

    // Start Ichor with ICHOR_EMPTY=1 and no TS_KEY.
    const port = await freePort()
    const baseUrl = `http://127.0.0.1:${port}`
    serverProc = Bun.spawn([process.execPath, "src/main.ts"], {
      cwd: REPO,
      env: {
        PATH: process.env.PATH!,
        HOME: tmp,
        ICHOR_HOME: ichorHome,
        ICHOR_EMPTY: "1",
        ICHOR_PORT: String(port),
        ICHOR_HOST: "127.0.0.1",
      },
      stdout: "pipe",
      stderr: "pipe",
    })

    let healthy = false
    for (let i = 0; i < 120; i++) {
      try {
        const r = await fetch(`${baseUrl}/health`)
        if (r.ok) { healthy = true; break }
      } catch {}
      await Bun.sleep(100)
    }
    need(healthy, "Ichor did not become healthy")
    const key = readFileSync(join(ichorHome, "key"), "utf8").trim()

    // Launch headless Chromium with CDP.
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

    let chromeErr = ""
    const errStream = chromeProc.stderr
    if (errStream && typeof errStream !== "number") {
      void (async () => {
        const reader = errStream.getReader()
        const dec = new TextDecoder()
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            if (chromeErr.length < 4000) chromeErr += dec.decode(value)
          }
        } catch {}
      })()
    }

    let pageWs = ""
    for (let i = 0; i < 120; i++) {
      try {
        const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as { type: string; webSocketDebuggerUrl?: string }[]
        const page = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
        if (page?.webSocketDebuggerUrl) { pageWs = page.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(100)
    }
    need(pageWs, `Could not connect to Chromium CDP (${chromeBin}): ${chromeErr.trim()}`)

    const cdp = new CDP(pageWs)
    await cdp.ready()
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("DOM.enable")
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 820, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })

    async function nav(url: string) {
      await cdp.send("Page.navigate", { url })
      await Bun.sleep(300)
    }
    async function waitFor(expr: string, label: string, ms = 10_000) {
      const end = Date.now() + ms
      while (Date.now() < end) {
        if (await cdp.eval<boolean>(`Boolean(${expr})`)) return
        await Bun.sleep(80)
      }
      throw new Error(`Timed out waiting for: ${label}`)
    }

    // 1. Sign in via /open/<key> and check dark mode rail + fallback + chosen row (--raise).
    await nav(`${baseUrl}/open/${key}`)
    await waitFor(`document.querySelector(".rail .mn-row")`, "rail rows loaded")
    await nav(`${baseUrl}/#w/w-obsidian/chat`)
    await waitFor(`(() => {
      const imgs = [...document.querySelectorAll(".rail .logo-tile img")];
      return imgs.length === 4 && imgs.every(i => i.complete && i.naturalWidth > 0);
    })()`, "4 valid logos loaded and 404 fell back to sigil")
    await Bun.sleep(200)

    const darkRail = await cdp.eval<Record<string, { kind: string; plate: string | null; current: boolean }>>(`(() => {
      const out = {};
      for (const btn of document.querySelectorAll(".rail .mn-row")) {
        const name = btn.querySelector(".mn-row-name")?.textContent?.trim() || "";
        const tile = btn.querySelector(".logo-tile");
        const sigil = btn.querySelector("svg.sigil, .gk-sigil");
        out[name] = {
          kind: tile ? "logo" : sigil ? "sigil" : "none",
          plate: tile?.getAttribute("data-plate") ?? null,
          current: btn.getAttribute("aria-current") === "page",
        };
      }
      return out;
    })()`)
    need(darkRail.Amber?.kind === "logo" && darkRail.Amber.plate === null, `Amber dark rail mismatch: ${JSON.stringify(darkRail.Amber)}`)
    need(darkRail.Obsidian?.kind === "logo" && darkRail.Obsidian.plate === "light" && darkRail.Obsidian.current, `Obsidian dark rail mismatch: ${JSON.stringify(darkRail.Obsidian)}`)
    need(darkRail.Ivory?.kind === "logo" && darkRail.Ivory.plate === null, `Ivory dark rail mismatch: ${JSON.stringify(darkRail.Ivory)}`)
    need(darkRail.Meridian?.kind === "logo" && darkRail.Meridian.plate === "light", `Meridian dark rail mismatch: ${JSON.stringify(darkRail.Meridian)}`)
    need(darkRail.Hearth?.kind === "sigil", `Hearth must show sigil: ${JSON.stringify(darkRail.Hearth)}`)
    need(darkRail.Zephyr?.kind === "sigil", `Zephyr (404) must fall back to sigil: ${JSON.stringify(darkRail.Zephyr)}`)

    // Check chat head, board head, and no logo inside .face.
    const headCheck = await cdp.eval<{ chatHead: boolean; boardHead: string | null; logoInFace: number }>(`({
      chatHead: !!document.querySelector(".chatpane .gchat-head .logo-tile img"),
      boardHead: document.querySelector("aside .bar-top .board-brand")?.getAttribute("aria-label") ?? null,
      logoInFace: document.querySelectorAll(".face .logo-tile").length,
    })`)
    need(headCheck.chatHead, "Chat head missing workspace logo")
    need(headCheck.boardHead === "Obsidian", `Board head label mismatch: ${headCheck.boardHead}`)
    need(headCheck.logoInFace === 0, "Logo must never appear inside .face")

    // Open Amber for desktop dark/light shots + God sigil check in chat & tavern.
    await nav(`${baseUrl}/#w/w-amber/chat`)
    await waitFor(`document.querySelector("aside .bar-top .board-brand")?.getAttribute("aria-label") === "Amber"`, "Amber board open")
    await Bun.sleep(200)
    const godInChat = await cdp.eval<{ has: boolean; isLogo: boolean }>(`(() => {
      const own = document.querySelector(".gchat-msg[data-from=god] .gchat-msg-author .gk-sigil");
      return { has: !!own, isLogo: !!own && /\\/logo\\//.test(own.innerHTML) };
    })()`)
    need(godInChat.has && !godInChat.isLogo, `God in chat must keep its own sigil: ${JSON.stringify(godInChat)}`)

    const deskDarkPng = join(tmp, "desk-dark.png")
    if (writeShots) await cdp.shot(deskDarkPng)

    // 2. Live switch to light mode (prefers-color-scheme: light) without reloading.
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    // The plates follow the theme a moment later, longer on a busy machine.
    await waitFor(`[...document.querySelectorAll(".rail .mn-row")].some(b => b.querySelector(".mn-row-name")?.textContent?.trim() === "Obsidian" && b.querySelector(".logo-tile") && !b.querySelector(".logo-tile").hasAttribute("data-plate"))`, "light plates")
    await Bun.sleep(100)
    const lightRail = await cdp.eval<Record<string, { kind: string; plate: string | null }>>(`(() => {
      const out = {};
      for (const btn of document.querySelectorAll(".rail .mn-row")) {
        const name = btn.querySelector(".mn-row-name")?.textContent?.trim() || "";
        const tile = btn.querySelector(".logo-tile");
        const sigil = btn.querySelector("svg.sigil, .gk-sigil");
        out[name] = { kind: tile ? "logo" : sigil ? "sigil" : "none", plate: tile?.getAttribute("data-plate") ?? null };
      }
      return out;
    })()`)
    need(lightRail.Amber?.plate === null, `Amber light plate mismatch: ${JSON.stringify(lightRail.Amber)}`)
    need(lightRail.Obsidian?.plate === null, `Obsidian light plate mismatch: ${JSON.stringify(lightRail.Obsidian)}`)
    need(lightRail.Ivory?.plate === "dark", `Ivory light plate mismatch: ${JSON.stringify(lightRail.Ivory)}`)
    need(lightRail.Meridian?.plate === null, `Meridian light plate mismatch: ${JSON.stringify(lightRail.Meridian)}`)
    need(lightRail.Hearth?.kind === "sigil" && lightRail.Zephyr?.kind === "sigil", "Sigil workspaces must stay sigils in light mode")

    const deskLightPng = join(tmp, "desk-light.png")
    if (writeShots) await cdp.shot(deskLightPng)

    // 3. Check Tavern (God keeps sigil), NewRoom list, Room board, Quest pages, History, Room settings, Search.
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await nav(`${baseUrl}/#w/w-amber/tavern`)
    await waitFor(`document.querySelector(".gh-said-row[data-kind=god] img")`, "Tavern God sigil rendered")
    const godInTavern = await cdp.eval<boolean>(`!(document.querySelector(".gh-said-row[data-kind=god] img")?.getAttribute("src") || "").includes("/logo/")`)
    need(godInTavern, "God in tavern must keep its own sigil")

    // NewRoom workspace list in rail
    await cdp.eval(`document.querySelector('button[aria-label="New room"]').click()`)
    await waitFor(`document.querySelectorAll(".rail fieldset .mn-check .logo-tile img").length >= 3`, "NewRoom shows small workspace logos")
    await cdp.eval(`document.querySelector('button[aria-label="New room"]').click()`)

    // Room board quest cards
    await nav(`${baseUrl}/#r/r-guild/board`)
    await waitFor(`document.querySelectorAll(".gb-space .logo-tile img").length >= 2`, "Room quest cards show workspace logos")

    // Quest page from room & from workspace
    await nav(`${baseUrl}/#r/r-guild/quest/q-room-1`)
    await waitFor(`document.querySelector(".gq-crumb .logo-tile img")`, "Quest page from room shows workspace logo")
    const qpRoomSrc = await cdp.eval<string>(`document.querySelector(".gq-crumb .logo-tile img")?.getAttribute("src") || ""`)
    need(qpRoomSrc.includes("/logo/w-amber/"), `Quest page from room must show quest workspace logo, got ${qpRoomSrc}`)

    await nav(`${baseUrl}/#w/w-obsidian/quest/q-obs-1`)
    await waitFor(`document.querySelector(".gq-crumb .logo-tile img")`, "Quest page shows workspace logo in crumb")

    // History page head
    await nav(`${baseUrl}/#w/w-amber/history`)
    await waitFor(`document.querySelector(".bar-top .logo-tile img")`, "History page shows workspace logo in head")

    // Room settings workspace list
    await nav(`${baseUrl}/#r/r-guild/setup`)
    await waitFor(`document.querySelectorAll("fieldset .check .logo-tile img").length >= 3`, "Room settings shows small workspace logos")

    // Search hits: workspace hit gets logo, room hit keeps room name only
    await nav(`${baseUrl}/#w/w-amber/chat`)
    await Bun.sleep(100)
    await cdp.eval(`document.querySelector(".sr-trigger").click()`)
    await waitFor(`document.querySelector(".sr-input")`, "Search panel opened")
    await cdp.eval(`(() => {
      const inp = document.querySelector(".sr-input");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(inp, "skylight");
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
    await waitFor(`document.querySelectorAll(".sr-hit").length >= 2`, "Search hits arrived")
    const searchCheck = await cdp.eval<{ wsWithLogo: number; roomWithLogo: number; roomTextOnly: number }>(`(() => {
      let wsWithLogo = 0, roomWithLogo = 0, roomTextOnly = 0;
      for (const hit of document.querySelectorAll(".sr-hit")) {
        const place = hit.querySelector(".sr-hit-place");
        const text = place?.textContent?.trim() || "";
        const hasLogo = !!place?.querySelector(".logo-tile, svg.sigil");
        if (text === "Guild Hall") { if (hasLogo) roomWithLogo++; else roomTextOnly++; }
        else if (text && hasLogo) wsWithLogo++;
      }
      return { wsWithLogo, roomWithLogo, roomTextOnly };
    })()`)
    need(searchCheck.wsWithLogo >= 1 && searchCheck.roomWithLogo === 0 && searchCheck.roomTextOnly >= 1, `Search hit logo check failed: ${JSON.stringify(searchCheck)}`)
    await cdp.eval(`[...document.querySelectorAll(".sr-head button")].find(b => b.textContent?.trim() === "Close").click()`)

    // 4. Settings Logo section: previews, exact 36x36 choice tiles, refusal, and all 4 choices + reload persistence.
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 980, height: 780, deviceScaleFactor: 2, mobile: false })
    await nav(`${baseUrl}/#w/w-amber/setup`)
    await waitFor(`document.querySelector(".logo-section") && document.querySelector(".bar-top .logo-tile img")`, "Settings title & Logo section rendered")
    await Bun.sleep(200)
    await cdp.eval(`document.querySelector(".logo-section").scrollIntoView({ block: "start" })`)
    await Bun.sleep(120)
    const settingsDarkPng = join(tmp, "settings-dark.png")
    if (writeShots) await cdp.shot(settingsDarkPng)

    // Obsidian settings previews: independent light/dark ground evaluation
    await nav(`${baseUrl}/#w/w-obsidian/setup`)
    await waitFor(`document.querySelector(".logo-section")`, "Obsidian Logo section")
    await Bun.sleep(200)
    const obsPreviews = await cdp.eval<{ onLight: string | null; onDark: string | null }>(`({
      onLight: document.querySelector('.logo-preview[data-ground="light"] .logo-tile')?.getAttribute("data-plate") ?? null,
      onDark: document.querySelector('.logo-preview[data-ground="dark"] .logo-tile')?.getAttribute("data-plate") ?? null,
    })`)
    need(obsPreviews.onLight === null && obsPreviews.onDark === "light", `Obsidian previews mismatch: ${JSON.stringify(obsPreviews)}`)

    // Amber settings in light mode: verify choice tiles stay 36x36 and white candidate gets dark plate
    await nav(`${baseUrl}/#w/w-amber/setup`)
    await waitFor(`document.querySelector(".logo-section")`, "Amber Logo section")
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await Bun.sleep(250)
    await cdp.eval(`document.querySelector(".logo-section").scrollIntoView({ block: "start" })`)
    await Bun.sleep(120)
    const choiceBoxes = await cdp.eval<{ w: number; h: number; plate: string | null }[]>(`
      [...document.querySelectorAll(".logo-choice .logo-tile")].map(el => {
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), plate: el.getAttribute("data-plate") };
      })
    `)
    need(choiceBoxes.length === 3 && choiceBoxes.every(b => b.w === 36 && b.h === 36), `Choice tiles must stay 36x36: ${JSON.stringify(choiceBoxes)}`)
    need(choiceBoxes.some(b => b.plate === "dark"), `White candidate on light theme must get dark plate: ${JSON.stringify(choiceBoxes)}`)
    const settingsLightPng = join(tmp, "settings-light.png")
    if (writeShots) await cdp.shot(settingsLightPng)

    // Choice 2: candidate file from logo.list + reload
    await cdp.eval(`document.querySelector('input[type="radio"][value="file:${fAltBlue.id}"]').click()`)
    await waitFor(`document.querySelector('.bar-top .logo-tile img')?.getAttribute("src")?.includes("${fAltBlue.id}")`, "file choice applied")
    await cdp.send("Page.reload")
    await waitFor(`document.querySelector('input[type="radio"][value="file:${fAltBlue.id}"]')?.checked`, "file choice persisted after reload")

    // Refused upload message in words
    const badFile = join(tmp, "bad.txt")
    writeFileSync(badFile, "not an image at all")
    const doc1 = await cdp.send("DOM.getDocument")
    const fileNode1 = await cdp.send("DOM.querySelector", { nodeId: doc1.root.nodeId, selector: '.logo-section input[type="file"]' })
    await cdp.send("DOM.setFileInputFiles", { nodeId: fileNode1.nodeId, files: [badFile] })
    await waitFor(`document.querySelector('.logo-section .why[role="alert"]')?.textContent?.trim()`, "upload refusal shown")

    // Choice 3: valid own upload + reload
    const ownFile = join(tmp, "own.svg")
    writeFileSync(ownFile, SVG_OWN_GREEN)
    const ownId = sha256(SVG_OWN_GREEN)
    const doc2 = await cdp.send("DOM.getDocument")
    const fileNode2 = await cdp.send("DOM.querySelector", { nodeId: doc2.root.nodeId, selector: '.logo-section input[type="file"]' })
    await cdp.send("DOM.setFileInputFiles", { nodeId: fileNode2.nodeId, files: [ownFile] })
    await waitFor(`document.querySelector('input[type="radio"][value="own"]')?.checked && document.querySelector('.bar-top .logo-tile img')?.getAttribute("src")?.includes("${ownId}")`, "own upload applied")
    await cdp.send("Page.reload")
    await waitFor(`document.querySelector('input[type="radio"][value="own"]')?.checked`, "own choice persisted after reload")

    // Choice 4: none (sigil) + reload
    await cdp.eval(`document.querySelector('input[type="radio"][value="none"]').click()`)
    await waitFor(`!!document.querySelector('.bar-top svg.sigil')`, "none choice shows sigil")
    await cdp.send("Page.reload")
    await waitFor(`document.querySelector('input[type="radio"][value="none"]')?.checked && !!document.querySelector('.bar-top svg.sigil')`, "none choice persisted after reload")

    // Choice 1: auto (found by itself) + reload
    await cdp.eval(`document.querySelector('input[type="radio"][value="auto"]').click()`)
    await waitFor(`document.querySelector('.bar-top .logo-tile img')?.getAttribute("src")?.includes("${fColored.id}")`, "auto choice restored found logo")
    await cdp.send("Page.reload")
    await waitFor(`document.querySelector('input[type="radio"][value="auto"]')?.checked && document.querySelector('.bar-top .logo-tile img')?.getAttribute("src")?.includes("${fColored.id}")`, "auto choice persisted after reload")

    // 5. Phone width (390 px): rail dark/light, workspace board without breaking tabs, room board.
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await nav(`${baseUrl}/#menu`)
    await waitFor(`document.querySelector(".rail .mn-row")`, "390px rail dark")
    await Bun.sleep(200)
    const phoneRailDark = join(tmp, "phone-rail-dark.png")
    if (writeShots) await cdp.shot(phoneRailDark)

    await nav(`${baseUrl}/#w/w-amber/board`)
    await waitFor(`document.querySelector("aside .bar-top .board-brand")`, "390px board dark")
    await Bun.sleep(200)
    const phoneTabs = await cdp.eval<{ overflowX: boolean; tabWrap: boolean; brandW: number }>(`(() => {
      const header = document.querySelector("aside .bar-top");
      const brand = document.querySelector("aside .bar-top .board-brand");
      const tabs = [...document.querySelectorAll("aside .gb-topbar-tabs button")];
      const tops = new Set(tabs.map(t => Math.round(t.getBoundingClientRect().top)));
      return {
        overflowX: header.scrollWidth > header.clientWidth + 1,
        tabWrap: tops.size > 1,
        brandW: Math.round(brand.getBoundingClientRect().width),
      };
    })()`)
    need(!phoneTabs.overflowX && !phoneTabs.tabWrap && phoneTabs.brandW === 24, `390px board tabs broke: ${JSON.stringify(phoneTabs)}`)
    const phoneBoardDark = join(tmp, "phone-board-dark.png")
    if (writeShots) await cdp.shot(phoneBoardDark)

    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await nav(`${baseUrl}/#r/r-guild/board`)
    await waitFor(`document.querySelectorAll(".gb-space .logo-tile img").length >= 2`, "390px room board light")
    await Bun.sleep(200)
    const phoneRoomLight = join(tmp, "phone-room-light.png")
    if (writeShots) await cdp.shot(phoneRoomLight)

    await nav(`${baseUrl}/#menu`)
    await waitFor(`document.querySelector(".rail .mn-row")`, "390px rail light")
    await Bun.sleep(200)
    const phoneRailLight = join(tmp, "phone-rail-light.png")
    if (writeShots) await cdp.shot(phoneRailLight)

    const saved: string[] = []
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
        await Bun.sleep(300)
        await cdp.shot(outFile)
        saved.push(outFile)
      }

      await compose(
        join(shotsDir, "q10-2-rail-board-light-dark.png"),
        "Rail, chat head and board — Dark & Light (coloured SVG, black, white, wide wordmark, sigil & fallback)",
        [
          { label: "Dark mode (1400×820)", file: deskDarkPng, w: 1120, h: 656 },
          { label: "Light mode (1400×820)", file: deskLightPng, w: 1120, h: 656 },
        ],
        1,
      )
      await compose(
        join(shotsDir, "q10-2-phone-390.png"),
        "Phone width (390 px) — Rail (dark/light), Workspace board & Room board",
        [
          { label: "Rail — Dark (390 px)", file: phoneRailDark, w: 390, h: 844 },
          { label: "Rail — Light (390 px)", file: phoneRailLight, w: 390, h: 844 },
          { label: "Workspace Board — Dark (390 px)", file: phoneBoardDark, w: 390, h: 844 },
          { label: "Room Board — Light (390 px)", file: phoneRoomLight, w: 390, h: 844 },
        ],
        4,
      )
      await compose(
        join(shotsDir, "q10-2-settings-logo.png"),
        "Workspace Settings — Logo section (Dark & Light)",
        [
          { label: "Dark theme (previews on light & dark + radio choices)", file: settingsDarkPng, w: 980, h: 780 },
          { label: "Light theme (previews on light & dark + radio choices)", file: settingsLightPng, w: 980, h: 780 },
        ],
        2,
      )
    }

    cdp.close()
    return saved
  } finally {
    chromeProc?.kill()
    serverProc?.kill()
    await Bun.sleep(100)
    rmSync(tmp, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  let outDir: string | undefined
  let writeShots = true
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i]!
    if (a === "--out" && process.argv[i + 1]) outDir = process.argv[++i]
    else if (a.startsWith("--out=")) outDir = a.slice(6)
    else if (a === "--no-shots") writeShots = false
  }
  const shots = await verifyLogosInBrowser({ writeShots, shotsDir: outDir })
  console.log("Browser verification passed: rail, board, chat head, tavern, room board, quest page, history, search, settings, 390px phone, plates, sigil fallback, and all 4 settings choices across reload.")
  if (shots.length) console.log("Saved shots:\n" + shots.join("\n"))
}
