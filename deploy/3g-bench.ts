/**
 * Standalone, reproducible 3G, high-ping, connection-loss, restart-reconnect,
 * and idle-telemetry benchmark for Ichor.
 *
 * Usage:
 *   bun deploy/3g-bench.ts [--runs=2] [--json] [--label=after]
 *
 * Measures:
 *   1. Production static bundle HTTP compression (br/gzip/raw) & ETag/304 negotiation
 *   2. Headless Chromium 390x844 phone loads over a real TCP byte-counting & shaping proxy
 *      - `much` dataset (deploy/phone-data.ts): Slow 3G Cold, Slow 3G Warm, Regular 3G Cold
 *      - `heavy` dataset (10 ws, 200 q, 400 t, 1000 msg, 200 notes, 100 todos, 20 leaders, 60 media, 6 servers):
 *        Regular 3G Cold, Regular 3G Warm
 *   3. High-ping (800 ms RTT) wake stability, hard TCP cut on Slow 3G, and 16 s silent drop + wake
 *   4. Server restart reconnect (`?since=<mark>`) against persisted `ICHOR_HOME` + `fakeTs`
 *   5. Idle background telemetry over 10 s (real `ICHOR_CGROUP` `own` frames + 3-server `heardLoad` fan-out)
 */
import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createConnection, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import { defaults as rentDefaults } from "../src/elastic.ts"
import type { Leader, Media, Message, Project, Quest, Server, Settings, Task, Tavern, Todo, User } from "../src/types.ts"
import { fakeTs, type FakeTs } from "./fake-ts.ts"
import { launchPage, type Page } from "./page-kit.ts"
import { seedPhoneDb } from "./phone-data.ts"

const REPO = resolve(import.meta.dir, "..")

// --- CLI args ---
const args = process.argv.slice(2)
const jsonMode = args.includes("--json")
const runsArg = args.find(a => a.startsWith("--runs="))
const RUNS = Math.max(1, Number(runsArg?.split("=")[1] ?? "2") || 2)
const labelArg = args.find(a => a.startsWith("--label="))
const LABEL = labelArg?.slice("--label=".length) || "run"

const log = (msg: string) => {
  if (jsonMode) process.stderr.write(`[3g-bench:${LABEL}] ${msg}\n`)
  else console.log(`[${LABEL}] ${msg}`)
}

// --- Math helpers ---
function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function medianOf(values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function summarize(values: Array<number | null>): { runs: Array<number | null>; median: number | null; min: number | null; max: number | null } {
  const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
  if (!nums.length) return { runs: values, median: null, min: null, max: null }
  return {
    runs: values.map(v => (v === null ? null : round1(v))),
    median: round1(medianOf(nums)),
    min: round1(Math.min(...nums)),
    max: round1(Math.max(...nums)),
  }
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

function makeCgroup(dir: string, usageUsec: number, memCurrent = 512 * 1024 * 1024) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "memory.max"), String(2 * 1024 * 1024 * 1024))
  writeFileSync(join(dir, "memory.current"), String(memCurrent))
  writeFileSync(join(dir, "memory.stat"), "active_file 10485760\ninactive_file 5242880\nslab_reclaimable 1048576\n")
  writeFileSync(join(dir, "cpu.max"), "400000 100000")
  writeFileSync(join(dir, "cpu.stat"), `usage_usec ${usageUsec}\n`)
}

// --- Dataset seeding ---
type BenchDb = {
  ts: FakeTs
  ownerToken: string
  counts: Record<string, number>
}

function seedMuchBenchDb(ichorHome: string): BenchDb {
  const seeded = seedPhoneDb(ichorHome, "much")
  const counts: Record<string, number> = {}
  for (const k of ["project", "quest", "task", "message", "tavern", "todo", "leader", "media", "server"]) {
    counts[k] = seeded.ts.docs(k).length
  }
  return { ts: seeded.ts, ownerToken: seeded.ownerToken, counts }
}

