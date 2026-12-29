#!/usr/bin/env bun
/**
 * The Ichor agent: one self-contained program that connects out to Ichor over a WebSocket.
 * Modes: `join` (pair with one-time code), `keep` (small supervisor), `work` (live connection).
 */
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs"
import { readdir, stat, unlink } from "node:fs/promises"
import { freemem, homedir, hostname, totalmem } from "node:os"
import { join } from "node:path"

const CHUNK = 48 * 1024
const WINDOW = 4
const OUT_MAX = 8_000_000
const PING_MS = Math.max(1_000, Number(process.env.ICHOR_AGENT_PING_MS || 20_000))
const DEAD_MS = Math.max(PING_MS * 2.5, 5_000)
const WELCOME_MS = Math.max(1_000, Number(process.env.ICHOR_AGENT_WELCOME_MS || 45_000))
const UPDATE_DRAIN_MS = 10 * 60_000
const BAD_TTL_MS = 10 * 60_000
const JOURNAL_TTL_MS = 24 * 60 * 60_000
const ACKED_TTL_MS = 2 * 60 * 60_000
const RETRY_MIN_MS = Math.max(100, Number(process.env.ICHOR_AGENT_RETRY_MS || 1_000))
const RETRY_MAX_MS = Math.max(RETRY_MIN_MS, Number(process.env.ICHOR_AGENT_RETRY_MAX_MS || 30_000))
const EXIT_REVOKED = 78
const EXIT_UPDATE = 75

type Config = { origin: string; server: string }
type BadUpdate = { sha: string; until: number; why: string }
type Result = { ok: boolean; out: string; err: string }
type Outbound = { id: string; b64: string; parts: number; nextSeq: number; inFlight: Set<number> }
type Inbound = { ms: number; parts: number; chunks: (string | undefined)[]; got: number }

export function checkNotRoot(uid = typeof process.getuid === "function" ? process.getuid() : -1): void {
  if (uid === 0) throw new Error("The Ichor agent refuses to run as root (uid 0).")
}

export function checkOrigin(raw: string): string {
  let u: URL
  try { u = new URL(raw) } catch { throw new Error("Invalid Ichor origin.") }
  if (u.protocol === "https:") return u.origin
  if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]")) return u.origin
  throw new Error(`Refusing non-TLS origin ${u.origin}.`)
}

const rootDir = () => join(process.env.HOME || homedir(), ".ichor", "agent")
const paths = () => {
  const root = rootDir()
  return {
    root,
    config: join(root, "config.json"),
    key: join(root, "key"),
    install: join(root, "install"),
    current: join(root, "current"),
    update: join(root, "update.json"),
    bad: join(root, "bad.json"),
    welcomed: join(root, "welcomed"),
    pid: join(root, "keep.pid"),
    versions: join(root, "versions"),
    journal: join(root, "journal"),
    results: join(root, "results"),
    tmp: join(root, "tmp"),
  }
}

const validId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(v)
const validSha = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v)
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex")
const selfFile = () => process.argv[1] || ""
const selfSha = () => sha256(readFileSync(selfFile()))

function ensureDirs() {
  const p = paths()
  mkdirSync(p.root, { recursive: true, mode: 0o700 })
  chmodSync(p.root, 0o700)
  for (const d of [p.versions, p.journal, p.results, p.tmp]) {
    mkdirSync(d, { recursive: true, mode: 0o700 })
    chmodSync(d, 0o700)
  }
  return p
}

function atomicWrite(target: string, data: string | Uint8Array, mode = 0o600, sync = false) {
  const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const fd = openSync(tmp, "wx", mode)
  try {
    let off = 0
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off)
    if (sync) fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  chmodSync(tmp, mode)
  renameSync(tmp, target)
}

function readKey(p = paths()): string {
  try { return readFileSync(p.key, "utf8").trim() } catch { return "" }
}

function readConfig(p = paths()): Config {
  const raw = JSON.parse(readFileSync(p.config, "utf8")) as Partial<Config>
  if (!raw || typeof raw.origin !== "string" || typeof raw.server !== "string" || !raw.server) {
    throw new Error("Invalid agent config.")
  }
  return { origin: checkOrigin(raw.origin), server: raw.server }
}

function ensureInstall(p = paths()): string {
  if (existsSync(p.install)) {
    const existing = readFileSync(p.install, "utf8").trim()
    if (existing) return existing
  }
  const id = randomUUID()
  atomicWrite(p.install, `${id}\n`, 0o600)
  return id
}

function cleanEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (k === "ICHOR_CODE" || k === "ICHOR_AGENT_KEY" || k === "ICHOR_AGENT_NONCE") continue
    out[k] = v
  }
  return out
}

