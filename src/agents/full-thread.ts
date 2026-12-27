import type { FullThreadEntry, FullThreadPage } from "../full-thread.ts"
import { hideAsync } from "../secret.ts"
import { run } from "../servers.ts"
import type { Server } from "../types.ts"

let script: Promise<string> | undefined

/** Read only on demand. A missing projection leaves the existing saved transcript available. */
export async function readFullThread(
  server: Server, project: string, thread: string, tools: boolean, before?: number,
): Promise<FullThreadPage | undefined> {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(project) || !thread) return
  if (server.rented && (server.rented.state !== "awake" || (server.rented.project && server.rented.project !== project))) return
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) return
  try {
    script ??= Bun.file(new URL("./full-thread.py", import.meta.url)).text()
    const r = await run(server, "python3 -I -S -", {
      THREAD: thread, PROJECT: project, TOOLS: tools ? "1" : "0", BEFORE: String(before ?? Number.MAX_SAFE_INTEGER),
    }, await script, 20_000)
    if (!r.ok || r.lost) return
    const page = JSON.parse(r.out)
    if (!Array.isArray(page?.entries) || page.entries.length > 60) return
    const entries: FullThreadEntry[] = []
    for (const item of page.entries) {
      const { i, role, text, title } = item
      if (!Number.isSafeInteger(i) || i <= (entries.at(-1)?.i ?? -1) || i >= (before ?? Number.MAX_SAFE_INTEGER)) return
      if (role !== "user" && role !== "assistant" && !(tools && role === "tool")) return
      if (typeof text !== "string" || (title !== undefined && typeof title !== "string")) return
      const at = typeof item.at === "string" ? Date.parse(item.at) : NaN
      entries.push({
        i, role, text: await hideAsync(text),
        ...(title && { title: await hideAsync(title) }),
        ...(Number.isFinite(at) && { at }),
      })
    }
    if (page.before !== undefined && page.before !== entries[0]?.i) return
    return { entries, ...(page.before !== undefined && { before: page.before }) }
  } catch {
    return
  }
}
