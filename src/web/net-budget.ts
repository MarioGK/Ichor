/**
 * Pure network-budget helpers for Ichor's 3G, high-RTT, save-data, and unknown-mobile discipline.
 */

export type NetInfo = {
  saveData?: boolean
  effectiveType?: string
  downlink?: number
  rtt?: number
}

export type NetBudgetOptions = {
  mobile?: boolean
}

function readConnection(): NetInfo | undefined {
  if (typeof navigator === "undefined") return undefined
  return (navigator as Navigator & { connection?: NetInfo }).connection
}

function detectMobileViewport(): boolean {
  if (typeof window === "undefined") return false
  if (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches) {
    return true
  }
  return typeof window.innerWidth === "number" && window.innerWidth > 0 && window.innerWidth <= 600
}

/**
 * Returns `true` when the connection is constrained (saveData, slow-2g/2g/3g,
 * downlink < 2.5 Mbps, rtt > 250 ms), or when Network Information API is absent
 * (e.g. iOS Safari) on a mobile viewport.
 */
export function isConstrainedNetwork(conn?: NetInfo | null, opts?: NetBudgetOptions): boolean {
  const info = conn === undefined ? readConnection() : conn
  if (!info) {
    const mobile = opts?.mobile ?? detectMobileViewport()
    return mobile
  }
  if (info.saveData === true) return true
  const eff = info.effectiveType
  if (eff === "slow-2g" || eff === "2g" || eff === "3g") return true
  if (typeof info.downlink === "number" && info.downlink > 0 && info.downlink < 2.5) return true
  if (typeof info.rtt === "number" && info.rtt > 250) return true
  return false
}

/**
 * Returns `false` when offline, the document is hidden, or the network is constrained.
 * Gates background route prefetching and idle media chunk prefetching.
 */
export function shouldPrefetch(
  conn?: NetInfo | null,
  doc?: { hidden?: boolean } | null,
  opts?: NetBudgetOptions,
): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false
  const targetDoc = doc === undefined ? (typeof document !== "undefined" ? document : undefined) : doc
  if (targetDoc?.hidden) return false
  return !isConstrainedNetwork(conn, opts)
}

/**
 * Multiplier for lazy chunk timeouts and preview budgets:
 * `1` on fast links, `2.5` on 3G / high-RTT / saveData / low-downlink, `4` on 2G / slow-2g.
 */
export function slowNetworkScale(conn?: NetInfo | null): number {
  const info = conn === undefined ? readConnection() : conn
  if (!info) return 1
  const eff = info.effectiveType
  if (eff === "slow-2g" || eff === "2g") return 4
  if (
    eff === "3g"
    || info.saveData === true
    || (typeof info.rtt === "number" && info.rtt > 250)
    || (typeof info.downlink === "number" && info.downlink > 0 && info.downlink < 2.5)
  ) {
    return 2.5
  }
  return 1
}
