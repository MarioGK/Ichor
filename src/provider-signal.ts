export type ProviderSignal = {
  kind: "progress" | "quota" | "stalled" | "unknown"
  at: number
  runCount: number
  reason?: string
  retryAt?: number
  repeats?: number
}

let script: Promise<string> | undefined
export const providerScript = () => script ??= Bun.file(import.meta.dir + "/provider-signal.py").text()

/** Rebuild even a worker-produced observation from an allowlist. Never forward provider diagnostics. */
export function providerSignal(value: unknown, runs?: number): ProviderSignal | undefined {
  if (!value || typeof value !== "object" || !runs) return
  const { kind, at, runCount, reason, retryAt, repeats } = value as ProviderSignal
  if (runCount !== runs || !Number.isSafeInteger(at) || at <= 0) return
  if (kind !== "progress" && kind !== "quota" && kind !== "stalled" && kind !== "unknown") return
  const signal: ProviderSignal = { kind, at, runCount }
  if (reason === "HTTP 429" || reason === "Provider quota" || reason === "Provider retry") signal.reason = reason
  if (retryAt && Number.isSafeInteger(retryAt) && retryAt > at) signal.retryAt = retryAt
  if (repeats && Number.isSafeInteger(repeats) && repeats > 0) signal.repeats = repeats
  if (kind === "stalled" && (!signal.retryAt || signal.retryAt - at < 1_799_000 || (signal.repeats ?? 0) < 2)) return
  return signal
}
