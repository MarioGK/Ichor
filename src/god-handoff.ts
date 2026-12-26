import { forGods } from "./server-role.ts"
import { get, save } from "./store.ts"
import { listThreads, threadBranch } from "./t3.ts"
import type { Project, Server } from "./types.ts"

/** A native T3 handoff gives the conversation a new ID but keeps its Git branch.
 * Do not adopt a different conversation with the same title, or overwrite a newer turn. */
export async function adoptGodHandoff(s: Server, p: Project) {
  if (!forGods(s) || !s.on || p.archived || p.reading?.length) return
  for (const lane of ["god", "memberGod"] as const) {
    const old = p[lane]
    if (!old?.ended || old.server === s.id || !old.branch?.startsWith("ichor/god-")) continue
    for (const t of await listThreads(s, p) ?? []) {
      if (t.settled || !t.threadId.startsWith("thread:import:") || !t.title.startsWith("[GOD] ")) continue
      if (await threadBranch(s, t.threadId) !== old.branch) continue
      const cur = get("project", p.id)
      if (!cur || cur.archived || cur.reading?.length || cur[lane]?.thread !== old.thread || cur[lane]?.ended !== old.ended) break
      save("project", { ...cur, [lane]: { ...old, server: s.id, thread: t.threadId, link: t.link, seen: undefined, seenCount: undefined } })
      break
    }
  }
}
