/** Health reports are diagnostic only. A worker cannot use them to claim capacity or release work. */
export type MachineMetrics = {
  at: number
  roundTripMs: number
  uptimeMs: number
  rssBytes: number
  freeBytes: number
  totalBytes: number
  supervised: boolean
  running: number
  receiving: number
  sending: number
  completed: number
  timeouts: number
  reconnects: number
  restarts: number
  loopLagMs: number
}

export function machineMetrics(raw: unknown, sent: number, at: number): MachineMetrics | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Number.isSafeInteger(sent) || sent > at) return
  const { uptimeMs, rssBytes, freeBytes, totalBytes, supervised, running, receiving, sending, completed, timeouts, reconnects, restarts, loopLagMs } = raw as MachineMetrics
  const values = [uptimeMs, rssBytes, freeBytes, totalBytes, running, receiving, sending, completed, timeouts, reconnects, restarts, loopLagMs]
  if (typeof supervised !== "boolean" || !totalBytes || freeBytes > totalBytes) return
  if (!values.every(v => Number.isSafeInteger(v) && v >= 0) || !rssBytes || timeouts > completed) return
  return { at, roundTripMs: at - sent, uptimeMs, rssBytes, freeBytes, totalBytes, supervised, running, receiving, sending, completed, timeouts, reconnects, restarts, loopLagMs }
}