function seedHeavyBenchDb(ichorHome: string): BenchDb {
  mkdirSync(ichorHome, { recursive: true, mode: 0o700 })
  const ts = fakeTs()
  const ownerToken = randomBytes(24).toString("base64url")
  const now = Date.now()
  const min = (m: number) => now - m * 60_000
  const until = now + 7 * 86_400_000

  ts.seedSession({ token: ownerToken, user: "owner", email: "owner@example.invalid", via: "ts", until })
  const put = (kind: string, doc: { id: string } & Record<string, unknown>) => ts.seed(kind, doc)

  put("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: min(50_000), seen: now } satisfies User)
  put("settings", { id: "main", rent: { ...rentDefaults } } satisfies Settings)

  const models = {
    god: "atelier/quill:high",
    leader: "atelier/quill:high",
    party: "atelier/spark:medium",
    judge: "atelier/quill:high",
    helper: "atelier/reed:low",
  }

  // 10 workspaces ("lantern" is primary)
  const projIds = ["lantern", "harbor", "cinder", "meadow", "quarry", "beacon", "foundry", "spindle", "orchard", "archive"]
  for (let i = 0; i < projIds.length; i++) {
    const id = projIds[i]!
    put("project", {
      id,
      name: `${id.charAt(0).toUpperCase() + id.slice(1)} Workspace`,
      url: `https://example.invalid/${id}.git`,
      branch: "main",
      rule: "any",
      servers: [],
      push: "ask",
      models,
      members: [],
      memory: [
        { id: `mem-${id}-1`, text: "Keep every tap target at least 44px high on phone screens.", from: "the owner", at: min(1000 + i) },
      ],
    } satisfies Project)
  }

  // 6 servers
  const srvNames = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]
  for (let i = 0; i < srvNames.length; i++) {
    put("server", {
      id: srvNames[i]!,
      ssh: `ops@${srvNames[i]}`,
      on: true,
      load: { at: now, online: true, cores: 8, load1: 1.2 + i * 0.2, freeGb: 16 - i, totalGb: 32, diskGb: 120 - i * 5 },
    } satisfies Server)
  }

  // 20 leaders
  for (let i = 0; i < 20; i++) {
    put("leader", {
      id: `lead-${i + 1}`,
      project: projIds[i % projIds.length]!,
      name: `Leader ${i + 1}`,
      field: `Engineering Area ${i + 1}`,
      avatar: i % 12,
      xp: 120 + i * 15,
      level: 1 + (i % 5),
      delivered: i % 10,
      memory: [{ id: `lm-${i}`, text: `Remember phone checks for area ${i + 1}.`, from: `Quest ${i + 1}`, at: min(500 + i) }],
      skills: [{ id: `ls-${i}`, name: `Skill ${i + 1}`, text: `Verify edge cases in area ${i + 1}.`, tried: 2, at: min(400 + i) }],
      at: min(10_000 - i * 10),
    } satisfies Leader)
  }

  // 200 quests
  const longGoal = "Deliver reliable phone-first rendering with bounded wire payloads, crisp dark styling, and clean reconnect behavior across flaky cellular links."
  const questStates = ["delivered", "working", "asking", "stopped", "paused"] as const
  for (let i = 0; i < 200; i++) {
    const project = i < 100 ? "lantern" : projIds[i % projIds.length]!
    const state = questStates[i % questStates.length]!
    put("quest", {
      id: `hq-${i + 1}`,
      n: i + 1,
      project,
      title: `Heavy quest ${i + 1}: streamline mobile workflow step ${i + 1}`,
      goal: `${longGoal} Reference item ${i + 1}.`,
      state,
      round: 1 + (i % 2),
      hero: `lead-${(i % 20) + 1}`,
      at: min(8_000 - i * 10),
      ...(state === "delivered" ? { ended: min(7_990 - i * 10), built: `Completed heavy quest ${i + 1} with tests.` } : {}),
      events: [{ at: min(8_000 - i * 10), what: "posted" }],
    } satisfies Quest)
  }

  // 400 tasks (2 per quest)
  for (let i = 0; i < 400; i++) {
    const qIdx = Math.floor(i / 2)
    put("task", {
      id: `ht-${i + 1}`,
      quest: `hq-${qIdx + 1}`,
      n: (i % 2) + 1,
      title: `Task ${(i % 2) + 1} for heavy quest ${qIdx + 1}`,
      plain: `Implement sub-step ${(i % 2) + 1} of heavy quest ${qIdx + 1}.`,
      brief: `Complete step ${(i % 2) + 1} with proof.`,
      role: i % 2 === 0 ? "builder" : "tester",
      after: i % 2 === 0 ? [] : [1],
      state: i % 3 === 0 ? "done" : i % 3 === 1 ? "running" : "waiting",
      tries: 1,
    } satisfies Task)
  }

  // 60 media
  for (let i = 0; i < 60; i++) {
    put("media", {
      id: `hmed-${i + 1}`,
      name: `capture-${String(i + 1).padStart(3, "0")}.txt`,
      type: "text/plain",
      size: 20_000 + i * 512,
      by: "owner",
      project: i < 30 ? "lantern" : projIds[i % projIds.length]!,
      at: min(5_000 - i * 5),
    } satisfies Media)
  }

  // 1000 messages (600 in lantern)
  for (let i = 0; i < 1000; i++) {
    const project = i < 600 ? "lantern" : projIds[i % projIds.length]!
    const from = i % 2 === 0 ? "you" : "god"
    put("message", {
      id: `hm-${String(i + 1).padStart(4, "0")}`,
      project,
      from,
      ...(from === "you" ? { by: "owner", note: "done" as const, became: { kind: "answer" as const } } : {}),
      text: i % 20 === 0
        ? `Heavy message #${i + 1}: reviewing latency, wire size, and reconnect state across cellular profiles.\n\`\`\`ts\nexport const metric_${i} = { rttMs: 400, kbps: 400 }\n\`\`\``
        : `Heavy message #${i + 1}: status update for ${project} workflow verification on mobile.`,
      at: min(12_000 - i * 5),
    } satisfies Message)
  }

  // 200 notes (tavern)
  for (let i = 0; i < 200; i++) {
    const kind = i % 4 === 0 ? "leader" : i % 4 === 1 ? "you" : i % 4 === 2 ? "god" : "ichor"
    put("tavern", {
      id: `htv-${String(i + 1).padStart(3, "0")}`,
      project: i < 120 ? "lantern" : projIds[i % projIds.length]!,
      quest: `hq-${(i % 200) + 1}`,
      from: kind === "leader" ? `lead-${(i % 20) + 1}` : kind === "you" ? "owner" : kind,
      kind,
      text: `Heavy note ${i + 1}: keeping payloads compact and layouts steady at 390px.`,
      at: min(6_000 - i * 5),
    } satisfies Tavern)
  }

  // 100 todos
  for (let i = 0; i < 100; i++) {
    put("todo", {
      id: `htd-${String(i + 1).padStart(3, "0")}`,
      project: i < 60 ? "lantern" : projIds[i % projIds.length]!,
      text: `Heavy todo ${i + 1}: check mobile behavior item ${i + 1}.`,
      by: i % 2 === 0 ? "you" : "god",
      state: i % 4 === 0 ? "done" : "open",
      order: i + 1,
      at: min(4_000 - i * 3),
      changed: min(3_000 - i * 2),
      ...(i % 4 === 0 ? { ended: min(1_000 - i), closed: "Done" } : {}),
    } satisfies Todo)
  }

  const counts: Record<string, number> = {}
  for (const k of ["project", "quest", "task", "message", "tavern", "todo", "leader", "media", "server"]) {
    counts[k] = ts.docs(k).length
  }
  return { ts, ownerToken, counts }
}

// --- Real Ichor production server runner ---
type RunningServer = {
  port: number
  url: string
  home: string
  distDir: string
  stopClean(): Promise<void>
}

async function startProdIchor(opts: {
  home: string
  distDir: string
  ts: FakeTs
  port?: number
  env?: Record<string, string>
}): Promise<RunningServer> {
  mkdirSync(opts.home, { recursive: true, mode: 0o700 })
  const t3 = join(opts.home, "t3")
  mkdirSync(t3, { recursive: true })
  const port = opts.port ?? await freePort()
  const url = `http://127.0.0.1:${port}`
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: opts.home,
    ICHOR_HOME: opts.home,
    ICHOR_DIST: opts.distDir,
    T3CODE_HOME: t3,
    ICHOR_EMPTY: "1",
    ICHOR_OWNER: "owner@example.invalid",
    ICHOR_PORT: String(port),
    ICHOR_HOST: "127.0.0.1",
    ...opts.ts.env,
    ...opts.env,
  }
  // Explicitly omit ICHOR_DEV (production bundle) and ICHOR_ORIGIN (allow loopback proxy ports).
  delete env.ICHOR_DEV
  delete env.ICHOR_ORIGIN

  const proc = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    env,
    stdout: "ignore",
    stderr: "pipe",
  })

  let errLog = ""
  if (proc.stderr && typeof proc.stderr !== "number") {
    const reader = proc.stderr.getReader()
    const dec = new TextDecoder()
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (errLog.length < 4000) errLog += dec.decode(value)
        }
      } catch {}
    })()
  }

  let healthy = false
  for (let i = 0; i < 450; i++) {
    if (proc.exitCode !== null) break
    try {
      const r = await fetch(`${url}/health`)
      if (r.ok) { healthy = true; break }
    } catch {}
    await Bun.sleep(100)
  }
  if (!healthy) {
    try { proc.kill(9) } catch {}
    throw new Error(`Ichor prod server failed to start on ${url} (exit=${proc.exitCode}): ${errLog.trim()}`)
  }

  return {
    port,
    url,
    home: opts.home,
    distDir: opts.distDir,
    async stopClean() {
      try {
        if (proc.exitCode === null) {
          proc.kill("SIGTERM")
          await Promise.race([proc.exited, Bun.sleep(10_000)])
          if (proc.exitCode === null) {
            proc.kill("SIGKILL")
            await proc.exited
          }
        }
      } catch {}
    },
  }
}