function readBad(p = paths()): BadUpdate | undefined {
  if (!existsSync(p.bad)) return
  try {
    const b = JSON.parse(readFileSync(p.bad, "utf8")) as Partial<BadUpdate>
    if (validSha(b.sha) && typeof b.until === "number" && typeof b.why === "string") {
      if (b.until > Date.now()) return { sha: b.sha, until: b.until, why: b.why }
    }
  } catch {}
  try { unlinkSync(p.bad) } catch {}
  return
}

// --- Mode: join ---

async function runJoin() {
  checkNotRoot()
  const rawOrigin = process.env.ICHOR_ORIGIN ?? ""
  const code = (process.env.ICHOR_CODE ?? "").trim()
  delete process.env.ICHOR_CODE
  const origin = checkOrigin(rawOrigin)
  const p = ensureDirs()
  ensureInstall(p)
  const myBytes = readFileSync(selfFile())
  const mySha = sha256(myBytes)
  const verFile = join(p.versions, `${mySha}.ts`)
  if (!existsSync(verFile) || sha256(readFileSync(verFile)) !== mySha) atomicWrite(verFile, myBytes, 0o600)

  // If already joined to this origin with a key that still works, keep it and do not spend a new code.
  if (existsSync(p.config) && existsSync(p.key)) {
    try {
      const cfg = readConfig(p)
      const existingKey = readKey(p)
      if (cfg.origin === origin && existingKey) {
        const me = await fetch(`${origin}/agent/me`, {
          headers: { authorization: `Bearer ${existingKey}` },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        })
        if (me.ok) {
          if (!existsSync(p.current)) atomicWrite(p.current, `${mySha}\n`, 0o600)
          console.log(`Ichor agent is already joined as ${cfg.server}.`)
          return
        }
      }
    } catch {}
  }

  if (!code) {
    console.error("Missing ICHOR_CODE for joining Ichor.")
    process.exit(1)
  }

  let res: Response
  try {
    res = await fetch(`${origin}/agent/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, host: hostname() }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    })
  } catch (e) {
    console.error(`Could not reach Ichor at ${origin}: ${e instanceof Error ? e.message : "network error"}`)
    process.exit(1)
  }

  const body = await res.json().catch(() => ({})) as { server?: unknown; key?: unknown; wrong?: unknown }
  if (!res.ok) {
    const why = typeof body.wrong === "string" ? body.wrong : `HTTP ${res.status}`
    console.error(`Joining Ichor failed: ${why}`)
    process.exit(1)
  }
  if (typeof body.server !== "string" || !body.server || typeof body.key !== "string" || !body.key) {
    console.error("Joining Ichor returned an incomplete answer.")
    process.exit(1)
  }

  atomicWrite(p.key, `${body.key}\n`, 0o600, true)
  atomicWrite(p.config, `${JSON.stringify({ origin, server: body.server })}\n`, 0o600, true)
  atomicWrite(p.current, `${mySha}\n`, 0o600)
  console.log(`Joined Ichor as ${body.server}.`)
}

// --- Mode: keep ---

async function runKeep() {
  checkNotRoot()
  const p = ensureDirs()
  // Validate config early so a non-TLS config fails fast.
  if (existsSync(p.config)) readConfig(p)
  atomicWrite(p.pid, `${process.pid}\n`, 0o600)

  let child: ReturnType<typeof Bun.spawn> | undefined
  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    if (child) try { child.kill("SIGTERM") } catch {}
    setTimeout(() => {
      if (child) try { child.kill("SIGKILL") } catch {}
      process.exit(0)
    }, 3_000).unref()
  }
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)

  let testing: { next: string; prev: string } | undefined
  let fastCrashes = 0

  while (!stopping) {
    if (!readKey(p)) process.exit(EXIT_REVOKED)

    if (existsSync(p.update)) {
      try {
        const u = JSON.parse(readFileSync(p.update, "utf8")) as { next?: unknown; prev?: unknown }
        unlinkSync(p.update)
        if (validSha(u.next) && validSha(u.prev)) {
          const nextFile = join(p.versions, `${u.next}.ts`)
          if (existsSync(nextFile) && sha256(readFileSync(nextFile)) === u.next) {
            testing = { next: u.next, prev: u.prev }
            atomicWrite(p.current, `${u.next}\n`, 0o600)
          }
        }
      } catch {
        try { unlinkSync(p.update) } catch {}
      }
    }

    let scriptPath = selfFile()
    if (existsSync(p.current)) {
      const cur = readFileSync(p.current, "utf8").trim()
      const candidate = join(p.versions, `${cur}.ts`)
      if (validSha(cur) && existsSync(candidate) && sha256(readFileSync(candidate)) === cur) {
        scriptPath = candidate
      }
    }

    const nonce = randomUUID()
    try { unlinkSync(p.welcomed) } catch {}

    const startedAt = Date.now()
    const env = { ...cleanEnv(), ICHOR_AGENT_NONCE: nonce }
    child = Bun.spawn([process.execPath, scriptPath, "work"], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      env,
    })

    let exitedCode: number | undefined, notifyExit: (() => void) | undefined
    const exitP = child.exited.then(c => { exitedCode = c; notifyExit?.(); return c })
    // Only one welcome check is active. A new race on exitP every 50 ms
    // retains each completed poll until this long-lived worker finally exits.
    async function waitForExit(ms: number) {
      if (exitedCode === undefined) await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, ms)
        notifyExit = () => { clearTimeout(timer); resolve() }
      })
      notifyExit = undefined
      return exitedCode
    }

    if (testing) {
      let welcomed = false
      let timedOut = false
      const deadline = Date.now() + WELCOME_MS
      while (exitedCode === undefined && !welcomed && !stopping) {
        if (existsSync(p.welcomed)) {
          try {
            if (readFileSync(p.welcomed, "utf8").trim() === nonce) { welcomed = true; break }
          } catch {}
        }
        if (Date.now() >= deadline) {
          timedOut = true
          try { child.kill("SIGTERM") } catch {}
          const done = await waitForExit(1_500)
          if (done === undefined) {
            try { child.kill("SIGKILL") } catch {}
            await exitP
          }
          break
        }
        await waitForExit(50)
      }

      if (stopping) break
      if (welcomed) {
        testing = undefined
        try { unlinkSync(p.bad) } catch {}
        await exitP
      } else if (exitedCode === EXIT_REVOKED || !readKey(p)) {
        process.exit(EXIT_REVOKED)
      } else {
        const { next, prev } = testing
        const why = timedOut
          ? `Update ${next.slice(0, 12)} did not connect within ${Math.round(WELCOME_MS / 1000)} s and was rolled back.`
          : `Update ${next.slice(0, 12)} exited (${exitedCode}) before connecting and was rolled back.`
        console.error(`[ichor-agent] ${why}`)
        atomicWrite(p.current, `${prev}\n`, 0o600)
        atomicWrite(p.bad, `${JSON.stringify({ sha: next, until: Date.now() + BAD_TTL_MS, why })}\n`, 0o600)
        testing = undefined
        child = undefined
        continue
      }
    } else {
      await exitP
    }

    const code = exitedCode ?? 1
    child = undefined
    if (stopping) break
    if (code === EXIT_REVOKED || !readKey(p)) process.exit(EXIT_REVOKED)
    if (code === EXIT_UPDATE) { fastCrashes = 0; continue }
    const ranMs = Date.now() - startedAt
    fastCrashes = ranMs > 10_000 ? 0 : fastCrashes + 1
    const pause = ranMs > 5_000 ? 200 : Math.min(10_000, 250 * Math.pow(2, Math.min(fastCrashes - 1, 5)))
    await Bun.sleep(pause)
  }
}

// The installer keeps its original 'keep' process through agent updates. Supervise
// the downloaded program here so existing rentals get the same protection on upgrade.
// The name selects the process layout only. Ichor must confirm an awake rental.
const WATCH_MS = process.env.ICHOR_TEST === "1"
  ? Math.max(2_000, Number(process.env.ICHOR_AGENT_WATCH_MS) || 90_000) : 90_000
type Pulse = { armed: boolean; holdMs: number }

async function superviseRental() {
  checkNotRoot()
  let stopping = false, restarts = 0
  const attempts: number[] = []
  const shutdown = () => { stopping = true }
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)
  while (!stopping) {
    let last = performance.now(), lastCheck = last, armed = false, protectedUntil = 0
    const child = Bun.spawn([process.execPath, selfFile(), "connect", String(restarts)], {
      env: { ...cleanEnv(), ICHOR_AGENT_NONCE: process.env.ICHOR_AGENT_NONCE },
      stdin: "ignore", stdout: "inherit", stderr: "inherit",
      ipc(pulse: Pulse) {
        last = performance.now()
        armed = pulse.armed === true && Number.isFinite(pulse.holdMs) && pulse.holdMs >= 0
        protectedUntil = last + pulse.holdMs
      },
    })
    let restarting = false
    const timer = setInterval(() => {
      const now = performance.now()
      // Give both processes time to resume after a VM suspension.
      if (now - lastCheck > WATCH_MS / 2) last = now
      lastCheck = now
      if (!stopping) {
        if (!armed || now - last < WATCH_MS || now < protectedUntil) return
        while (attempts.length && now - attempts[0]! >= 600_000) attempts.shift()
        if (attempts.length >= 3) return
        attempts.push(now)
        restarting = true
        console.error("[ichor-agent] Rental agent stopped responding. Restarting the connection process.")
      }
      clearInterval(timer)
      // Only our direct child. Never signal the shell's process group, T3, or the VM.
      child.kill(stopping ? "SIGTERM" : "SIGKILL")
      if (stopping) setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }, 1_500).unref()
    }, Math.min(500, WATCH_MS / 4))
    const code = await child.exited
    clearInterval(timer)
    if (!restarting || stopping) process.exit(code)
    restarts++
    await Bun.sleep(250)
  }
}

// --- Mode: work ---

/** Ends a socket at once: on a silent line close() waits for an answer that never comes. */
function endNow(socket: WebSocket) {
  try { (socket as unknown as { terminate(): void }).terminate() } catch {}
}

function drain(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder()
  let text = ""
  const done = (async () => {
    for (let x = await reader.read(); !x.done; x = await reader.read()) {
      if (text.length < OUT_MAX) {
        const chunk = decoder.decode(x.value, { stream: true })
        text += text.length + chunk.length <= OUT_MAX ? chunk : chunk.slice(0, OUT_MAX - text.length)
      }
    }
    if (text.length < OUT_MAX) {
      const tail = decoder.decode()
      if (tail) text += text.length + tail.length <= OUT_MAX ? tail : tail.slice(0, OUT_MAX - text.length)
    }
  })().catch(() => {})
  return async () => {
    // The agent ships as one file. Release both pipe timers when a command ends.
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, 2_000) })
    try { await Promise.race([done, limit]) }
    finally { clearTimeout(timer) }
    reader.cancel().catch(() => {})
    return text
  }
}

async function runWork(restarts = 0) {
  checkNotRoot()
  const p = ensureDirs()
  const config = readConfig(p)
  const key = readKey(p)
  if (!key) process.exit(EXIT_REVOKED)
  const install = ensureInstall(p)
  const mySha = selfSha()
  const nonce = process.env.ICHOR_AGENT_NONCE ?? ""
  delete process.env.ICHOR_AGENT_NONCE

  // Remove stale temp files from any previous crashed worker.
  for (const f of readdirSync(p.tmp)) {
    try { rmSync(join(p.tmp, f), { recursive: true, force: true }) } catch {}
  }

  const running = new Map<string, { kill: () => void; until: number }>()
  const incoming = new Map<string, Inbound>()
  const outbound = new Map<string, Outbound>()

  const startedPath = (id: string) => join(p.journal, `${id}.started`)
  const ackedPath = (id: string) => join(p.journal, `${id}.acked`)
  const resultPath = (id: string) => join(p.results, `${id}.json`)

  const clearOutbound = () => {
    for (const o of outbound.values()) o.b64 = ""
    outbound.clear()
  }
  const clearIncoming = () => {
    for (const inc of incoming.values()) inc.chunks.length = 0
    incoming.clear()
  }

  let sweeping = false
  let revoked = false
  let stopping = false
  async function sweepJournal() {
    if (sweeping) return
    sweeping = true
    try {
      const now = Date.now()
      const journalCutoff = now - JOURNAL_TTL_MS
      const ackedCutoff = now - ACKED_TTL_MS
      for (const dir of [p.journal, p.results]) {
        let entries: string[]
        try { entries = await readdir(dir) } catch { continue }
        for (let i = 0; i < entries.length; i += 64) {
          if (stopping || revoked) return
          const batch = entries.slice(i, i + 64)
          await Promise.all(batch.map(async f => {
            const id = f.replace(/\.(started|acked|json)$/, "")
            if (running.has(id)) return
            const cutoff = f.endsWith(".acked") ? ackedCutoff : journalCutoff
            const full = join(dir, f)
            try {
              if ((await stat(full)).mtimeMs < cutoff) await unlink(full)
            } catch {}
          }))
          if (i + 64 < entries.length) await new Promise<void>(r => setImmediate(r))
        }
      }
    } finally {
      sweeping = false
    }
  }
  void sweepJournal()
  const sweepTimer = setInterval(() => void sweepJournal(), 30 * 60_000)
  sweepTimer.unref()

  function knownState(id: string): "running" | "done" | "acked" | "lost" | "unknown" {
    if (running.has(id)) return "running"
    if (existsSync(resultPath(id))) return "done"
    if (existsSync(ackedPath(id))) return "acked"
    if (existsSync(startedPath(id))) return "lost"
    return "unknown"
  }

  function scanJournal() {
    const runIds = [...running.keys()]
    const runSet = new Set(runIds)
    const doneIds: string[] = []
    for (const f of readdirSync(p.results)) {
      if (!f.endsWith(".json")) continue
      const id = f.slice(0, -5)
      if (validId(id)) doneIds.push(id)
    }
    const doneSet = new Set(doneIds)
    const lostIds: string[] = []
    for (const f of readdirSync(p.journal)) {
      if (!f.endsWith(".started")) continue
      const id = f.slice(0, -8)
      if (validId(id) && !runSet.has(id) && !doneSet.has(id) && !existsSync(ackedPath(id))) {
        lostIds.push(id)
      }
    }
    return { running: runIds, done: doneIds, lost: lostIds }
  }

  function markStarted(id: string): boolean {
    const target = startedPath(id)
    try {
      const fd = openSync(target, "wx", 0o600)
      try {
        const data = Buffer.from(`${Date.now()}\n`, "utf8")
        writeSync(fd, data, 0, data.length)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      return true
    } catch {
      return false
    }
  }

  function saveResult(id: string, res: Result) {
    atomicWrite(resultPath(id), JSON.stringify(res), 0o600, true)
  }

  function ackResult(id: string) {
    if (existsSync(startedPath(id))) {
      try { renameSync(startedPath(id), ackedPath(id)) } catch {}
    } else if (!existsSync(ackedPath(id))) {
      try { atomicWrite(ackedPath(id), `${Date.now()}\n`, 0o600) } catch {}
    }
    try { unlinkSync(resultPath(id)) } catch {}
  }

  let completed = 0, timeouts = 0, connections = 0, loopLagMs = 0
  let ws: WebSocket | undefined
  let welcomed = false
  let updating = false
  let offeredVersion = mySha
  let jumped = false
  let rental = false
  const supervised = () => rental && welcomed && !updating && !revoked && process.argv[2] === "connect"
  function pulse(until = 0) {
    if (!process.send || process.argv[2] !== "connect") return
    for (const cmd of running.values()) until = Math.max(until, cmd.until)
    process.send({ armed: supervised(), holdMs: Math.max(0, until - performance.now()) } satisfies Pulse)
  }
  let backoff = RETRY_MIN_MS
  let lastRecv = Date.now()
  let lastPingSent = Date.now()
  let lastTick = Date.now()
  let lastMono = performance.now()

  const send = (msg: object) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(msg)) } catch {}
    }
  }

  // This program ships as a single file. Keep the local endpoint inside the private
  // temp directory cleared at startup. A lookup never enters the command journal.
  const searches = new Map<string, (data?: unknown) => void>()
  let listening = false, searchable = false
  function offerResearch() {
    if (listening) return
    try {
      const socket = join(p.tmp, "firecrawl.sock")
      const server = Bun.serve({
        unix: socket, maxRequestBodySize: 512, idleTimeout: 20,
        async fetch(req) {
          if (req.method !== "POST" || new URL(req.url).pathname !== "/search") return new Response(null, { status: 404 })
          const query = (await req.text()).trim()
          if (query.length < 3 || query.length > 120) return new Response(null, { status: 400 })
          if (!searchable || !welcomed || updating || stopping || revoked || searches.size >= 3)
            return new Response(null, { status: 503 })
          const id = randomUUID()
          return new Promise<Response>(resolve => {
            const timer = setTimeout(() => searches.get(id)?.(), 17_000)
            searches.set(id, data => {
              clearTimeout(timer)
              searches.delete(id)
              resolve(Array.isArray(data) ? Response.json({ untrustedSources: data }) : new Response(null, { status: 503 }))
            })
            send({ t: "research", id, query })
          })
        },
      })
      server.unref()
      listening = true
    } catch { /* An unavailable optional socket must not stop worker dispatch. */ }
  }

  function revokeAndExit(): never {
    revoked = true
    for (const r of running.values()) r.kill()
    try { unlinkSync(p.key) } catch {}
    process.exit(EXIT_REVOKED)
  }

  function pumpOutbound(o: Outbound) {
    while (o.nextSeq < o.parts && o.inFlight.size < WINDOW && ws && ws.readyState === WebSocket.OPEN && welcomed) {
      const seq = o.nextSeq++
      o.inFlight.add(seq)
      send({ t: "res.part", id: o.id, seq, d: o.b64.slice(seq * CHUNK, (seq + 1) * CHUNK) })
    }
  }

  function sendResult(id: string) {
    if (!ws || !welcomed || ws.readyState !== WebSocket.OPEN) return
    if (outbound.has(id)) return
    const file = resultPath(id)
    if (!existsSync(file)) return
    const raw = readFileSync(file, "utf8")
    const b64 = Buffer.from(raw, "utf8").toString("base64")
    const parts = Math.max(1, Math.ceil(b64.length / CHUNK))
    const o: Outbound = { id, b64, parts, nextSeq: 0, inFlight: new Set() }
    outbound.set(id, o)
    send({ t: "res.start", id, parts })
    pumpOutbound(o)
  }

  function startCommand(id: string, ms: number, payload: { script: string; env: Record<string, string>; input: string }) {
    if (knownState(id) !== "unknown") return
    // The journal fsync and input writes can block local check-ins before
    // the command exists. Renew the same bounded hold at the actual spawn.
    const commandDeadline = () => performance.now() + ms + 15_000
    pulse(commandDeadline())
    if (!markStarted(id)) {
      send({ t: "run.lost", id })
      return
    }

    let exportsText = ""
    for (const [k, v] of Object.entries(payload.env ?? {})) {
      if (!/^[A-Za-z_]\w*$/.test(k)) {
        saveResult(id, { ok: false, out: "", err: `"${k}" is no name for a variable.` })
        sendResult(id)
        return
      }
      const quoted = `'${String(v).replaceAll("'", `'\\''`)}'`
      exportsText += `export ${k}=${quoted}\n`
    }

    const scriptFile = join(p.tmp, `${id}.sh`)
    const inputFile = join(p.tmp, `${id}.in`)
    atomicWrite(scriptFile, exportsText + payload.script, 0o600)
    atomicWrite(inputFile, payload.input ?? "", 0o600)

    const seconds = Math.max(1, Math.ceil(ms / 1000))
    // Give the independent command timeout and final output drain priority over a restart.
    const until = commandDeadline()
    pulse(until)
    const proc = Bun.spawn(["timeout", "-k", "5", String(seconds), "bash", "-l", scriptFile], {
      stdin: Bun.file(inputFile),
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
      env: cleanEnv(),
    })

    const kill = () => {
      try { process.kill(-proc.pid, "SIGKILL") } catch {}
      try { proc.kill("SIGKILL") } catch {}
    }
    running.set(id, { kill, until })

    const out = drain(proc.stdout)
    const err = drain(proc.stderr)
    let timedOut = false
    const late = setTimeout(() => { timedOut = true; kill() }, ms + 10_000)

    void proc.exited.then(async code => {
      clearTimeout(late)
      const [o, e] = await Promise.all([out(), err()])
      try { unlinkSync(scriptFile) } catch {}
      try { unlinkSync(inputFile) } catch {}
      running.delete(id)
      completed++
      const isTimeout = timedOut || code === 124
      if (isTimeout) timeouts++
      if (revoked) return
      const res: Result = {
        ok: code === 0,
        out: o,
        err: isTimeout
          ? "It took too long."
          : code === 137
            ? "Process was killed (exit 137 / possible OOM)."
            : e.trim().split("\n").slice(-4).join("\n"),
      }
      saveResult(id, res)
      pulse()
      sendResult(id)
    })
  }

  async function beginUpdate(targetSha: string) {
    if (updating || revoked) return
    updating = true
    send({ t: "updating", to: targetSha })

    // A command can have a longer timeout than the normal update grace period.
    // Give it the same bounded protection as the watchdog and never exit over it.
    let drainUntil = performance.now() + UPDATE_DRAIN_MS
    for (const cmd of running.values()) drainUntil = Math.max(drainUntil, cmd.until)
    while (running.size > 0 && performance.now() < drainUntil && !revoked && !stopping) {
      await Bun.sleep(50)
    }
    const ackUntil = Date.now() + 5_000
    while (outbound.size > 0 && ws && ws.readyState === WebSocket.OPEN && Date.now() < ackUntil && !revoked && !stopping) {
      await Bun.sleep(50)
    }
    if (revoked || stopping) return
    // A newer release can be offered on a reconnect during the drain.
    targetSha = offeredVersion
    if (!welcomed || running.size || targetSha === mySha || readBad(p)?.sha === targetSha) {
      updating = false
      if (welcomed) send({ t: "update.failed", sha: targetSha, why: "Agent update deferred." })
      return
    }

    let res: Response
    try {
      res = await fetch(`${config.origin}/agent/program`, {
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      })
    } catch {
      updating = false
      const why = "Could not download agent update from Ichor."
      send({ t: "update.failed", sha: targetSha, why })
      return
    }

    if (!res.ok) {
      updating = false
      const why = `Ichor refused agent download (HTTP ${res.status}).`
      send({ t: "update.failed", sha: targetSha, why })
      return
    }

    const bytes = new Uint8Array(await res.arrayBuffer())
    const hdrSha = res.headers.get("x-ichor-sha256")?.trim()
    const actualSha = sha256(bytes)

    if (actualSha !== targetSha || (hdrSha && hdrSha !== targetSha)) {
      const why = "Downloaded agent hash did not match expected version."
      console.error(`[ichor-agent] ${why}`)
      atomicWrite(p.bad, `${JSON.stringify({ sha: targetSha, until: Date.now() + BAD_TTL_MS, why })}\n`, 0o600)
      send({ t: "update.failed", sha: targetSha, why })
      updating = false
      return
    }

    const nextFile = join(p.versions, `${targetSha}.ts`)
    atomicWrite(nextFile, bytes, 0o600, true)
    atomicWrite(p.update, `${JSON.stringify({ next: targetSha, prev: mySha })}\n`, 0o600)
    try { ws?.close(1000, "updating") } catch {}
    process.exit(EXIT_UPDATE)
  }

  function handleMessage(raw: string) {
    lastRecv = Date.now()
    let msg: Record<string, unknown>
    try { msg = JSON.parse(raw) } catch { return }
    const t = msg.t
    if (t === "ping") {
      rental = msg.rental === true
      pulse()
      send({ t: "pong", at: msg.at, metrics: {
        uptimeMs: Math.floor(performance.now()), rssBytes: process.memoryUsage().rss,
        freeBytes: freemem(), totalBytes: totalmem(), supervised: supervised(),
        running: running.size, receiving: incoming.size, sending: outbound.size,
        completed, timeouts, reconnects: Math.max(0, connections - 1), restarts, loopLagMs,
      } })
      loopLagMs = 0
      return
    }
    if (t === "pong") return

    if (t === "welcome") {
      welcomed = true
      searchable = msg.research === true
      if (searchable) offerResearch()
      rental = msg.rental === true
      pulse()
      connections++
      backoff = RETRY_MIN_MS
      if (nonce) {
        try { atomicWrite(p.welcomed, `${nonce}\n`, 0o600) } catch {}
      }
      const forget = Array.isArray(msg.forget) ? msg.forget : []
      for (const id of forget) if (validId(id)) ackResult(id)
      const want = Array.isArray(msg.want) ? msg.want : []
      for (const id of want) if (validId(id)) sendResult(id)

      const targetSha = msg.version
      if (validSha(targetSha)) offeredVersion = targetSha
      if (validSha(targetSha) && targetSha !== mySha && !updating) {
        const bad = readBad(p)
        if (!bad || bad.sha !== targetSha) void beginUpdate(targetSha).catch(() => {
          // A dropped response body or failed file write must not leave dispatch closed.
          updating = false
          send({ t: "update.failed", sha: targetSha, why: "Could not finish the agent update." })
        })
      }
      return
    }

    if (t === "research.result") {
      if (validId(msg.id)) searches.get(msg.id)?.(msg.readings)
      return
    }

    if (t === "run.start") {
      const { id, ms, parts } = msg
      if (!validId(id) || typeof ms !== "number" || ms <= 0 || !Number.isInteger(parts) || (parts as number) < 1 || (parts as number) > 20_000) return
      const st = knownState(id)
      if (st === "done") { sendResult(id); return }
      if (st === "running" || st === "acked") return
      if (st === "lost") { send({ t: "run.lost", id }); return }
      incoming.set(id, { ms, parts: parts as number, chunks: new Array(parts as number), got: 0 })
      return
    }

    if (t === "run.part") {
      const { id, seq, d } = msg
      if (!validId(id) || typeof seq !== "number" || !Number.isInteger(seq) || typeof d !== "string") return
      const inc = incoming.get(id)
      if (!inc || seq < 0 || seq >= inc.parts) return
      if (inc.chunks[seq] === undefined) {
        inc.chunks[seq] = d
        inc.got++
      }
      if (inc.got < inc.parts) {
        send({ t: "run.ack", id, seq })
        return
      }
      incoming.delete(id)
      const rawPayload = inc.chunks.join("")
      inc.chunks.length = 0
      try {
        const parsed = JSON.parse(Buffer.from(rawPayload, "base64").toString("utf8")) as { script?: unknown; env?: unknown; input?: unknown }
        if (!parsed || typeof parsed.script !== "string") {
          send({ t: "run.lost", id })
          return
        }
        const env = parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env) ? parsed.env as Record<string, string> : {}
        const input = typeof parsed.input === "string" ? parsed.input : ""
        startCommand(id, inc.ms, { script: parsed.script, env, input })
        send({ t: "run.ack", id, seq })
      } catch {
        send({ t: "run.lost", id })
      }
      return
    }

    if (t === "res.ack") {
      const { id, seq } = msg
      if (!validId(id) || typeof seq !== "number") return
      const o = outbound.get(id)
      if (!o) return
      o.inFlight.delete(seq)
      pumpOutbound(o)
      return
    }

    if (t === "res.done") {
      const { id } = msg
      if (!validId(id)) return
      const o = outbound.get(id)
      if (o) { o.b64 = ""; outbound.delete(id) }
      ackResult(id)
      return
    }
  }

  const wsUrl = config.origin.replace(/^http/, "ws") + "/agent/live"

  const tickMs = Math.min(2_000, Math.max(250, Math.floor(PING_MS / 2)))
  const tickTimer = setInterval(() => {
    const now = Date.now()
    const mono = performance.now()
    pulse()
    const wallDelta = now - lastTick
    const monoDelta = mono - lastMono
    lastTick = now
    lastMono = mono
    loopLagMs = Math.max(loopLagMs, Math.floor(Math.max(0, monoDelta - tickMs)))
    if (Math.abs(wallDelta - monoDelta) > 5_000) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        jumped = true
        endNow(ws)
      }
      return
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (now - lastRecv > DEAD_MS) {
        endNow(ws)
        return
      }
      if (now - lastPingSent >= PING_MS) {
        lastPingSent = now
        send({ t: "ping", at: now })
      }
    }
  }, tickMs)
  tickTimer.unref()

  const onStop = () => {
    stopping = true
    try { ws?.close(1000, "stopping") } catch {}
    process.exit(0)
  }
  process.on("SIGTERM", onStop)
  process.on("SIGINT", onStop)

  while (!stopping && !revoked) {
    let opened = false
    let closeCode = 0
    welcomed = false
    rental = false
    jumped = false
    clearIncoming()
    clearOutbound()

    await new Promise<void>(resolve => {
      let done = false
      // OPEN-only heartbeats cannot time out a stalled HTTP upgrade or missing welcome.
      const timer = setTimeout(() => {
        if (welcomed || !ws) return
        const stale = ws
        stale.onclose = stale.onerror = stale.onopen = stale.onmessage = null
        ws = undefined
        endNow(stale)
        finish()
      }, WELCOME_MS)
      const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve() } }
      try {
        ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${key}` } } as never)
      } catch {
        finish()
        return
      }
      ws.onopen = () => {
        opened = true
        lastRecv = Date.now()
        lastPingSent = Date.now()
        lastTick = Date.now()
        lastMono = performance.now()
        const j = scanJournal()
        const bad = readBad(p)
        send({
          t: "hello",
          install,
          version: mySha,
          updating,
          host: hostname(),
          running: j.running,
          done: j.done,
          lost: j.lost,
          ...(bad && { bad: { sha: bad.sha, why: bad.why } }),
        })
      }
      ws.onmessage = e => { handleMessage(String(e.data)) }
      ws.onerror = () => {}
      ws.onclose = e => {
        closeCode = e.code
        ws = undefined
        welcomed = false
        for (const finishSearch of searches.values()) finishSearch()
        clearIncoming()
        clearOutbound()
        finish()
      }
    })

    if (revoked || closeCode === 4003) revokeAndExit()
    if (stopping) break

    // If the upgrade failed before opening, check whether our key was revoked while we were offline.
    if (!opened) {
      try {
        const me = await fetch(`${config.origin}/agent/me`, {
          headers: { authorization: `Bearer ${key}` },
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        })
        if (me.status === 401) revokeAndExit()
      } catch {}
    }

    if (opened && jumped) {
      backoff = RETRY_MIN_MS
      await Bun.sleep(200)
      continue
    }

    const jitter = backoff * (0.75 + Math.random() * 0.5)
    await Bun.sleep(Math.min(RETRY_MAX_MS, Math.round(jitter)))
    backoff = Math.min(RETRY_MAX_MS, backoff * 2)
  }
}

if (import.meta.main) {
  const mode = process.argv[2]
  if (mode === "join") await runJoin()
  else if (mode === "keep") await runKeep()
  else if (mode === "work" && process.env.ICHOR_AGENT_NONCE && readConfig().server.startsWith("a37-")) await superviseRental()
  else if (mode === "connect" && process.send) {
    process.on("disconnect", () => process.exit(0))
    await runWork(Number(process.argv[3]))
  } else if (mode === "work") await runWork()
  else {
    console.error("Usage: agent.ts <join|keep|work>")
    process.exit(2)
  }
}
