import type { Media } from "./types.ts"

export function isProofMedia(m: Pick<Media, "by" | "type" | "name"> | Record<string, unknown>): boolean {
  return m.by === "ichor" && m.type === "text/plain" && typeof m.name === "string" && /^proof-[\w-]+\.txt$/.test(m.name)
}
