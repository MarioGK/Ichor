/** Shared state, private tables, program digest, and frame helpers for the small machine agent (/agent/*). */
import type { ServerWebSocket } from "bun"
import { createHash, timingSafeEqual } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { origin as configuredOrigin, sha, token } from "../auth.ts"
import { privateTable } from "../private-store.ts"
import type { Ran } from "../servers.ts"
import { automationPaused, get, show } from "../store.ts"
import type { Server } from "../types.ts"

export const CHUNK = 48 * 1024
export const WINDOW = 4
export const CODE_TTL_MS = 10 * 60_000
export const PING_MS = Math.max(1_000, Number(process.env.ICHOR_AGENT_PING_MS || 20_000))
export const DEAD_MS = Math.max(PING_MS * 2.5, 5_000)
export const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
export const VALID_ID = /^[A-Za-z0-9_-]{1,80}$/

export type AgentVia = "owner" | "rented" | "automatic"
export type AgentSocketData = { kind: "agent"; server: string; keyHash: string; ip: string }
export type AgentJoinEntry = { server: string; at: number; from: string; host: string; via: AgentVia; revoked?: number }

// --- Origin & TLS ---

let fallbackOrigin = ""
export function setOrigin(url: string) {
  fallbackOrigin = url.replace(/\/+$/, "")
}
export const currentOrigin = () => configuredOrigin || fallbackOrigin

export const isLoopback = (addr: string) => {
  const a = addr.replace(/^::ffff:/, "")
  return a === "127.0.0.1" || a === "::1"
}

// --- Private store: server-only tables, hashes only ---

export type KeyRow = { server: string; hash: string; joined: number }
export type CodeRow = { hash: string; server: string; via: AgentVia; made: number; until: number; ssh?: string | null }
export type JoinRow = { id: number; server: string; at: number; from_ip: string; host: string; via: AgentVia; revoked?: number }

export const setupAttempts = privateTable<{ address: string; at: number; attempts: number }>("agent_setup_attempts")
export const codesTable = privateTable<CodeRow>("agent_codes")
export const keysTable = privateTable<KeyRow>("agent_keys")
export const joinsTable = privateTable<JoinRow>("agent_joins")

let nextJoinId = 0
function allocJoinId(): number {
  for (const j of joinsTable.all()) if (j.id > nextJoinId) nextJoinId = j.id
  return ++nextJoinId
}

export function findKey(given: string): KeyRow | undefined {
  if (!given) return
  const hash = Buffer.from(sha(given))
  let found: KeyRow | undefined
  for (const row of keysTable.all()) {
    const rowHash = Buffer.from(row.hash)
    if (rowHash.length === hash.length && timingSafeEqual(rowHash, hash)) found = row
  }
  return found
}

export function bearerToken(r: Request): string {
  const h = r.headers.get("authorization") ?? ""
  return h.startsWith("Bearer ") ? h.slice(7).trim() : ""
}

export function recordJoin(codeHash: string, now: number, fromIp: string, host: string) {
  const row = codesTable.get(codeHash)
  if (!row || row.until <= now) return undefined
  codesTable.del(codeHash)
  if (row.via === "automatic") {
    // Setup raced with a pause, address change or another successful pairing.
    const s = get("server", row.server)
    if (!s?.on || s.ssh !== row.ssh || s.rented || s.agent?.only || s.agent?.revoked || keysTable.has(row.server)) return undefined
  }
  const key = token()
  const keyHash = sha(key)
  for (const [id, j] of joinsTable.entries()) {
    if (j.server === row.server && j.revoked == null) joinsTable.set(id, { ...j, revoked: now })
  }
  keysTable.set(row.server, { server: row.server, hash: keyHash, joined: now })
  const id = allocJoinId()
  joinsTable.set(String(id), { id, server: row.server, at: now, from_ip: fromIp, host, via: row.via })
  return { server: row.server, key }
}

// --- Program bytes & sha256 ---

let cachedProgram: { path: string; mtimeMs: number; size: number; bytes: Uint8Array; sha: string } | undefined