// --- Raw HTTP/1.1 wire byte measurer ---
type RawHttpResult = {
  status: number
  headers: Record<string, string>
  wireTotalBytes: number
  wireHeaderBytes: number
  wireBodyBytes: number
  body: Uint8Array
}

function decodeChunked(raw: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = []
  let pos = 0
  while (pos < raw.length) {
    const endLine = (() => {
      for (let i = pos; i + 1 < raw.length; i++) {
        if (raw[i] === 13 && raw[i + 1] === 10) return i
      }
      return -1
    })()
    if (endLine === -1) break
    const sizeLine = new TextDecoder().decode(raw.subarray(pos, endLine)).split(";")[0]!.trim()
    const size = parseInt(sizeLine, 16)
    if (!Number.isFinite(size) || size === 0) break
    pos = endLine + 2
    chunks.push(raw.subarray(pos, pos + size))
    pos += size + 2
  }
  const total = chunks.reduce((s, c) => s + c.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.byteLength }
  return out
}

function decodeBody(body: Uint8Array, encoding: string | undefined): Uint8Array {
  if (!body.byteLength) return body
  const enc = (encoding ?? "").toLowerCase().trim()
  if (enc === "br") return new Uint8Array(brotliDecompressSync(body))
  if (enc === "gzip") return new Uint8Array(gunzipSync(body))
  return body
}

async function rawHttpGet(port: number, path: string, reqHeaders: Record<string, string> = {}): Promise<RawHttpResult> {
  return await new Promise((ok, fail) => {
    const parts: Buffer[] = []
    const sock = createConnection({ host: "127.0.0.1", port })
    sock.setTimeout(15_000, () => { sock.destroy(new Error(`rawHttpGet timeout for ${path}`)) })
    sock.on("connect", () => {
      const lines = [`GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, `Connection: close`]
      for (const [k, v] of Object.entries(reqHeaders)) lines.push(`${k}: ${v}`)
      sock.write(lines.join("\r\n") + "\r\n\r\n")
    })
    sock.on("data", chunk => parts.push(Buffer.from(chunk)))
    sock.on("error", fail)
    sock.on("end", () => {
      const all = Buffer.concat(parts)
      const sep = all.indexOf("\r\n\r\n")
      if (sep === -1) return fail(new Error(`Invalid HTTP response for ${path} (${all.byteLength} B)`))
      const headerStr = all.subarray(0, sep).toString("latin1")
      const wireHeaderBytes = sep + 4
      const bodyRaw = new Uint8Array(all.subarray(wireHeaderBytes))
      const headerLines = headerStr.split("\r\n")
      const statusMatch = headerLines[0]?.match(/^HTTP\/\d\.\d\s+(\d+)/)
      const status = statusMatch ? Number(statusMatch[1]) : 0
      const headers: Record<string, string> = {}
      for (let i = 1; i < headerLines.length; i++) {
        const idx = headerLines[i]!.indexOf(":")
        if (idx > 0) {
          const k = headerLines[i]!.slice(0, idx).trim().toLowerCase()
          const v = headerLines[i]!.slice(idx + 1).trim()
          headers[k] = headers[k] ? `${headers[k]}, ${v}` : v
        }
      }
      const isChunked = (headers["transfer-encoding"] ?? "").toLowerCase().includes("chunked")
      const body = isChunked ? decodeChunked(bodyRaw) : bodyRaw
      ok({
        status,
        headers,
        wireTotalBytes: all.byteLength,
        wireHeaderBytes,
        wireBodyBytes: bodyRaw.byteLength,
        body,
      })
    })
  })
}

// --- TCP byte-counting & shaping proxy ---
type Side = { write(d: Uint8Array): number; end(): void }
type ProxyLine = {
  downRate: number
  upRate: number
  delay: number
  silent: boolean
  shut: boolean
}

type ShapingProxy = {
  port: number
  url: string
  line: ProxyLine
  bytesDown(): number
  bytesUp(): number
  wsUpgrades(): number
  httpRequests(): number
  resetCounters(): void
  setTarget(port: number): void
  cut(): void
  close(): void
}

function createShapingProxy(initialTargetPort: number): ShapingProxy {
  let targetPort = initialTargetPort
  const line: ProxyLine = { downRate: Infinity, upRate: Infinity, delay: 0, silent: false, shut: false }
  let bytesDown = 0
  let bytesUp = 0
  let wsUpgrades = 0
  let httpRequests = 0
  const openSockets = new Set<Side>()

  function pass(to: () => Side | undefined, dir: "down" | "up") {
    let free = 0
    let dead = false
    const queue: { at: number; d: Uint8Array }[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      if (timer || !queue.length) return
      const wait = Math.max(0, Math.ceil(queue[0]!.at - performance.now()))
      timer = setTimeout(flush, wait)
    }
    const flush = () => {
      timer = undefined
      while (queue[0] && queue[0]!.at <= performance.now()) {
        const { d } = queue.shift()!
        const dest = to()
        if (!dest) { queue.length = 0; return }
        const n = dest.write(d)
        if (n < d.length) {
          queue.unshift({ at: performance.now() + 5, d: d.slice(Math.max(0, n)) })
          break
        }
      }
      schedule()
    }
    return (d: Uint8Array) => {
      if (line.silent) dead = true
      if (dead) return
      if (dir === "down") bytesDown += d.length
      else bytesUp += d.length
      const rate = dir === "down" ? line.downRate : line.upRate
      if (!Number.isFinite(rate) && line.delay <= 0) {
        const dest = to()
        if (dest) {
          const n = dest.write(d)
          if (n < d.length) {
            queue.push({ at: performance.now() + 5, d: d.slice(Math.max(0, n)) })
            schedule()
          }
        }
        return
      }
      for (let i = 0; i < d.length; i += 4_096) {
        const part = d.slice(i, i + 4_096)
        const now = performance.now()
        if (Number.isFinite(rate)) {
          free = Math.max(free, now) + (part.length / rate) * 1000
          queue.push({ at: free + line.delay, d: part })
        } else {
          queue.push({ at: now + line.delay, d: part })
        }
      }
      schedule()
    }
  }

  const dec = new TextDecoder("latin1")
  const inspectUp = (bytes: Uint8Array, state: { reqBuf: string }) => {
    // Only scan small text prefixes to count HTTP requests & WS upgrades cleanly.
    const text = state.reqBuf + dec.decode(bytes.subarray(0, Math.min(bytes.byteLength, 2048)))
    const reqMatches = text.match(/(?:^|\r\n)(?:GET|POST|HEAD|PUT|DELETE|OPTIONS|PATCH) \S+ HTTP\/1\.[01]\r\n/g)
    if (reqMatches) {
      for (const m of reqMatches) {
        httpRequests++
        if (m.includes("GET /live")) {
          if (/upgrade:\s*websocket/i.test(text)) wsUpgrades++
        }
      }
    }
    state.reqBuf = text.slice(-64)
  }

  const listener = Bun.listen<{ out?: Side; up?: (d: Uint8Array) => void; early: Uint8Array[]; reqBuf: string }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      async open(s) {
        if (line.shut) return void s.end()
        s.data = { early: [], reqBuf: "" }
        openSockets.add(s as never)
        const down = pass(() => s as never, "down")
        const up = pass(() => s.data.out, "up")
        s.data.up = up
        try {
          const out = await Bun.connect({
            hostname: "127.0.0.1",
            port: targetPort,
            socket: {
              data(_, d) { down(new Uint8Array(d)) },
              close() {
                if (!line.silent) {
                  setTimeout(() => { try { s.end() } catch {} }, 150 + line.delay)
                }
              },
              error() {},
            },
          })
          s.data.out = out as never
          openSockets.add(out as never)
          for (const d of s.data.early) up(d)
          s.data.early = []
        } catch {
          try { s.end() } catch {}
        }
      },
      data(s, d) {
        const b = new Uint8Array(d)
        inspectUp(b, s.data)
        if (s.data?.out) s.data.up!(b)
        else s.data?.early.push(b)
      },
      close(s) {
        openSockets.delete(s as never)
        try { s.data?.out?.end() } catch {}
      },
      error() {},
    },
  })

  return {
    port: listener.port,
    url: `http://127.0.0.1:${listener.port}`,
    line,
    bytesDown: () => bytesDown,
    bytesUp: () => bytesUp,
    wsUpgrades: () => wsUpgrades,
    httpRequests: () => httpRequests,
    resetCounters() {
      bytesDown = 0
      bytesUp = 0
      wsUpgrades = 0
      httpRequests = 0
    },
    setTarget(p: number) { targetPort = p },
    cut() {
      for (const s of openSockets) {
        try { s.end() } catch {}
      }
      openSockets.clear()
    },
    close() {
      for (const s of openSockets) {
        try { s.end() } catch {}
      }
      openSockets.clear()
      listener.stop(true)
    },
  }
}

// --- Direct WS client helper (bypasses proxy) ---
function openDirectWs(port: number, token: string, since?: string) {
  const query = since === undefined ? "" : `?since=${encodeURIComponent(since)}`
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live${query}`, {
    headers: { cookie: `ichor=${token}`, origin: `http://127.0.0.1:${port}` },
  } as never)
  const messages: Array<{ at: number; bytes: number; data: Record<string, unknown> }> = []
  let closed = false
  ws.onmessage = ev => {
    const text = String(ev.data)
    try {
      messages.push({ at: performance.now(), bytes: Buffer.byteLength(text, "utf8"), data: JSON.parse(text) })
    } catch {}
  }
  ws.onclose = () => { closed = true }
  const until = async (what: string, pred: (m: Record<string, unknown>) => boolean, timeoutMs = 15_000) => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const hit = messages.find(x => pred(x.data))
      if (hit) return hit
      if (closed) throw new Error(`WS closed while waiting for ${what}`)
      await Bun.sleep(5)
    }
    throw new Error(`Timed out waiting for WS: ${what}`)
  }
  return {
    ws,
    messages,
    until,
    send(order: string, body: Record<string, unknown> = {}) {
      ws.send(JSON.stringify({ order, ...body }))
    },
    clear() { messages.length = 0 },
    close() { try { ws.close() } catch {} },
  }
}

