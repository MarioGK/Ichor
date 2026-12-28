/** Public API, command execution, heartbeat loop, and HTTP/WS routes under /agent/* for machine agents. */
import { https, sha, token, tooMany } from "../auth.ts"
import { byAgent, type Ran } from "../servers.ts"
import { all, get, save, show } from "../store.ts"
import type { Server } from "../types.ts"
import { installScript } from "./machine-install.ts"
import {
  bearerToken,
  CHUNK,
  CODE_TTL_MS,
  codesTable,
  conns,
  currentOrigin,
  DEAD_MS,
  failServerPending,
  findKey,
  isLoopback,
  joinsTable,
  keysTable,
  pending,
  PING_MS,
  program,
  pumpOutbound,
  recordJoin,
  resolvePending,
  sendFrame,
  SERVER_NAME,
  showAgent,
  waitForReady,
  watchRental,
  type AgentJoinEntry,
  type AgentSocketData,
  type AgentVia,
  type Conn,
  type OutboundCmd,
  type Outcome,
} from "./machine-state.ts"

// --- Public API (for orders, elastic.ts, servers.ts, main.ts) ---

/** Creates a one-time join code (valid 10 minutes, bound to one server name). */
export function code(server: string, via: AgentVia = "owner", ttlMs = CODE_TTL_MS): { server: string; code: string; line: string; until: number } {
  if (!SERVER_NAME.test(server)) throw new Error("A server needs a short name: small letters, digits and -.")
  const org = currentOrigin()
  if (!org) throw new Error("Ichor has no origin address set (ICHOR_ORIGIN).")
  const raw = token()
  const now = Date.now()
  const until = now + ttlMs
  codesTable.delWhere(c => c.until <= now)
  const hash = sha(raw)
  codesTable.set(hash, { hash, server, via, made: now, until, ...(via === "automatic" && { ssh: get("server", server)?.ssh }) })
  const line = `curl -fsS ${org}/agent/install | ICHOR_CODE=${raw} bash`
  return { server, code: raw, line, until }
}

/** Takes a server's agent key back and closes its socket at once with code 4003. */
export function revoke(server: string): void {
  const now = Date.now()
  keysTable.del(server)
  codesTable.delWhere(c => c.server === server)
  for (const [id, j] of joinsTable.entries()) {
    if (j.server === server && j.revoked == null) joinsTable.set(id, { ...j, revoked: now })
  }
  const conn = conns.get(server)
  if (conn) {
    conns.delete(server)
    try { conn.ws.close(4003, "Key revoked.") } catch {}
  }
  failServerPending(server, "Connection closed: the agent key was revoked.")
  const s = get("server", server)
  if (s && !s.rented) {
    save("server", { ...s, agent: { joined: 0, revoked: true, ...(s.agent?.only && { only: true }) } })
  } else if (s?.agent) {
    const { agent: _, ...rest } = s
    save("server", rest)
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
  return joinsTable.all()
    .sort((a, b) => b.at - a.at || b.id - a.id)
    .map(r => ({
      server: r.server,
      at: r.at,
      from: r.from_ip,
      host: r.host,
      via: r.via,
      ...(r.revoked != null && { revoked: r.revoked }),
    }))
}

/** Clears stale in-memory connected flags after an Ichor restart. */
export function onStart() {
  // Older versions removed the whole agent field on revocation. Respect those decisions too.
  const revoked = new Set(joinsTable.all().filter(j => j.revoked != null).map(j => j.server))
  for (const s of all("server")) {
    if (!s.agent && !s.rented && revoked.has(s.id) && !keysTable.has(s.id)) {
      show("server", { ...s, agent: { joined: 0, revoked: true } })
    }
    if (s.agent?.connected) show("server", { ...s, agent: { ...s.agent, connected: false } })
  }
}

const pingInterval = setInterval(() => {
  const now = Date.now()
  for (const conn of [...conns.values()]) {
    if (now - conn.lastRecv > DEAD_MS) {
      // Not close(): on a silent line it waits for an answer that never comes. onClose runs at once.
      try { conn.ws.terminate() } catch {}
      continue
    }
    if (now - conn.lastPing >= PING_MS) {
      conn.lastPing = now
      sendFrame(conn, { t: "ping", at: now, rental: watchRental(conn.server) })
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
      // Removing the transfer above makes a late ACK unable to send its final frame.
      resolvePending(id, { ok: false, out: "", err: "The agent timed out before answering.",
        ...(out.sentAll ? { lost: true } : { notStarted: true as const }) })
    }, ms + 30_000)

    pending.set(id, { id, server: conn.server, install: conn.install, sentAll: false, timer, resolve })
    conn.outbound.set(id, out)
    sendFrame(conn, { t: "run.start", id, ms, parts })
    pumpOutbound(conn, out)
  })
}

/**
 * Runs a command on the server's connected agent. Returns `undefined` when no agent should handle it
 * (so `servers.ts` falls back to today's way, or returns the agent-only error).
 */
export async function runOnAgent(server: Server, script: string, env: Record<string, string>, input: string, ms: number, recheck?: () => void): Promise<Ran | undefined> {
  let conn = conns.get(server.id)
  if (conn?.welcomed && conn.updating) {
    if (!server.agent?.only) return undefined
    conn = await waitForReady(server.id, Math.min(ms, 15_000))
    recheck?.()
    if (!conn) return { ok: false, out: "", err: "The Ichor agent there is not connected.", notStarted: true }
  }
  if (!conn?.welcomed) return undefined

  const first = await sendOnce(conn, script, env, input, ms)
  if (first !== "never-started") return first

  // Guaranteed never started on the agent: non-agent-only falls back to today's way; agent-only retries once if connected.
  if (!server.agent?.only) return undefined
  const retryConn = conns.get(server.id)
  if (!retryConn?.welcomed || retryConn.updating) {
    return { ok: false, out: "", err: "The Ichor agent there is not connected.", notStarted: true }
  }
  recheck?.()
  const second = await sendOnce(retryConn, script, env, input, ms)
  if (second === "never-started") {
    return { ok: false, out: "", err: "Connection closed before the agent started the command.", notStarted: true }
  }
  return second
}
byAgent.run = runOnAgent

// --- HTTP & WebSocket routes under /agent/* ---

const slow = () => Response.json({ wrong: "Too many tries. Wait a minute." }, { status: 429, headers: { "retry-after": "60" } })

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
        agent: { ...existing.agent, joined: now, connected: false, revoked: undefined, why: undefined },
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
      return new Response("Invalid agent key.", { status: 401 })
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
