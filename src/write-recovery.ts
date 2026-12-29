import type { SdkError } from "@terrascale/sdk"

/** Repeating exactly the same request can repeatedly lose its last TCP segment.
 * Change only the framing on the next authorized send. A second reset of a
 * guarded replacement can use a single-operation transaction with the same CAS.
 * No extra attempts, no payload or document identifiers in the header. */
export type WriteRoute = "direct" | "padded" | "transaction" | "wide"
const padded = { "x-ichor-padding": "0".repeat(320) }
const wide = { "x-ichor-padding": "0".repeat(640) }
export const retryHeaders = (route: WriteRoute) =>
  route === "padded" ? padded : route === "wide" ? wide : undefined

export function writeRoute(resets: number, guardedReplacement: boolean): WriteRoute {
  if (!resets) return "direct"
  if (resets % 2) return "padded"
  return guardedReplacement && resets % 4 === 2 ? "transaction" : "wide"
}

type Transport = Pick<SdkError, "originHost" | "responseHeadersReceived" | "elapsedMs">
export function resetDetail(error: Transport, bytes: number, route?: WriteRoute) {
  const { originHost, elapsedMs, responseHeadersReceived } = error
  return {
    ...(route === undefined ? {} : { route }),
    documentBytes: bytes,
    host: originHost === "terrascale.tech" ? "terrascale.tech" : originHost ? "custom" : "unknown",
    headers: typeof responseHeadersReceived === "boolean" ? responseHeadersReceived : undefined,
    elapsedMs: typeof elapsedMs === "number" && Number.isFinite(elapsedMs) ? Math.max(0, Math.round(elapsedMs)) : undefined,
  }
}