// --- Benchmark 1: Production static bundle & HTTP compression + ETag/304 ---
async function benchBundleHttp() {
  log("1/5 Measuring production static bundle HTTP compression & ETag/304...")
  const tmp = mkdtempSync(join(tmpdir(), "ichor-b1-"))
  const db = seedMuchBenchDb(join(tmp, "home"))
  const srv = await startProdIchor({ home: join(tmp, "home"), distDir: join(tmp, "dist"), ts: db.ts })
  try {
    const baseHeaders = { cookie: `ichor=${db.ownerToken}`, "accept-encoding": "br, gzip" }
    const htmlComp = await rawHttpGet(srv.port, "/", baseHeaders)
    const htmlText = new TextDecoder().decode(decodeBody(htmlComp.body, htmlComp.headers["content-encoding"]))

    const jsMatch = htmlText.match(/<script[^>]+src="([^"]+\.js)"/i)
    const cssMatch = htmlText.match(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+\.css)"/i)
    const entryJsPath = jsMatch?.[1] ?? ""
    const entryCssPath = cssMatch?.[1] ?? ""
    if (!entryJsPath) throw new Error("Could not discover entry JS path from / HTML")

    const measureAsset = async (path: string, withCookie = false) => {
      const hdrs: Record<string, string> = { "accept-encoding": "br, gzip" }
      if (withCookie) hdrs.cookie = `ichor=${db.ownerToken}`
      const rawRes = await rawHttpGet(srv.port, path, { ...(withCookie ? { cookie: `ichor=${db.ownerToken}` } : {}), "accept-encoding": "identity" })
      const compRes = await rawHttpGet(srv.port, path, hdrs)
      const etag = compRes.headers["etag"] ?? null
      const warmHdrs: Record<string, string> = { ...hdrs, ...(etag ? { "if-none-match": etag } : {}) }
      const warmRes = await rawHttpGet(srv.port, path, warmHdrs)
      return {
        path,
        status: compRes.status,
        encoding: compRes.headers["content-encoding"] ?? "none",
        vary: compRes.headers["vary"] ?? null,
        rawBodyBytes: rawRes.wireBodyBytes,
        wireBodyBytes: compRes.wireBodyBytes,
        wireTotalBytes: compRes.wireTotalBytes,
        ratio: compRes.wireBodyBytes > 0 ? round1(rawRes.wireBodyBytes / compRes.wireBodyBytes) : null,
        etag,
        warmStatus: warmRes.status,
        warmBodyWireBytes: warmRes.wireBodyBytes,
        warmTotalWireBytes: warmRes.wireTotalBytes,
      }
    }

    const html = await measureAsset("/", true)
    const entryJs = await measureAsset(entryJsPath)
    const entryCss = entryCssPath ? await measureAsset(entryCssPath) : null
    const sw = await measureAsset("/sw.js")

    const items = [html, entryJs, ...(entryCss ? [entryCss] : []), sw]
    const total = {
      rawBodyBytes: items.reduce((s, x) => s + x.rawBodyBytes, 0),
      wireBodyBytes: items.reduce((s, x) => s + x.wireBodyBytes, 0),
      wireTotalBytes: items.reduce((s, x) => s + x.wireTotalBytes, 0),
      warmBodyWireBytes: items.reduce((s, x) => s + x.warmBodyWireBytes, 0),
      warmTotalWireBytes: items.reduce((s, x) => s + x.warmTotalWireBytes, 0),
    }

    return { html, entryJs, entryCss, sw, total }
  } finally {
    await srv.stopClean()
    await db.ts.close()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

// --- Benchmark 2: Headless Chromium 390x844 phone loads ---
type NetProfile = {
  name: string
  downRate: number
  upRate: number
  delay: number
  navConn: { effectiveType: string; rtt: number; downlink: number; saveData: boolean }
}

const PROFILES: Record<"fiber" | "fiveg" | "fourg" | "reg3g" | "slow3g", NetProfile> = {
  fiber: {
    name: "Full Speed / Fiber (unthrottled, 2 ms RTT)",
    downRate: Infinity,
    upRate: Infinity,
    delay: 1,
    navConn: { effectiveType: "4g", rtt: 10, downlink: 100, saveData: false },
  },
  fiveg: {
    name: "5G (100/30 Mbps, 16 ms RTT)",
    downRate: 12_500_000,
    upRate: 3_750_000,
    delay: 8,
    navConn: { effectiveType: "4g", rtt: 20, downlink: 50, saveData: false },
  },
  fourg: {
    name: "4G LTE (12/5 Mbps, 40 ms RTT)",
    downRate: 1_500_000,
    upRate: 625_000,
    delay: 20,
    navConn: { effectiveType: "4g", rtt: 50, downlink: 10, saveData: false },
  },
  reg3g: {
    name: "Regular 3G (750/250 kbps, 100 ms RTT)",
    downRate: 93_750,
    upRate: 31_250,
    delay: 50,
    navConn: { effectiveType: "3g", rtt: 100, downlink: 0.75, saveData: false },
  },
  slow3g: {
    name: "Slow 3G (400/400 kbps, 400 ms RTT)",
    downRate: 50_000,
    upRate: 50_000,
    delay: 200,
    navConn: { effectiveType: "3g", rtt: 400, downlink: 0.4, saveData: false },
  },
}

function connStubScript(conn: NetProfile["navConn"]): string {
  return `(() => {
    const info = ${JSON.stringify(conn)};
    const c = Object.assign(new EventTarget(), info, { onchange: null });
    try { Object.defineProperty(navigator, "connection", { configurable: true, get: () => c }); } catch {}
  })();`
}

type LoadSample = {
  timedOut: boolean
  fcpMs: number | null
  interactiveMs: number
  httpRequests: number
  httpRequestsAfter2s: number
  idle2sExtraRequests: number
  bytesDownAtInteractive: number
  bytesUpAtInteractive: number
  bytesDownAfter2s: number
  bytesUpAfter2s: number
  idle2sExtraBytesDown: number
  resourceEntries: number
  status304Count: number
  cachedEntries: number
}

async function waitForInteractiveAndSettle(
  page: Page,
  proxy: ShapingProxy,
  t0: number,
  isReload: boolean,
  timeoutMs = 90_000,
): Promise<LoadSample> {
  const end = Date.now() + timeoutMs
  let interactiveMs = -1
  let timedOut = false
  while (Date.now() < end) {
    const ready = await page.eval<boolean>(
      isReload
        ? `!window.__benchOld && !!document.querySelector(".chatpane")`
        : `!!document.querySelector(".chatpane")`,
    ).catch(() => false)
    if (ready) {
      interactiveMs = performance.now() - t0
      break
    }
    await Bun.sleep(40)
  }
  if (interactiveMs < 0) {
    timedOut = true
    interactiveMs = timeoutMs
  }

  const fcpMs = await page.eval<number | null>(
    `performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null`,
  ).catch(() => null)
  const bytesDownAtInteractive = proxy.bytesDown()
  const bytesUpAtInteractive = proxy.bytesUp()
  const httpRequests = proxy.httpRequests()

  if (!timedOut) await Bun.sleep(2_000)

  const bytesDownAfter2s = proxy.bytesDown()
  const bytesUpAfter2s = proxy.bytesUp()
  const httpRequestsAfter2s = proxy.httpRequests()

  const perfStats = await page.eval<{ total: number; s304: number; cached: number }>(`(() => {
    const entries = performance.getEntriesByType("resource");
    let s304 = 0, cached = 0;
    for (const e of entries) {
      if (e.responseStatus === 304) s304++;
      if (e.transferSize === 0 && e.decodedBodySize > 0) cached++;
    }
    return { total: entries.length, s304, cached };
  })()`).catch(() => ({ total: 0, s304: 0, cached: 0 }))

  return {
    timedOut,
    fcpMs: fcpMs === null ? null : round1(fcpMs),
    interactiveMs: round1(interactiveMs),
    httpRequests,
    httpRequestsAfter2s,
    idle2sExtraRequests: httpRequestsAfter2s - httpRequests,
    bytesDownAtInteractive,
    bytesUpAtInteractive,
    bytesDownAfter2s,
    bytesUpAfter2s,
    idle2sExtraBytesDown: bytesDownAfter2s - bytesDownAtInteractive,
    resourceEntries: perfStats.total,
    status304Count: perfStats.s304,
    cachedEntries: perfStats.cached,
  }
}

function aggregateLoads(samples: LoadSample[]) {
  return {
    timedOutCount: samples.filter(s => s.timedOut).length,
    fcpMs: summarize(samples.map(s => s.fcpMs)),
    interactiveMs: summarize(samples.map(s => s.interactiveMs)),
    httpRequests: summarize(samples.map(s => s.httpRequests)),
    httpRequestsAfter2s: summarize(samples.map(s => s.httpRequestsAfter2s)),
    idle2sExtraRequests: summarize(samples.map(s => s.idle2sExtraRequests)),
    bytesDownAtInteractive: summarize(samples.map(s => s.bytesDownAtInteractive)),
    bytesUpAtInteractive: summarize(samples.map(s => s.bytesUpAtInteractive)),
    bytesDownAfter2s: summarize(samples.map(s => s.bytesDownAfter2s)),
    bytesUpAfter2s: summarize(samples.map(s => s.bytesUpAfter2s)),
    idle2sExtraBytesDown: summarize(samples.map(s => s.idle2sExtraBytesDown)),
    status304Count: summarize(samples.map(s => s.status304Count)),
    cachedEntries: summarize(samples.map(s => s.cachedEntries)),
  }
}

async function runColdAndWarm(srv: RunningServer, token: string, profile: NetProfile, withWarm: boolean) {
  const proxy = createShapingProxy(srv.port)
  proxy.line.downRate = profile.downRate
  proxy.line.upRate = profile.upRate
  proxy.line.delay = profile.delay
  const page = await launchPage({ viewport: "phone" })
  try {
    await page.cdp("Page.enable")
    await page.cdp("Network.enable")
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: connStubScript(profile.navConn) })
    await page.cdp("Network.setCookie", { name: "ichor", value: token, url: proxy.url })

    proxy.resetCounters()
    const t0 = performance.now()
    await page.cdp("Page.navigate", { url: `${proxy.url}/#w/lantern/chat` })
    const cold = await waitForInteractiveAndSettle(page, proxy, t0, false)

    let warm: LoadSample | null = null
    if (withWarm) {
      await page.eval(`window.__benchOld = true`)
      proxy.resetCounters()
      const t1 = performance.now()
      await page.cdp("Page.reload")
      warm = await waitForInteractiveAndSettle(page, proxy, t1, true)
    }
    return { cold, warm }
  } finally {
    await page.close()
    proxy.close()
  }
}

