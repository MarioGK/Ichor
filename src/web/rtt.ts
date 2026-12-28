/** Pure EWMA round-trip time (RTT) tracker and adaptive network budgets for the browser. */

export type NetworkInfo = {
  rtt?: number
  effectiveType?: string
  downlink?: number
  saveData?: boolean
}

const DEFAULT_RTT_MS = 120
const ALPHA = 0.25
const MIN_RTT_MS = 5
const MAX_RTT_MS = 15_000

const FAST_CHUNK_BYTES = 2 * 1024 * 1024
const SLOW_CHUNK_BYTES = 256 * 1024

let ewma: number | undefined

function connection(): NetworkInfo | undefined {
  if (typeof navigator === "undefined") return undefined
  return (navigator as Navigator & { connection?: NetworkInfo }).connection
}

function clampRtt(ms: number): number {
  return Math.min(MAX_RTT_MS, Math.max(MIN_RTT_MS, ms))
}

/** Records a measured round-trip time sample in milliseconds into the EWMA estimate. */
export function recordRtt(ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return
  const sample = clampRtt(ms)
  ewma = ewma === undefined ? sample : ewma * (1 - ALPHA) + sample * ALPHA
}

/** Current RTT estimate in milliseconds, seeded by `navigator.connection.rtt` when available. */
export function currentRttMs(): number {
  if (ewma !== undefined) return Math.round(ewma)
  const hint = connection()?.rtt
  if (typeof hint === "number" && Number.isFinite(hint) && hint > 0) {
    return Math.round(clampRtt(hint))
  }
  return DEFAULT_RTT_MS
}

/** True on high-RTT, cellular 2G/3G, low-downlink, or data-saver links. */
export function isConstrainedNetwork(): boolean {
  if (currentRttMs() >= 250) return true
  const conn = connection()
  if (!conn) return false
  if (conn.saveData) return true
  if (conn.effectiveType === "3g" || conn.effectiveType === "2g" || conn.effectiveType === "slow-2g") return true
  if (typeof conn.downlink === "number" && Number.isFinite(conn.downlink) && conn.downlink > 0 && conn.downlink < 2.5) return true
  return false
}

/** Adaptive wait for WebSocket wake/keepalive pings. Never drops healthy high-ping sockets at 600 ms. */
export function pingTimeoutMs(): number {
  return Math.round(Math.min(10_000, Math.max(2_500, currentRttMs() * 3.5)))
}

/** Adaptive deadline for initial WebSocket handshake or snapshot (`hello`) download. */
export function snapshotDeadlineMs(): number {
  return Math.round(Math.min(45_000, Math.max(15_000, currentRttMs() * 20)))
}

/** Adaptive timeout for acknowledged WebSocket `change()` calls. */
export function changeTimeoutMs(baseMs = 8_000): number {
  return Math.max(baseMs, Math.min(30_000, Math.round(currentRttMs() * 12)))
}

/** Adaptive timeout for HTTP `fetch()` calls. */
export function fetchTimeoutMs(baseMs = 15_000): number {
  return Math.max(baseMs, Math.min(60_000, Math.round(currentRttMs() * 15)))
}

/** Upload chunk size: 256 KiB on constrained/high-RTT links, 2 MiB on fast links. */
export function uploadChunkBytes(): number {
  return isConstrainedNetwork() ? SLOW_CHUNK_BYTES : FAST_CHUNK_BYTES
}

/** Clears recorded EWMA state (for tests). */
export function resetRttForTest(): void {
  ewma = undefined
}
