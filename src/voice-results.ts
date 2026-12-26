/** Only reuse final proxy answers when the uploaded WAV contains the same speech.
 * A take id locates candidates, never authorizes text supplied by the page. */
import { createHash } from "node:crypto"
import { joinParts } from "./seam.ts"
import { hide } from "./secret.ts"
import { encodeWav } from "./wav.ts"

type Piece = { start: number; length: number; digest: string; text: string }
const results = new Map<string, { at: number; pieces: Map<number, Piece> }>()
const key = (by: string, project: string | undefined, take: string) => JSON.stringify([by, project, take])
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

export function rememberPiece(by: string, project: string | undefined, take: string, n: number, start: number, bytes: Uint8Array, text: string) {
  if (!Number.isSafeInteger(start) || start < 0 || bytes.length % 2) return
  const at = Date.now()
  for (const [id, entry] of results) if (at - entry.at > 30 * 60_000) results.delete(id)
  const id = key(by, project, take)
  const pieces = results.get(id)?.pieces ?? new Map<number, Piece>()
  pieces.set(n, { start, length: (bytes.length - 44) / 2, digest: digest(bytes), text })
  // Evict an unusually large take as a whole. The stored file can always be transcribed again.
  let chars = 0
  for (const piece of pieces.values()) chars += piece.text.length
  if (chars > 500_000) { results.delete(id); return }
  results.set(id, { at, pieces })
  if (results.size > 64) results.delete(results.keys().next().value!)
}

export function recordingWords(by: string, project: string | undefined, take: string, bytes: Uint8Array): string | undefined {
  const entry = results.get(key(by, project, take))
  if (!entry || Date.now() - entry.at > 30 * 60_000 || bytes.length < 44 || bytes.length % 2 || bytes.byteOffset % 2) return
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset + 44, (bytes.length - 44) / 2)
  // Only the recorder's canonical 16 kHz WAV. The cutter can leave quiet gaps and pad the last frame.
  if (digest(encodeWav(pcm)) !== digest(bytes)) return
  const parts = []
  let end = 0
  const quiet = (to: number) => {
    for (let i = end; i < to; i++) if (Math.abs(pcm[i]!) >= 256) return false
    return true
  }
  for (let n = 0; n < entry.pieces.size; n++) {
    const p = entry.pieces.get(n)
    if (!p || !p.text || p.start >= pcm.length || p.start + p.length <= end || !quiet(p.start)) return
    const samples = new Int16Array(p.length)
    samples.set(pcm.subarray(p.start, p.start + p.length))
    if (digest(encodeWav(samples)) !== p.digest) return
    parts.push({ text: p.text, overlapped: p.start < end })
    end = p.start + p.length
  }
  if (quiet(pcm.length)) return hide(joinParts(parts)).trim() || undefined
}
