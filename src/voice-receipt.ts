/** Only positive evidence may release an uncertain sound turn. Keep fingerprints,
 * never a second copy of the prompt (which may contain a private answer). */
import { createHash } from "node:crypto"
import { get } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Project, Run } from "./types.ts"

export type VoiceReceipt = {
  run: Run
  title?: string
  fingerprints: string[]
}

export const uncertainTurns = new WeakMap<t3.SoundDeliveryUnknown, VoiceReceipt>()

const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex")
export const receipt = (run: Run, bodies: string[], title?: string): VoiceReceipt =>
  ({ run: {
    server: run.server, thread: run.thread, link: run.link, model: run.model, branch: run.branch,
    started: run.started, seen: run.seen, seenCount: run.seenCount, went: run.went,
  }, title, fingerprints: bodies.map(fingerprint) })

export async function arrived(p: Project, check: VoiceReceipt): Promise<Run | undefined> {
  const { run, title, fingerprints } = check
  const s = get("server", run.server)
  if (!s || !s.on || p.archived) return
  const candidates = title
    ? (await t3.listThreads(s, p))?.filter(t => t.title === title).map(t => t.threadId)
    : [run.thread]
  for (const thread of candidates ?? []) {
    const result = await t3.fetchMessages(s, thread, 20)
    if (!result.ok) continue
    const { messages, thread: shown } = result.data
    if (run.branch && shown.branch !== run.branch) continue
    if (run.seenCount !== undefined && (shown.runCount ?? 0) <= run.seenCount) continue
    const last = messages?.findLast(m => m.role === "user")
    if (!last || !fingerprints.includes(fingerprint(last.text))) continue
    return { ...run, thread, link: shown.link, branch: shown.branch ?? run.branch }
  }
}