export function program(): { bytes: Uint8Array; sha: string } {
  const p = process.env.ICHOR_AGENT_PROGRAM || fileURLToPath(new URL("../agent.ts", import.meta.url))
  const st = statSync(p)
  if (cachedProgram && cachedProgram.path === p && cachedProgram.mtimeMs === st.mtimeMs && cachedProgram.size === st.size) {
    return { bytes: cachedProgram.bytes, sha: cachedProgram.sha }
  }
  const bytes = new Uint8Array(readFileSync(p))
  const digest = createHash("sha256").update(bytes).digest("hex")
  cachedProgram = { path: p, mtimeMs: st.mtimeMs, size: st.size, bytes, sha: digest }
  return { bytes, sha: digest }
}

// --- Live connections & pending commands ---

export type OutboundCmd = { id: string; b64: string; parts: number; nextSeq: number; inFlight: Set<number>; sentAll: boolean }
export type InboundRes = { parts: number; chunks: (string | undefined)[]; got: number }

export type Conn = {
  server: string
  ws: ServerWebSocket<AgentSocketData>
  keyHash: string
  ip: string
  welcomed: boolean
  install: string
  version: string
  updating: boolean
  retryUpdateAt?: number
  lastRecv: number
  lastPing: number
  outbound: Map<string, OutboundCmd>
  inbound: Map<string, InboundRes>
}

export type Outcome = Ran | "never-started"
export type Pending = {
  id: string
  server: string
  install: string
  sentAll: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: (outcome: Outcome) => void
}

export const conns = new Map<string, Conn>()
export const pending = new Map<string, Pending>()
const readyWaiters = new Map<string, Set<() => void>>()

export function notifyReady(server: string) {
  const set = readyWaiters.get(server)
  if (!set) return
  readyWaiters.delete(server)
  for (const fn of set) fn()
}

export function waitForReady(server: string, ms: number): Promise<Conn | undefined> {
  const cur = conns.get(server)
  if (cur?.welcomed && !cur.updating) return Promise.resolve(cur)
  return new Promise(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      readyWaiters.get(server)?.delete(onReady)
      const c = conns.get(server)
      resolve(c?.welcomed && !c.updating ? c : undefined)
    }
    const onReady = () => {
      const c = conns.get(server)
      if (c?.welcomed && !c.updating) finish()
    }
    let set = readyWaiters.get(server)
    if (!set) readyWaiters.set(server, set = new Set())
    set.add(onReady)
    const timer = setTimeout(finish, ms)
  })
}

export function resolvePending(id: string, outcome: Outcome) {
  const p = pending.get(id)
  if (!p) return
  pending.delete(id)
  clearTimeout(p.timer)
  p.resolve(outcome)
}

export function failServerPending(server: string, err: string) {
  for (const [id, p] of [...pending]) {
    if (p.server === server) resolvePending(id, { ok: false, out: "", err, lost: true })
  }
}

export function showAgent(server: string, patch: Partial<NonNullable<Server["agent"]>>) {
  const s = get("server", server)
  if (!s) return
  const next = {
    joined: s.agent?.joined ?? Date.now(),
    ...s.agent,
    ...patch,
  }
  if (patch.why === undefined && "why" in patch) delete next.why
  show("server", { ...s, agent: next })
}

export function watchRental(server: string) {
  const s = get("server", server)
  return !automationPaused && !!s?.rented?.instance && s.rented.state === "awake" &&
    (s.on || !!s.rented.drain) && !s.agent?.revoked
}

export function sendFrame(conn: Conn, msg: object): boolean {
  try { return conn.ws.send(JSON.stringify(msg)) > 0 } catch { return false }
}

export function pumpOutbound(conn: Conn, o: OutboundCmd) {
  while (o.nextSeq < o.parts && o.inFlight.size < WINDOW) {
    const seq = o.nextSeq++
    o.inFlight.add(seq)
    const sent = sendFrame(conn, { t: "run.part", id: o.id, seq, d: o.b64.slice(seq * CHUNK, (seq + 1) * CHUNK) })
    if (!sent) {
      o.inFlight.delete(seq)
      o.nextSeq = seq
      return
    }
    if (o.nextSeq >= o.parts) {
      o.sentAll = true
      // Keep this beyond socket replacement, even if the final acknowledgement is lost.
      const p = pending.get(o.id)
      if (p) p.sentAll = true
    }
  }
}
