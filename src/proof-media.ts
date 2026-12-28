import type { Media } from "./types.ts"

/** Auto-generated proof command output files (`proof-*.txt` by `ichor`). Loaded on demand instead of at startup or in WebSocket `hello`. */
export function isProofMedia(m: Pick<Media, "by" | "type" | "name"> | Record<string, unknown>): boolean {
  return m.by === "ichor" && m.type === "text/plain" && typeof m.name === "string" && /^proof-[\w-]+\.txt$/.test(m.name)
}
