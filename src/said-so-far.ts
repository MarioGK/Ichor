/** What an agent has said until now, the newest last, for whoever goes on in its place. Nothing when it cannot be read. */
import { all } from "./store.ts"
import { fetchMessages } from "./t3.ts"
import type { Run } from "./types.ts"

export async function saidSoFar(r: Run, most = 3_000): Promise<string> {
  const s = all("server").find(s => s.id === r.server)
  const got = s && await fetchMessages(s, r.thread, 20).catch(() => undefined)
  if (!got?.ok) return ""
  return (got.data.messages ?? []).filter(m => m.role === "assistant" && m.text.trim()).map(m => m.text.trim()).join("\n").slice(-most)
}