async function benchPageLoads() {
  log("2/5 Measuring headless Chromium 390x844 phone loads...")
  const tmpMuch = mkdtempSync(join(tmpdir(), "ichor-b2-much-"))
  const tmpHeavy = mkdtempSync(join(tmpdir(), "ichor-b2-heavy-"))
  const dbMuch = seedMuchBenchDb(join(tmpMuch, "home"))
  const dbHeavy = seedHeavyBenchDb(join(tmpHeavy, "home"))
  const srvMuch = await startProdIchor({ home: join(tmpMuch, "home"), distDir: join(tmpMuch, "dist"), ts: dbMuch.ts })
  const srvHeavy = await startProdIchor({ home: join(tmpHeavy, "home"), distDir: join(tmpHeavy, "dist"), ts: dbHeavy.ts })

  try {
    const muchFiberCold: LoadSample[] = []
    const much5gCold: LoadSample[] = []
    const much4gCold: LoadSample[] = []
    const muchSlowCold: LoadSample[] = []
    const muchSlowWarm: LoadSample[] = []
    const muchRegCold: LoadSample[] = []
    const heavyRegCold: LoadSample[] = []
    const heavyRegWarm: LoadSample[] = []

    for (let r = 1; r <= RUNS; r++) {
      log(`  much Fiber (run ${r}/${RUNS})`)
      muchFiberCold.push((await runColdAndWarm(srvMuch, dbMuch.ownerToken, PROFILES.fiber, false)).cold)

      log(`  much 5G (run ${r}/${RUNS})`)
      much5gCold.push((await runColdAndWarm(srvMuch, dbMuch.ownerToken, PROFILES.fiveg, false)).cold)

      log(`  much 4G (run ${r}/${RUNS})`)
      much4gCold.push((await runColdAndWarm(srvMuch, dbMuch.ownerToken, PROFILES.fourg, false)).cold)

      log(`  much Slow 3G (run ${r}/${RUNS})`)
      const s1 = await runColdAndWarm(srvMuch, dbMuch.ownerToken, PROFILES.slow3g, true)
      muchSlowCold.push(s1.cold)
      muchSlowWarm.push(s1.warm!)

      log(`  much Regular 3G (run ${r}/${RUNS})`)
      const s2 = await runColdAndWarm(srvMuch, dbMuch.ownerToken, PROFILES.reg3g, false)
      muchRegCold.push(s2.cold)

      log(`  heavy Regular 3G (run ${r}/${RUNS})`)
      const s3 = await runColdAndWarm(srvHeavy, dbHeavy.ownerToken, PROFILES.reg3g, true)
      heavyRegCold.push(s3.cold)
      heavyRegWarm.push(s3.warm!)
    }

    return {
      datasets: { much: dbMuch.counts, heavy: dbHeavy.counts },
      much_fiber_cold: aggregateLoads(muchFiberCold),
      much_5g_cold: aggregateLoads(much5gCold),
      much_4g_cold: aggregateLoads(much4gCold),
      much_slow3g_cold: aggregateLoads(muchSlowCold),
      much_slow3g_warm: aggregateLoads(muchSlowWarm),
      much_reg3g_cold: aggregateLoads(muchRegCold),
      heavy_reg3g_cold: aggregateLoads(heavyRegCold),
      heavy_reg3g_warm: aggregateLoads(heavyRegWarm),
    }
  } finally {
    await srvMuch.stopClean()
    await srvHeavy.stopClean()
    await dbMuch.ts.close()
    await dbHeavy.ts.close()
    rmSync(tmpMuch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    rmSync(tmpHeavy, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

// --- Benchmark 3: High-ping (800 ms RTT) wake & connection-loss stability ---
async function benchStability() {
  log("3/5 Measuring high-ping (800 ms RTT) wake, hard TCP cut, and 16 s silent drop...")
  const tmp = mkdtempSync(join(tmpdir(), "ichor-b3-"))
  const db = seedMuchBenchDb(join(tmp, "home"))
  const srv = await startProdIchor({ home: join(tmp, "home"), distDir: join(tmp, "dist"), ts: db.ts })
  const other = openDirectWs(srv.port, db.ownerToken)
  let seq = 0
  const say = (tag: string) => {
    const id = Date.now().toString(16).padStart(12, "0") + String(++seq).padStart(12, "0")
    const text = `Bench ${tag} msg #${seq}`
    other.send("say", { id, project: "lantern", text, media: [] })
    return text
  }

  try {
    await other.until("hello", m => "hello" in m)

    const wakeSamples: Array<{ falseKills: number; recoveryMs: number; bytesDown: number; bytesUp: number; httpRequests: number }> = []
    const cutSamples: Array<{ recoveryMs: number; wsReconnects: number; bytesDown: number; bytesUp: number }> = []
    const silentSamples: Array<{ recoveryMs: number; wsReconnects: number; bytesDown: number; bytesUp: number }> = []

    for (let r = 1; r <= RUNS; r++) {
      log(`  stability run ${r}/${RUNS}`)
      const proxy = createShapingProxy(srv.port)
      const page = await launchPage({ viewport: "phone" })
      try {
        await page.cdp("Page.enable")
        await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
          source: connStubScript({ effectiveType: "3g", rtt: 800, downlink: 1.0, saveData: false }),
        })
        await page.cdp("Network.setCookie", { name: "ichor", value: db.ownerToken, url: proxy.url })

        // Load cleanly over fast link first so setup is quick
        await page.goto(`${proxy.url}/#w/lantern/chat`)
        await page.waitFor(`!!document.querySelector(".chatpane")`, { timeout: 25_000, label: ".chatpane" })
        await Bun.sleep(400)

        // (a) Healthy 800 ms RTT wake stability
        proxy.line.downRate = Infinity
        proxy.line.upRate = Infinity
        proxy.line.delay = 400 // 800 ms RTT!
        await Bun.sleep(200)
        proxy.resetCounters()
        const wakeMsg = say("wake800")
        const tWake = performance.now()
        await page.eval(`document.dispatchEvent(new Event("visibilitychange"))`)
        await page.waitFor(`document.body?.innerText.includes(${JSON.stringify(wakeMsg)})`, { timeout: 20_000, interval: 10 })
        const wakeRecoveryMs = performance.now() - tWake
        // Wait out at least 3.2 s from wake so any false 600 ms kill + retry + reconnect finishes and is counted.
        const remain = 3_200 - (performance.now() - tWake)
        if (remain > 0) await Bun.sleep(remain)
        wakeSamples.push({
          falseKills: proxy.wsUpgrades(),
          recoveryMs: round1(wakeRecoveryMs),
          bytesDown: proxy.bytesDown(),
          bytesUp: proxy.bytesUp(),
          httpRequests: proxy.httpRequests(),
        })

        // (b) Hard TCP cut on Slow 3G (50 KB/s, 400 ms RTT)
        proxy.line.downRate = 50_000
        proxy.line.upRate = 50_000
        proxy.line.delay = 200
        await Bun.sleep(300)
        proxy.resetCounters()
        const cutMsg = say("cut3g")
        const tCut = performance.now()
        proxy.cut()
        await page.waitFor(`document.body?.innerText.includes(${JSON.stringify(cutMsg)})`, { timeout: 45_000, interval: 10 })
        cutSamples.push({
          recoveryMs: round1(performance.now() - tCut),
          wsReconnects: proxy.wsUpgrades(),
          bytesDown: proxy.bytesDown(),
          bytesUp: proxy.bytesUp(),
        })

        // (c) 16 s silent drop + wake
        proxy.line.downRate = Infinity
        proxy.line.upRate = Infinity
        proxy.line.delay = 10
        await Bun.sleep(300)
        proxy.line.silent = true
        await Bun.sleep(16_000)
        const silentMsg = say("silent16s")
        await Bun.sleep(300)
        proxy.line.silent = false
        proxy.resetCounters()
        const tSilent = performance.now()
        await page.eval(`document.dispatchEvent(new Event("visibilitychange"))`)
        await page.waitFor(`document.body?.innerText.includes(${JSON.stringify(silentMsg)})`, { timeout: 30_000, interval: 10 })
        silentSamples.push({
          recoveryMs: round1(performance.now() - tSilent),
          wsReconnects: proxy.wsUpgrades(),
          bytesDown: proxy.bytesDown(),
          bytesUp: proxy.bytesUp(),
        })
      } finally {
        await page.close()
        proxy.close()
      }
    }

    return {
      high_ping_800ms_wake: {
        falseKills: summarize(wakeSamples.map(s => s.falseKills)),
        recoveryMs: summarize(wakeSamples.map(s => s.recoveryMs)),
        bytesDown: summarize(wakeSamples.map(s => s.bytesDown)),
        bytesUp: summarize(wakeSamples.map(s => s.bytesUp)),
        httpRequests: summarize(wakeSamples.map(s => s.httpRequests)),
      },
      hard_tcp_cut_slow3g: {
        recoveryMs: summarize(cutSamples.map(s => s.recoveryMs)),
        wsReconnects: summarize(cutSamples.map(s => s.wsReconnects)),
        bytesDown: summarize(cutSamples.map(s => s.bytesDown)),
        bytesUp: summarize(cutSamples.map(s => s.bytesUp)),
      },
      silent_drop_16s_wake: {
        recoveryMs: summarize(silentSamples.map(s => s.recoveryMs)),
        wsReconnects: summarize(silentSamples.map(s => s.wsReconnects)),
        bytesDown: summarize(silentSamples.map(s => s.bytesDown)),
        bytesUp: summarize(silentSamples.map(s => s.bytesUp)),
      },
    }
  } finally {
    other.close()
    await srv.stopClean()
    await db.ts.close()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

// --- Benchmark 4: Server restart reconnect (`?since=<mark>`) ---
async function benchRestartReconnect() {
  log("4/5 Measuring server restart reconnect (?since=<mark>) on heavy dataset...")
  const tmp = mkdtempSync(join(tmpdir(), "ichor-b4-"))
  const home = join(tmp, "home")
  const distDir = join(tmp, "dist")
  const db = seedHeavyBenchDb(home)
  const samples: Array<{
    more: boolean
    tcpBytesDown: number
    tcpBytesUp: number
    helloJsonBytes: number
    docsCount: number
    reconnectMs: number
  }> = []

  try {
    for (let r = 1; r <= RUNS; r++) {
      log(`  restart run ${r}/${RUNS}`)
      const srv1 = await startProdIchor({ home, distDir, ts: db.ts })
      const ws1 = openDirectWs(srv1.port, db.ownerToken)
      let mark = ""
      try {
        const hello1 = await ws1.until("hello1", m => "hello" in m)
        mark = String(hello1.data.mark ?? "")
        if (!mark) throw new Error("Missing mark from server #1 hello")
      } finally {
        ws1.close()
      }
      await srv1.stopClean()

      const srv2 = await startProdIchor({ home, distDir, ts: db.ts })
      const proxy = createShapingProxy(srv2.port)
      const ws2 = openDirectWs(proxy.port, db.ownerToken, mark)
      try {
        const t0 = performance.now()
        const hello2 = await ws2.until("hello2", m => "hello" in m)
        const reconnectMs = performance.now() - t0
        await Bun.sleep(150)
        const docsObj = (hello2.data.docs ?? {}) as Record<string, unknown[]>
        const docsCount = Object.values(docsObj).reduce((s, arr) => s + (Array.isArray(arr) ? arr.length : 0), 0)
        samples.push({
          more: hello2.data.more === true,
          tcpBytesDown: proxy.bytesDown(),
          tcpBytesUp: proxy.bytesUp(),
          helloJsonBytes: hello2.bytes,
          docsCount,
          reconnectMs: round1(reconnectMs),
        })
      } finally {
        ws2.close()
        proxy.close()
        await srv2.stopClean()
      }
    }

    return {
      dataset: db.counts,
      runs: samples,
      moreAllTrue: samples.every(s => s.more),
      tcpBytesDown: summarize(samples.map(s => s.tcpBytesDown)),
      helloJsonBytes: summarize(samples.map(s => s.helloJsonBytes)),
      docsCount: summarize(samples.map(s => s.docsCount)),
      reconnectMs: summarize(samples.map(s => s.reconnectMs)),
    }
  } finally {
    await db.ts.close()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

// --- Benchmark 5: Idle background telemetry (10 s measured + 10 min rate) ---
async function benchIdleTelemetry() {
  log("5/5 Measuring idle background telemetry over 10 s (unsubscribed tab, mock cgroup + 3 servers)...")
  const tmp = mkdtempSync(join(tmpdir(), "ichor-b5-"))
  const home = join(tmp, "home")
  const cgroup = join(tmp, "cgroup")
  let cpuUsec = 10_000_000
  let memBytes = 512 * 1024 * 1024
  makeCgroup(cgroup, cpuUsec, memBytes)

  const db = seedHeavyBenchDb(home)
  const srv = await startProdIchor({
    home,
    distDir: join(tmp, "dist"),
    ts: db.ts,
    env: { ICHOR_CGROUP: cgroup, ICHOR_OWN_EVERY_MS: "2000" },
  })
  const proxy = createShapingProxy(srv.port)
  const ws = openDirectWs(proxy.port, db.ownerToken)

  try {
    await ws.until("hello", m => "hello" in m)
    await Bun.sleep(600)

    // Part A: real `src/main.ts` open unsubscribed WS over 10 s with changing cgroup stats
    ws.clear()
    proxy.resetCounters()
    const cgTimer = setInterval(() => {
      cpuUsec += 350_000
      memBytes += 2 * 1024 * 1024
      makeCgroup(cgroup, cpuUsec, memBytes)
    }, 1_000)
    await Bun.sleep(10_000)
    clearInterval(cgTimer)

    const liveFrames = ws.messages.length
    const ownFrames = ws.messages.filter(m => "own" in m.data).length
    const liveServerFrames = ws.messages.filter(m => m.data.kind === "server").length
    const otherFrames = liveFrames - ownFrames - liveServerFrames
    const liveJsonBytes = ws.messages.reduce((s, m) => s + m.bytes, 0)
    const liveTcpBytesDown = proxy.bytesDown()

    // Part B: 3 online servers reporting pure load telemetry every 5 s (2 rounds = 6 updates in 10 s)
    // run in a child process importing the exact target repo's store/feed/shared/servers modules.
    const childCode = `
      const { openStore, save } = await import("./src/store.ts");
      const { connect } = await import("./src/shared.ts");
      const { heardLoad } = await import("./src/servers.ts");
      await openStore();
      const now = Date.now();
      save("user", { id: "owner", name: "Owner", email: "o@e.invalid", role: "owner", at: 1 });
      const ids = ["alpha", "beta", "gamma"];
      for (const id of ids) save("server", { id, ssh: "ops@" + id, on: true });
      const sent = [];
      const sock = { send(t) { sent.push(Buffer.byteLength(t, "utf8")); } };
      const me = { id: "owner", owner: true, session: "s-idle" };
      const c = connect(me, t => sent.push(Buffer.byteLength(t, "utf8")), () => {}, "", sock);
      // Initial online baseline
      for (let i = 0; i < ids.length; i++) {
        heardLoad(ids[i], { sampledAt: now - 10_000, average: 1.0, cores: 8, ticks: [], free: 16 * 1048576, total: 32 * 1048576, disk: 100 * 1048576, t3: true });
      }
      sent.length = 0;
      // 2 ticks in 10 s (every 5 s) across 3 servers = 6 pure load updates
      for (let tick = 1; tick <= 2; tick++) {
        for (let i = 0; i < ids.length; i++) {
          heardLoad(ids[i], {
            sampledAt: now + tick * 5_000,
            average: 1.4 + tick * 0.6 + i * 0.2,
            cores: 8,
            ticks: [],
            free: (14 - tick * 0.8 - i * 0.3) * 1048576,
            total: 32 * 1048576,
            disk: (98 - tick * 0.5) * 1048576,
            t3: true,
          });
        }
      }
      c.off();
      const totalBytes = sent.reduce((a, b) => a + b, 0);
      console.log(JSON.stringify({ serverFrames: sent.length, serverJsonBytes: totalBytes }));
      process.exit(0);
    `
    const childHome = join(tmp, "srv-child")
    mkdirSync(childHome, { recursive: true })
    const childTs = fakeTs()
    let serverFrames = 0
    let serverJsonBytes = 0
    try {
      const child = Bun.spawn([process.execPath, "-e", childCode], {
        cwd: REPO,
        env: {
          PATH: process.env.PATH!,
          HOME: childHome,
          ICHOR_HOME: childHome,
          ICHOR_EMPTY: "1",
          ICHOR_TEST: "1",
          ...childTs.env,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const timer = setTimeout(() => { try { child.kill() } catch {} }, 20_000)
      const [exitCode, stdoutText, stderrText] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]).finally(() => clearTimeout(timer))
      if (exitCode !== 0) {
        throw new Error(`server telemetry child failed (${exitCode}): ${stderrText}`)
      }
      const parsed = JSON.parse(stdoutText.trim()) as { serverFrames: number; serverJsonBytes: number }
      serverFrames = parsed.serverFrames
      serverJsonBytes = parsed.serverJsonBytes
    } finally {
      await childTs.close()
    }

    const combinedFrames10s = liveFrames + serverFrames
    const combinedJsonBytes10s = liveJsonBytes + serverJsonBytes

    return {
      windowSec: 10,
      live_ws_10s: {
        frames: liveFrames,
        ownFrames,
        serverFrames: liveServerFrames,
        otherFrames,
        jsonBytes: liveJsonBytes,
        tcpBytesDown: liveTcpBytesDown,
      },
      server_telemetry_3srv_5s_10s: {
        frames: serverFrames,
        jsonBytes: serverJsonBytes,
      },
      combined_10s: {
        frames: combinedFrames10s,
        ownFrames,
        serverFrames: liveServerFrames + serverFrames,
        otherFrames,
        jsonBytes: combinedJsonBytes10s,
      },
      rate_10min: {
        frames: combinedFrames10s * 60,
        ownFrames: ownFrames * 60,
        serverFrames: (liveServerFrames + serverFrames) * 60,
        jsonBytes: combinedJsonBytes10s * 60,
        liveTcpBytesDown: liveTcpBytesDown * 60,
      },
    }
  } finally {
    ws.close()
    proxy.close()
    await srv.stopClean()
    await db.ts.close()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

// --- Main ---
async function main() {
  const startedAt = new Date().toISOString()
  const gitHead = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: REPO, stdout: "pipe" }).stdout.toString().trim()

  const bundle_http = await benchBundleHttp()
  const page_loads = await benchPageLoads()
  const stability = await benchStability()
  const server_restart_reconnect = await benchRestartReconnect()
  const idle_telemetry = await benchIdleTelemetry()

  const result = {
    label: LABEL,
    gitHead,
    runs: RUNS,
    startedAt,
    finishedAt: new Date().toISOString(),
    bundle_http,
    page_loads,
    stability,
    server_restart_reconnect,
    idle_telemetry,
  }

  if (jsonMode) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
  } else {
    console.log(JSON.stringify(result, null, 2))
  }
}

await main()
process.exit(0)
