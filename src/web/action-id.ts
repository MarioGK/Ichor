/** Unique 24-hex client ID for idempotent retries. Safe without HTTPS (same style as outbox.ts). */
export function makeActionId(at = Date.now()): string {
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  let rand = ""
  for (const b of bytes) rand += b.toString(16).padStart(2, "0")
  return at.toString(16).padStart(12, "0").slice(-12) + rand
}
