/** Older agents only check the offered program at welcome. A failed download
 * can otherwise leave a healthy socket on an old release indefinitely. */
import type { MachineMetrics } from "./machine-metrics.ts"
import { pending, PING_MS, watchRental, type Conn } from "./machine-state.ts"
import { researching } from "./research.ts"

export function downloadRetry(conn: Conn, sha: unknown, why: string | undefined) {
  // Preserve the agent's ten-minute quarantine. A failed boot/rollback is
  // different: never schedule a reconnect to retry a broken executable.
  const download = why === "Downloaded agent hash did not match expected version." ||
    why === "Could not download agent update from Ichor." || /^Ichor refused agent download \(HTTP 5\d\d\)\.$/.test(why ?? "")
  conn.retryUpdateAt = download && typeof sha === "string" && /^[a-f0-9]{64}$/.test(sha) &&
    sha !== conn.version ? Date.now() + 10 * 60_000 : undefined
}

export function refreshIdleRental(conn: Conn, metrics: MachineMetrics | undefined) {
  if (!conn.retryUpdateAt || conn.lastPing < conn.retryUpdateAt || conn.updating ||
      !metrics?.supervised || metrics.roundTripMs > PING_MS || metrics.running || metrics.receiving || metrics.sending ||
      conn.inbound.size || conn.outbound.size || researching(conn) || !watchRental(conn.server)) return
  for (const command of pending.values()) if (command.server === conn.server) return

  // Close dispatch before starting the normal reconnect. The agent still
  // checks its own quarantine and verifies the download against the new offer.
  conn.updating = true
  try { conn.ws.close(1001, "Refresh agent download.") }
  catch { conn.updating = false }
}
