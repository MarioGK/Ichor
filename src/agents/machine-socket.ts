/** WebSocket handlers (onOpen, onMessage, onClose) for connected machine agents. */
import type { ServerWebSocket } from "bun"
import { downloadRetry, refreshIdleRental } from "./machine-refresh.ts"
import { machineMetrics } from "./machine-metrics.ts"
import { firecrawlEnabled } from "../god/firecrawl.ts"
import { research } from "./research.ts"
import type { Ran } from "../servers.ts"
import {
  conns,
  failServerPending,
  keysTable,
  notifyReady,
  pending,
  program,
  pumpOutbound,
  resolvePending,
  sendFrame,
  setupAttempts,
  showAgent,
  VALID_ID,
  watchRental,
  type AgentSocketData,
} from "./machine-state.ts"

export function onOpen(ws: ServerWebSocket<AgentSocketData>) {
  const { server, keyHash, ip } = ws.data
  const row = keysTable.get(server)
  if (!row || row.hash !== keyHash) {
    try { ws.close(4003, "Key revoked.") } catch {}
    return
  }
  const old = conns.get(server)
  if (old) {
    conns.delete(server)
    try { old.ws.close(4000, "Replaced by a new connection.") } catch {}
    for (const o of old.outbound.values()) {
      if (!o.sentAll) resolvePending(o.id, "never-started")
    }
    old.outbound.clear()
    old.inbound.clear()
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
  const row = keysTable.get(server)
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
    if (!conn.welcomed || msg.at !== conn.lastPing) return
    const seen = Date.now()
    const metrics = machineMetrics(msg.metrics, conn.lastPing, seen)
    showAgent(server, { seen, metrics })
    refreshIdleRental(conn, metrics)
    return
  }

  if (t === "hello") {
    const install = typeof msg.install === "string" ? msg.install.slice(0, 80) : ""
    const version = typeof msg.version === "string" ? msg.version.slice(0, 80) : ""
    if (!install || !version) return
    conn.install = install
    conn.version = version
    conn.welcomed = true
    setupAttempts.del(server)
    // The old agent may already be draining and will not announce its update
    // a second time. Close dispatch before waking any command waiters.
    const target = program().sha
    const quarantined = msg.bad && typeof msg.bad === "object" && (msg.bad as { sha?: unknown }).sha === target
    conn.updating = msg.updating === true || (/^[a-f0-9]{64}$/.test(version) && version !== target && !quarantined)

    const badWhy = msg.bad && typeof msg.bad === "object" && typeof (msg.bad as { why?: unknown }).why === "string"
      ? (msg.bad as { why: string }).why.slice(0, 300)
      : undefined
    downloadRetry(conn, target, quarantined ? badWhy : undefined)
    showAgent(server, { connected: true, seen: Date.now(), version, why: badWhy, metrics: undefined })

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

    sendFrame(conn, { t: "welcome", server, version: target, want, forget, rental: watchRental(server), research: firecrawlEnabled() })

    for (const [id, p] of [...pending]) {
      if (p.server !== server) continue
      if (p.install !== install) {
        resolvePending(id, { ok: false, out: "", err: "Connection closed: the agent restarted with a new install.", lost: true })
      } else if (runSet.has(id) || doneSet.has(id)) {
        // Still running or result about to stream via `want`.
      } else if (lostSet.has(id)) {
        resolvePending(id, { ok: false, out: "", err: "Connection closed while command was running.", lost: true })
      } else if (p.sentAll) {
        // A missing journal entry cannot rule out execution after a complete send.
        resolvePending(id, { ok: false, out: "", err: "Connection closed without a command record.", lost: true })
      } else {
        // Only an incomplete request proves that this command could not start.
        resolvePending(id, "never-started")
      }
    }

    if (!conn.updating) notifyReady(server)
    return
  }

  if (!conn.welcomed) return

  if (t === "research") {
    void research(conn, msg)
    return
  }

  if (t === "updating") {
    conn.updating = true
    return
  }

  if (t === "update.failed") {
    conn.updating = false
    const why = typeof msg.why === "string" ? msg.why.slice(0, 300) : "Agent update failed."
    downloadRetry(conn, msg.sha, why)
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
      const raw = inc.chunks.join("")
      inc.chunks.length = 0
      try {
        const parsed = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as Partial<Ran>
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
        sendFrame(conn, { t: "res.done", id })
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
  conn.outbound.clear()
  conn.inbound.clear()
}
