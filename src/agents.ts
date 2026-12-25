/**
 * Ichor's side of the small agent that runs on each machine: one-time join codes, per-machine keys (stored only as
 * hashes), the lasting join log, WebSocket connections, the chunked never-twice command protocol, and self-updates.
 */
import { Database } from "bun:sqlite"
import type { ServerWebSocket } from "bun"
import { createHash, timingSafeEqual } from "node:crypto"
import { chmodSync, readFileSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { https, origin as configuredOrigin, sha, token, tooMany } from "./auth.ts"
import type { Ran } from "./servers.ts"
import { all, get, home, save, show } from "./store.ts"
import type { Server } from "./types.ts"

const CHUNK = 48 * 1024
const WINDOW = 4
const CODE_TTL_MS = 10 * 60_000
const PING_MS = Math.max(1_000, Number(process.env.ICHOR_AGENT_PING_MS || 20_000))
const DEAD_MS = Math.max(PING_MS * 2.5, 5_000)
const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
const VALID_ID = /^[A-Za-z0-9_-]{1,80}$/

export type AgentVia = "owner" | "rented"
export type AgentSocketData = { kind: "agent"; server: string; keyHash: string; ip: string }
export type AgentJoinEntry = { server: string; at: number; from: string; host: string; via: AgentVia; revoked?: number }

// --- Origin & TLS ---

let fallbackOrigin = ""
export function setOrigin(url: string) {
  fallbackOrigin = url.replace(/\/+$/, "")
}
const currentOrigin = () => configuredOrigin || fallbackOrigin

const isLoopback = (addr: string) => {
  const a = addr.replace(/^::ffff:/, "")
  return a === "127.0.0.1" || a === "::1"
}

// --- Database: its own SQLite file, 0600, hashes only ---

const db = new Database(`${home}/agents.db`, { create: true })
chmodSync(`${home}/agents.db`, 0o600)
db.run("PRAGMA journal_mode = WAL")
if (process.env.ICHOR_TEST) db.run("PRAGMA synchronous = OFF")
db.run("CREATE TABLE IF NOT EXISTS codes (hash TEXT PRIMARY KEY, server TEXT NOT NULL, via TEXT NOT NULL, made INTEGER NOT NULL, until INTEGER NOT NULL)")
db.run("CREATE TABLE IF NOT EXISTS keys (server TEXT PRIMARY KEY, hash TEXT NOT NULL, joined INTEGER NOT NULL)")
db.run("CREATE TABLE IF NOT EXISTS joins (id INTEGER PRIMARY KEY AUTOINCREMENT, server TEXT NOT NULL, at INTEGER NOT NULL, from_ip TEXT NOT NULL, host TEXT NOT NULL, via TEXT NOT NULL, revoked INTEGER)")

type KeyRow = { server: string; hash: string; joined: number }
type CodeRow = { server: string; via: AgentVia }
type JoinRow = { server: string; at: number; from_ip: string; host: string; via: AgentVia; revoked: number | null }

const allKeys = db.query<KeyRow, []>("SELECT server, hash, joined FROM keys")
const keyOfServer = db.query<KeyRow, [string]>("SELECT server, hash, joined FROM keys WHERE server = ?")
const consumeCode = db.query<CodeRow, [string, number]>("DELETE FROM codes WHERE hash = ? AND until > ? RETURNING server, via")
const allJoins = db.query<JoinRow, []>("SELECT server, at, from_ip, host, via, revoked FROM joins ORDER BY at DESC, id DESC")

function findKey(given: string): KeyRow | undefined {
  if (!given) return
  const hash = Buffer.from(sha(given))
  let found: KeyRow | undefined
  for (const row of allKeys.all()) {
    const rowHash = Buffer.from(row.hash)
    if (rowHash.length === hash.length && timingSafeEqual(rowHash, hash)) found = row
  }
  return found
}

function bearerToken(r: Request): string {
  const h = r.headers.get("authorization") ?? ""
  return h.startsWith("Bearer ") ? h.slice(7).trim() : ""
}

// --- Program bytes & sha256 ---

let cachedProgram: { path: string; mtimeMs: number; size: number; bytes: Uint8Array; sha: string } | undefined

export function program(): { bytes: Uint8Array; sha: string } {
  const p = process.env.ICHOR_AGENT_PROGRAM || fileURLToPath(new URL("./agent.ts", import.meta.url))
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

type OutboundCmd = { id: string; b64: string; parts: number; nextSeq: number; inFlight: Set<number>; sentAll: boolean }
type InboundRes = { parts: number; chunks: (string | undefined)[]; got: number }

type Conn = {
  server: string
  ws: ServerWebSocket<AgentSocketData>
  keyHash: string
  ip: string
  welcomed: boolean
  install: string
  version: string
  updating: boolean
  lastRecv: number
  lastPing: number
  outbound: Map<string, OutboundCmd>
  inbound: Map<string, InboundRes>
}

type Outcome = Ran | "never-started"
type Pending = {
  id: string
  server: string
  install: string
  ackedAll: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: (outcome: Outcome) => void
}

const conns = new Map<string, Conn>()
const pending = new Map<string, Pending>()
const readyWaiters = new Map<string, Set<() => void>>()

function notifyReady(server: string) {
  const set = readyWaiters.get(server)
  if (!set) return
  readyWaiters.delete(server)
  for (const fn of set) fn()
}

function waitForReady(server: string, ms: number): Promise<Conn | undefined> {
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

function resolvePending(id: string, outcome: Outcome) {
  const p = pending.get(id)
  if (!p) return
  pending.delete(id)
  clearTimeout(p.timer)
  p.resolve(outcome)
}

function failServerPending(server: string, err: string) {
  for (const [id, p] of [...pending]) {
    if (p.server === server) resolvePending(id, { ok: false, out: "", err, lost: true })
  }
}

function showAgent(server: string, patch: Partial<NonNullable<Server["agent"]>>) {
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

function sendFrame(conn: Conn, msg: object) {
  try { conn.ws.send(JSON.stringify(msg)) } catch {}
}

function pumpOutbound(conn: Conn, o: OutboundCmd) {
  while (o.nextSeq < o.parts && o.inFlight.size < WINDOW) {
    const seq = o.nextSeq++
    o.inFlight.add(seq)
    if (o.nextSeq >= o.parts) o.sentAll = true
    sendFrame(conn, { t: "run.part", id: o.id, seq, d: o.b64.slice(seq * CHUNK, (seq + 1) * CHUNK) })
  }
}

// --- Public API (for orders, elastic.ts, servers.ts, main.ts) ---

/** Creates a one-time join code (valid 10 minutes, bound to one server name). */
export function code(server: string, via: AgentVia = "owner", ttlMs = CODE_TTL_MS): { server: string; code: string; line: string; until: number } {
  if (!SERVER_NAME.test(server)) throw new Error("A server needs a short name: small letters, digits and -.")
  const org = currentOrigin()
  if (!org) throw new Error("Ichor has no origin address set (ICHOR_ORIGIN).")
  const raw = token()
  const now = Date.now()
  const until = now + ttlMs
  db.run("DELETE FROM codes WHERE until <= ?", [now])
  db.run("INSERT INTO codes (hash, server, via, made, until) VALUES (?, ?, ?, ?, ?)", [sha(raw), server, via, now, until])
  const line = `curl -fsS ${org}/agent/install | ICHOR_CODE=${raw} bash`
  return { server, code: raw, line, until }
}

/** Takes a server's agent key back and closes its socket at once with code 4003. */
export function revoke(server: string): void {
  const now = Date.now()
  db.run("DELETE FROM keys WHERE server = ?", [server])
  db.run("DELETE FROM codes WHERE server = ?", [server])
  db.run("UPDATE joins SET revoked = ? WHERE server = ? AND revoked IS NULL", [now, server])
  const conn = conns.get(server)
  if (conn) {
    conns.delete(server)
    try { conn.ws.close(4003, "Key revoked.") } catch {}
  }
  failServerPending(server, "Connection closed: the agent key was revoked.")
  const s = get("server", server)
  if (s?.agent) {
    if (s.agent.only) {
      save("server", { ...s, agent: { joined: 0, only: true } })
    } else {
      const { agent: _, ...rest } = s
      save("server", rest)
    }
  }
}

/** Closes the agent socket without taking the key back (for sleeping rented machines). */
export function drop(server: string): void {
  const conn = conns.get(server)
  if (!conn) return
  conns.delete(server)
  try { conn.ws.close(4000, "Dropped.") } catch {}
  showAgent(server, { connected: false })
}

/** Whether an authenticated agent is currently connected and welcomed for this server. */
export function connected(server: string): boolean {
  return !!conns.get(server)?.welcomed
}

/** Lasting log of every agent join. */
export function list(): AgentJoinEntry[] {
  return allJoins.all().map(r => ({
    server: r.server,
    at: r.at,
    from: r.from_ip,
    host: r.host,
    via: r.via,
    ...(r.revoked !== null && { revoked: r.revoked }),
  }))
}

/** Clears stale in-memory connected flags after an Ichor restart. */
export function onStart() {
  for (const s of all("server")) {
    if (s.agent?.connected) show("server", { ...s, agent: { ...s.agent, connected: false } })
  }
}

const pingInterval = setInterval(() => {
  const now = Date.now()
  for (const conn of [...conns.values()]) {
    if (now - conn.lastRecv > DEAD_MS) {
      try { conn.ws.close(4001, "Ping timeout.") } catch {}
      continue
    }
    if (now - conn.lastPing >= PING_MS) {
      conn.lastPing = now
      sendFrame(conn, { t: "ping", at: now })
    }
  }
}, Math.min(5_000, Math.max(500, Math.floor(PING_MS / 2))))
pingInterval.unref()

export function stop() {
  clearInterval(pingInterval)
  for (const conn of [...conns.values()]) {
    try { conn.ws.close(1001, "Ichor is restarting.") } catch {}
  }
  conns.clear()
}

// --- Command execution over the agent ---

function sendOnce(conn: Conn, script: string, env: Record<string, string>, input: string, ms: number): Promise<Outcome> {
  const id = crypto.randomUUID()
  const payload = Buffer.from(JSON.stringify({ script, env, input }), "utf8").toString("base64")
  const parts = Math.max(1, Math.ceil(payload.length / CHUNK))
  const out: OutboundCmd = { id, b64: payload, parts, nextSeq: 0, inFlight: new Set(), sentAll: false }

  return new Promise<Outcome>(resolve => {
    const timer = setTimeout(() => {
      conn.outbound.delete(id)
      resolvePending(id, { ok: false, out: "", err: "The agent timed out before answering.", lost: true })
    }, ms + 30_000)

    pending.set(id, { id, server: conn.server, install: conn.install, ackedAll: false, timer, resolve })
    conn.outbound.set(id, out)
    sendFrame(conn, { t: "run.start", id, ms, parts })
    pumpOutbound(conn, out)
  })
}

/**
 * Runs a command on the server's connected agent. Returns `undefined` when no agent should handle it
 * (so `servers.ts` falls back to today's way, or returns the agent-only error).
 */
export async function runOnAgent(server: Server, script: string, env: Record<string, string>, input: string, ms: number): Promise<Ran | undefined> {
  let conn = conns.get(server.id)
  if (conn?.welcomed && conn.updating) {
    if (!server.agent?.only) return undefined
    conn = await waitForReady(server.id, Math.min(ms, 15_000))
    if (!conn) return { ok: false, out: "", err: "The Ichor agent there is not connected." }
  }
  if (!conn?.welcomed) return undefined

  const first = await sendOnce(conn, script, env, input, ms)
  if (first !== "never-started") return first

  // Guaranteed never started on the agent: non-agent-only falls back to today's way; agent-only retries once if connected.
  if (!server.agent?.only) return undefined
  const retryConn = conns.get(server.id)
  if (!retryConn?.welcomed || retryConn.updating) {
    return { ok: false, out: "", err: "The Ichor agent there is not connected." }
  }
  const second = await sendOnce(retryConn, script, env, input, ms)
  if (second === "never-started") {
    return { ok: false, out: "", err: "Connection closed before the agent started the command.", lost: true }
  }
  return second
}

// --- WebSocket handlers ---

export function onOpen(ws: ServerWebSocket<AgentSocketData>) {
  const { server, keyHash, ip } = ws.data
  const row = keyOfServer.get(server)
  if (!row || row.hash !== keyHash) {
    try { ws.close(4003, "Key revoked.") } catch {}
    return
  }
  const old = conns.get(server)
  if (old) {
    conns.delete(server)
    try { old.ws.close(4000, "Replaced by a new connection.") } catch {}
  }
  const now = Date.now()
  conns.set(server, {
    server, ws, keyHash, ip,
    welcomed: false, install: "", version: "", updating: false,
    lastRecv: now, lastPing: now,
    outbound: new Map(), inbound: new Map(),
  })
}

export function onMessage(ws: ServerWebSocket<AgentSocketData>, data: string | Buffer) {
  const { server, keyHash } = ws.data
  const conn = conns.get(server)
  if (!conn || conn.ws !== ws) return
  const row = keyOfServer.get(server)
  if (!row || row.hash !== keyHash) {
    conns.delete(server)
    try { ws.close(4003, "Key revoked.") } catch {}
    failServerPending(server, "Connection closed: the agent key was revoked.")
    return
  }

  conn.lastRecv = Date.now()
  let msg: Record<string, unknown>
  try { msg = JSON.parse(String(data)) } catch { return }
  const t = msg.t

  if (t === "ping") {
    sendFrame(conn, { t: "pong", at: msg.at })
    showAgent(server, { seen: Date.now() })
    return
  }
  if (t === "pong") {
    showAgent(server, { seen: Date.now() })
    return
  }

  if (t === "hello") {
    const install = typeof msg.install === "string" ? msg.install.slice(0, 80) : ""
    const version = typeof msg.version === "string" ? msg.version.slice(0, 80) : ""
    if (!install || !version) return
    conn.install = install
    conn.version = version
    conn.welcomed = true
    conn.updating = false

    const badWhy = msg.bad && typeof msg.bad === "object" && typeof (msg.bad as { why?: unknown }).why === "string"
      ? (msg.bad as { why: string }).why.slice(0, 300)
      : undefined
    showAgent(server, { connected: true, seen: Date.now(), version, why: badWhy })

    const runSet = new Set(Array.isArray(msg.running) ? msg.running.filter((x): x is string => typeof x === "string") : [])
    const doneSet = new Set(Array.isArray(msg.done) ? msg.done.filter((x): x is string => typeof x === "string") : [])
    const lostSet = new Set(Array.isArray(msg.lost) ? msg.lost.filter((x): x is string => typeof x === "string") : [])

    const want: string[] = []
    const forget: string[] = []
    for (const id of doneSet) {
      const p = pending.get(id)
      if (p && p.server === server && p.install === install) want.push(id)
      else forget.push(id)
    }

    sendFrame(conn, { t: "welcome", server, version: program().sha, want, forget })

    for (const [id, p] of [...pending]) {
      if (p.server !== server) continue
      if (p.install !== install) {
        resolvePending(id, { ok: false, out: "", err: "Connection closed: the agent restarted with a new install.", lost: true })
      } else if (runSet.has(id) || doneSet.has(id)) {
        // Still running or result about to stream via `want`.
      } else if (lostSet.has(id)) {
        resolvePending(id, { ok: false, out: "", err: "Connection closed while command was running.", lost: true })
      } else {
        // Unknown on the same install id: guaranteed never started.
        resolvePending(id, "never-started")
      }
    }

    notifyReady(server)
    return
  }

  if (!conn.welcomed) return

  if (t === "updating") {
    conn.updating = true
    return
  }

  if (t === "update.failed") {
    conn.updating = false
    const why = typeof msg.why === "string" ? msg.why.slice(0, 300) : "Agent update failed."
    showAgent(server, { why })
    notifyReady(server)
    return
  }

  if (t === "run.ack") {
    const { id, seq } = msg
    if (typeof id !== "string" || typeof seq !== "number") return
    const o = conn.outbound.get(id)
    if (!o) return
    o.inFlight.delete(seq)
    pumpOutbound(conn, o)
    if (o.sentAll && o.inFlight.size === 0) {
      conn.outbound.delete(id)
      const p = pending.get(id)
      if (p) p.ackedAll = true
    }
    return
  }

  if (t === "run.lost") {
    const { id } = msg
    if (typeof id === "string" && pending.get(id)?.server === server) {
      resolvePending(id, { ok: false, out: "", err: "Connection closed while command was running.", lost: true })
    }
    return
  }

  if (t === "res.start") {
    const { id, parts } = msg
    if (typeof id !== "string" || !VALID_ID.test(id) || typeof parts !== "number" || !Number.isInteger(parts) || parts < 1 || parts > 50_000) return
    conn.inbound.set(id, { parts, chunks: new Array(parts), got: 0 })
    return
  }

  if (t === "res.part") {
    const { id, seq, d } = msg
    if (typeof id !== "string" || typeof seq !== "number" || !Number.isInteger(seq) || typeof d !== "string") return
    const inc = conn.inbound.get(id)
    if (!inc || seq < 0 || seq >= inc.parts) return
    if (inc.chunks[seq] === undefined) {
      inc.chunks[seq] = d
      inc.got++
    }
    sendFrame(conn, { t: "res.ack", id, seq })
    if (inc.got === inc.parts) {
      conn.inbound.delete(id)
      try {
        const parsed = JSON.parse(Buffer.from(inc.chunks.join(""), "base64").toString("utf8")) as Partial<Ran>
        sendFrame(conn, { t: "res.done", id })
        const p = pending.get(id)
        if (p && p.server === server) {
          resolvePending(id, {
            ok: Boolean(parsed.ok),
            out: typeof parsed.out === "string" ? parsed.out : "",
            err: typeof parsed.err === "string" ? parsed.err : "",
          })
        }
      } catch {
        const p = pending.get(id)
        if (p && p.server === server) {
          resolvePending(id, { ok: false, out: "", err: "Connection closed: unreadable agent response.", lost: true })
        }
      }
    }
    return
  }
}

export function onClose(ws: ServerWebSocket<AgentSocketData>) {
  const { server } = ws.data
  const conn = conns.get(server)
  if (!conn || conn.ws !== ws) return
  conns.delete(server)
  showAgent(server, { connected: false })
  // Any outbound command whose final piece was never even sent could not have started on the agent.
  for (const o of conn.outbound.values()) {
    if (!o.sentAll) resolvePending(o.id, "never-started")
  }
}

// --- Install script ---

function installScript(org: string): string {
  if (!/^https?:\/\/[A-Za-z0-9.:\[\]-]+$/.test(org)) throw new Error("Invalid Ichor origin.")
  return `#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
  echo "Ichor agent refuses to run as root (uid 0)." >&2
  exit 1
fi

ORIGIN='${org}'
case "$ORIGIN" in
  https://*|http://127.0.0.1|http://127.0.0.1:*|http://localhost|http://localhost:*|http://\\[::1\\]|http://\\[::1\\]:*) ;;
  *) echo "Refusing non-TLS Ichor origin: $ORIGIN" >&2; exit 1 ;;
esac

BUN="$(command -v bun || true)"
if [ -z "$BUN" ]; then
  echo "Bun is required on PATH to install the Ichor agent." >&2
  exit 1
fi
BUN="$("$BUN" -e 'console.log(process.execPath)')"

umask 077
DIR="$HOME/.ichor/agent"
mkdir -p "$DIR/versions" "$DIR/journal" "$DIR/results" "$DIR/tmp"
chmod 700 "$DIR" "$DIR/versions" "$DIR/journal" "$DIR/results" "$DIR/tmp"

TMP="$DIR/tmp/program.$$.ts"
HDR="$DIR/tmp/program.$$.hdr"
trap 'rm -f "$TMP" "$HDR"' EXIT

curl -fsS --max-redirs 0 -D "$HDR" -o "$TMP" "$ORIGIN/agent/program"
HDR_SHA="$(tr -d '\\r' < "$HDR" | awk 'tolower($1)=="x-ichor-sha256:" {print $2; exit}')"
SHA="$("$BUN" -e 'const d = await Bun.file(process.argv[1]).bytes(); console.log(new Bun.CryptoHasher("sha256").update(d).digest("hex"))' "$TMP")"
if [ -n "$HDR_SHA" ] && [ "$HDR_SHA" != "$SHA" ]; then
  echo "Downloaded Ichor agent hash did not match." >&2
  exit 1
fi
chmod 600 "$TMP"
mv -f "$TMP" "$DIR/versions/$SHA.ts"

ICHOR_ORIGIN="$ORIGIN" "$BUN" "$DIR/versions/$SHA.ts" join
unset ICHOR_CODE || true

REAL_HOME="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)"
if [ -z "$REAL_HOME" ]; then
  REAL_HOME="$("$BUN" -e 'console.log(require("node:os").userInfo().homedir)' 2>/dev/null || true)"
fi

USE_SYSTEMD=0
if [ "\${ICHOR_AGENT_NO_SERVICE:-}" != "1" ] && [ -n "$REAL_HOME" ] && [ "$HOME" = "$REAL_HOME" ]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    USE_SYSTEMD=1
  fi
fi

if [ "$USE_SYSTEMD" -eq 1 ]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  UNIT="$UNIT_DIR/ichor-agent.service"
  cat > "$UNIT" <<EOF
[Unit]
Description=Ichor agent
After=network-online.target

[Service]
Type=simple
ExecStart=$BUN $DIR/versions/$SHA.ts keep
Restart=always
RestartSec=2
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  if systemctl --user is-active --quiet ichor-agent.service; then
    systemctl --user enable ichor-agent.service >/dev/null 2>&1 || true
  else
    systemctl --user enable --now ichor-agent.service >/dev/null 2>&1
  fi
  loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
else
  ALIVE=0
  if [ -f "$DIR/keep.pid" ]; then
    PID="$(cat "$DIR/keep.pid" 2>/dev/null || true)"
    if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
      ALIVE=1
    fi
  fi
  if [ "$ALIVE" -eq 0 ]; then
    rm -f "$DIR/keep.pid"
    if command -v setsid >/dev/null 2>&1; then
      nohup setsid "$BUN" "$DIR/versions/$SHA.ts" keep >>"$DIR/agent.log" 2>&1 </dev/null &
    else
      nohup "$BUN" "$DIR/versions/$SHA.ts" keep >>"$DIR/agent.log" 2>&1 </dev/null &
    fi
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      [ -f "$DIR/keep.pid" ] && kill -0 "$(cat "$DIR/keep.pid" 2>/dev/null || echo 0)" 2>/dev/null && break
      sleep 0.1
    done
  fi
fi
`
}

// --- HTTP & WebSocket routes under /agent/* ---

const slow = () => Response.json({ wrong: "Too many tries. Wait a minute." }, { status: 429, headers: { "retry-after": "60" } })

const recordJoin = db.transaction((codeHash: string, now: number, fromIp: string, host: string) => {
  const row = consumeCode.get(codeHash, now)
  if (!row) return undefined
  const key = token()
  const keyHash = sha(key)
  db.run("UPDATE joins SET revoked = ? WHERE server = ? AND revoked IS NULL", [now, row.server])
  db.run("INSERT INTO keys (server, hash, joined) VALUES (?, ?, ?) ON CONFLICT(server) DO UPDATE SET hash = excluded.hash, joined = excluded.joined", [row.server, keyHash, now])
  db.run("INSERT INTO joins (server, at, from_ip, host, via, revoked) VALUES (?, ?, ?, ?, ?, NULL)", [row.server, now, fromIp, host, row.via])
  return { server: row.server, key }
})

export async function route(
  r: Request,
  url: URL,
  peer: string,
  ip: string,
  upgrade: (data: AgentSocketData) => boolean,
  stopping: boolean,
): Promise<Response | undefined> {
  if (!https && !(isLoopback(peer) && isLoopback(ip))) {
    return Response.json({ wrong: "Ichor agent routes require HTTPS." }, { status: 403 })
  }

  const sub = url.pathname.slice("/agent/".length)

  if (sub === "install" && (r.method === "GET" || r.method === "HEAD")) {
    if (tooMany(`agent-install ${ip}`, 60)) return slow()
    const org = currentOrigin()
    if (!org) return Response.json({ wrong: "Ichor has no origin address set." }, { status: 503 })
    return new Response(r.method === "HEAD" ? null : installScript(org), {
      headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" },
    })
  }

  if (sub === "program" && (r.method === "GET" || r.method === "HEAD")) {
    if (tooMany(`agent-program ${ip}`, 120)) return slow()
    const p = program()
    return new Response(r.method === "HEAD" ? null : Buffer.from(p.bytes), {
      headers: {
        "content-type": "text/typescript; charset=utf-8",
        "x-ichor-sha256": p.sha,
        "etag": `"${p.sha}"`,
        "cache-control": "no-store",
      },
    })
  }

  if (sub === "join" && r.method === "POST") {
    if (stopping) return Response.json({ wrong: "Ichor is restarting." }, { status: 503, headers: { "retry-after": "2" } })
    if (tooMany(`agent-join ${ip}`, 20)) return slow()
    if (Number(r.headers.get("content-length") ?? 0) > 8_192) return Response.json({ wrong: "That is too much." }, { status: 413 })
    const raw = await r.text().catch(() => "")
    if (raw.length > 8_192) return Response.json({ wrong: "That is too much." }, { status: 413 })
    let body: { code?: unknown; host?: unknown }
    try { body = JSON.parse(raw) } catch { return Response.json({ wrong: "Send JSON." }, { status: 400 }) }
    const givenCode = typeof body?.code === "string" ? body.code.trim() : ""
    if (!givenCode || givenCode.length > 200) return Response.json({ wrong: "This join code is not valid or has expired." }, { status: 401 })
    const host = typeof body?.host === "string" ? body.host.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 120) : ""
    const now = Date.now()
    const joined = recordJoin(sha(givenCode), now, ip, host)
    if (!joined) return Response.json({ wrong: "This join code is not valid or has expired." }, { status: 401 })

    // A new join ends any old connection for the same server.
    const oldConn = conns.get(joined.server)
    if (oldConn) {
      conns.delete(joined.server)
      try { oldConn.ws.close(4003, "Replaced by a new join.") } catch {}
    }
    failServerPending(joined.server, "Connection closed: the agent key was replaced.")

    const existing = get("server", joined.server)
    if (!existing) {
      save("server", {
        id: joined.server,
        ssh: `${joined.server}.invalid`,
        on: true,
        agent: { joined: now, only: true },
      })
    } else {
      save("server", {
        ...existing,
        agent: { ...existing.agent, joined: now, connected: false, why: undefined },
      })
    }

    return Response.json({ server: joined.server, key: joined.key, version: program().sha })
  }

  if (sub === "me" && r.method === "GET") {
    const row = findKey(bearerToken(r))
    if (!row) {
      if (tooMany(`agent-auth ${ip}`, 20)) return slow()
      return Response.json({ wrong: "Invalid agent key." }, { status: 401 })
    }
    return Response.json({ server: row.server, version: program().sha })
  }

  if (sub === "live") {
    if (stopping) return new Response("Ichor is restarting.", { status: 503, headers: { "retry-after": "2" } })
    const row = findKey(bearerToken(r))
    if (!row) {
      if (tooMany(`agent-auth ${ip}`, 20)) return slow()
      return Response.json({ wrong: "Invalid agent key." }, { status: 401 })
    }
    const srv = get("server", row.server)
    if (srv?.rented && (srv.rented.state === "asleep" || srv.rented.state === "leaving")) {
      return new Response("This rented machine sleeps.", { status: 503, headers: { "retry-after": "5" } })
    }
    if (r.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("This is for the Ichor agent.", { status: 400 })
    }
    return upgrade({ kind: "agent", server: row.server, keyHash: row.hash, ip })
      ? undefined
      : new Response("Could not upgrade WebSocket.", { status: 400 })
  }

  return Response.json({ wrong: "Nothing here." }, { status: 404 })
}
