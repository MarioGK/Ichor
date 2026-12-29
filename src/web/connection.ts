import { adminConnected, adminDisconnected, receiveAdmin } from "./admin-socket.ts"
import { watchRepairAnswer } from "./repair-presence.ts"
import { isConstrainedNetwork, pingTimeoutMs, recordRtt, snapshotDeadlineMs } from "./rtt.ts"

/** A WebSocket upgrade alone says nothing about whether the workspace is current. */
export type Outage = { last?: number; status?: number; offline?: boolean }
type Hooks = {
  mark: () => string
  receive: (data: string, ready: () => void) => void
  ready: (socket: WebSocket) => void
  lost: () => void
  report: (outage: Outage) => void
}

export function connect(hooks: Hooks) {
  let current: WebSocket | undefined
  let stopPresence: (() => void) | undefined
  let last: number | undefined, started = 0, tries = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let ping: ReturnType<typeof setTimeout> | undefined
  let pingSentAt: number | undefined
  let outage: Outage | undefined
  let probe: AbortController | undefined
  let deferredProbe: ReturnType<typeof setTimeout> | undefined
  const locked = () => outage?.status === 401 || outage?.status === 403
  const offline = () => typeof navigator !== "undefined" && navigator.onLine === false

  // The gateway may take longer to answer than several socket retries. Keep one probe
  // for the outage and discard it when the page has received fresh data.
  async function diagnose() {
    if (probe || offline()) return
    const request = probe = new AbortController()
    const timeout = setTimeout(() => request.abort(), 12_000)
    try {
      const r = await fetch("/live", { cache: "no-store", signal: request.signal })
      if (probe !== request || !outage) return
      // An authenticated HTTP request without an upgrade normally gets 400.
      const wasLocked = locked()
      if (wasLocked && r.status >= 500) return
      outage = { last, status: r.status }
      if (locked()) {
        clearTimeout(retry)
        retry = undefined
        retire()
      } else if (wasLocked) retryNow()
      hooks.report(outage)
    } catch {
      if (probe === request && outage && !locked()) {
        outage = { last, offline: offline() }
        hooks.report(outage)
      }
    } finally {
      clearTimeout(timeout)
      if (probe === request) probe = undefined
    }
  }

  function retire() {
    const old = current
    if (old) adminDisconnected(old)
    current = undefined
    stopPresence?.()
    stopPresence = undefined
    clearTimeout(deadline)
    deadline = undefined
    clearTimeout(ping)
    ping = undefined
    pingSentAt = undefined
    try { old?.close() } catch {}
    if (old) hooks.lost()
  }

  function disconnect() {
    retire()
    outage = { ...outage, last, offline: offline() }
    // On first load wait for the session check, so the sign-in screen never flashes offline.
    if (last || outage.offline || outage.status) hooks.report(outage)
    // An upgraded socket can stay silent through the whole snapshot deadline.
    // Give slow links one brief chance to recover without another request, but
    // never depend on another disconnect to notice a gateway or access failure.
    if (outage.offline || probe || deferredProbe) return
    if (!last || !isConstrainedNetwork() || locked()) void diagnose()
    else deferredProbe = setTimeout(() => {
      deferredProbe = undefined
      if (outage && !locked()) void diagnose()
    }, 1_500)
  }

  function open() {
    clearTimeout(retry)
    retry = undefined
    started = Date.now()
    const socket = current = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live?since=${encodeURIComponent(hooks.mark())}`)
    const lost = () => {
      if (current !== socket) return
      disconnect()
      retry = setTimeout(open, Math.min(15_000, 400 * 2 ** tries++) * (0.8 + Math.random() * 0.4))
    }
    // Keep the deadline through the upgrade, then refresh it once open so slow 3G separates
    // TCP/TLS/WS handshake from the hello snapshot download.
    deadline = setTimeout(lost, snapshotDeadlineMs())
    socket.onopen = () => {
      if (current !== socket || !deadline) return
      clearTimeout(deadline)
      deadline = setTimeout(lost, snapshotDeadlineMs())
    }
    socket.onclose = lost
    socket.onmessage = e => {
      if (current !== socket) return
      if (pingSentAt !== undefined) {
        recordRtt(Date.now() - pingSentAt)
        pingSentAt = undefined
      }
      clearTimeout(ping)
      ping = undefined
      try {
        if (receiveAdmin(socket, e.data)) return
        hooks.receive(e.data, () => {
          clearTimeout(deadline)
          deadline = undefined
          tries = 0
          outage = undefined
          clearTimeout(deferredProbe)
          deferredProbe = undefined
          probe?.abort()
          probe = undefined
          adminConnected(socket)
          hooks.ready(socket)
          stopPresence?.()
          stopPresence = watchRepairAnswer(socket)
        })
        if (!deadline) last = Date.now()
      } catch (error) {
        console.error("Ichor sent something the page cannot read", error)
        lost()
      }
    }
  }

  function retryNow() {
    if (locked() || (current && !deadline)) return
    if (current) disconnect()
    tries = 0
    open()
  }
  function ask(ms: number) {
    if (ping || deadline || current?.readyState !== 1) return
    const socket = current
    pingSentAt = Date.now()
    ping = setTimeout(() => {
      if (current !== socket) return
      pingSentAt = undefined
      disconnect()
      open()
    }, ms)
    try { socket.send("?") } catch { pingSentAt = undefined; disconnect(); open() }
  }
  function wake() {
    if (document.hidden) return
    if (locked()) { void diagnose(); return }
    if (retry || (deadline && Date.now() - started > 1_000)) retryNow()
    else ask(pingTimeoutMs())
  }
  addEventListener("offline", () => {
    if (locked()) return
    clearTimeout(deferredProbe)
    deferredProbe = undefined
    probe?.abort()
    probe = undefined
    disconnect()
    clearTimeout(retry)
    retry = setTimeout(open, 30_000)
  })
  addEventListener("online", wake)
  document.addEventListener("visibilitychange", wake)
  addEventListener("pageshow", wake)
  const timer = setInterval(() => { if (typeof document !== "undefined" && !document.hidden) ask(Math.max(5_000, pingTimeoutMs())) }, 25_000)
  if (typeof timer === "object") timer.unref?.()
  open()
  return retryNow
}
