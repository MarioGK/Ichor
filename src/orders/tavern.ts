/** Orders of the page: tavern. */
import type { Orders } from "../orders.ts"
import { speak } from "../leaders.ts"
import { no, text, workspace } from "../asked.ts"

const CLIENT_ID = /^[A-Za-z0-9]{16,40}$/
const DEDUPE_LIMIT = 2_000
const DEDUPE_TTL_MS = 30 * 60_000
const seen = new Map<string, number>()

function checkClientId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string" || !CLIENT_ID.test(raw)) throw new Error("Invalid clientId.")
  return raw
}

function seenRecently(key: string, now = Date.now()): boolean {
  const at = seen.get(key)
  if (at === undefined) return false
  if (now - at > DEDUPE_TTL_MS) {
    seen.delete(key)
    return false
  }
  return true
}

function remember(key: string, now = Date.now()): void {
  if (seen.has(key)) seen.delete(key)
  seen.set(key, now)
  if (seen.size <= DEDUPE_LIMIT) return
  for (const [k, at] of seen) {
    if (now - at > DEDUPE_TTL_MS || seen.size > DEDUPE_LIMIT) seen.delete(k)
    else break
  }
}

export const orders = {
  tavern(x, me) {
    const p = workspace(x.project)
    if (p.archived) no("This workspace is archived. Bring it back first.")
    const clientId = checkClientId(x.clientId)
    const dedupeKey = clientId ? `${me.id}\0${p.id}\0${clientId}` : undefined
    if (dedupeKey && seenRecently(dedupeKey)) return
    speak(p.id, { from: me.id, kind: "you", text: text(x.text, 2_000) })
    if (dedupeKey) remember(dedupeKey)
  },
} satisfies Orders
