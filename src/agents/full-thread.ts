import type { FullThreadEntry, FullThreadPage, FullThreadTree } from "../full-thread.ts"
import { hideAsync } from "../secret.ts"
import { run } from "../servers.ts"
import type { Server } from "../types.ts"

let script: Promise<string> | undefined
const pending = new Map<string, Promise<unknown>>()
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:%-]{1,1024}$/.test(value)
const label = (value: unknown): value is string => typeof value === "string" && /^[a-z_]{1,48}$/.test(value)

/** Coalesce concurrent polls only. Every new read rechecks the delegation on the worker. */
async function snapshot(server: Server, project: string, root: string, query: Record<string, string>) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(project) || !root) return
  if (server.rented && (server.rented.state !== "awake" || server.rented.project !== project)) return
  const key = JSON.stringify([server.id, server.ssh, server.rented?.instance, server.agent?.joined, project, root, query])
  const existing = pending.get(key)
  if (existing) return existing
  if (pending.size >= 32) return
  const task = (async () => {
    script ??= Bun.file(new URL("./full-thread.py", import.meta.url)).text()
    const r = await run(server, "python3 -I -S -", { THREAD: root, PROJECT: project, ...query }, await script, 20_000)
    if (r.ok && !r.lost) return JSON.parse(r.out)
  })()
  pending.set(key, task)
  try { return await task }
  finally { pending.delete(key) }
}

const shorten = (value: string, limit: number) => value.length > limit ? value.slice(0, limit) + "…" : value

// Derive labels only after redaction. The command and output remain intact in the detail.
function toolTitle(kind: string, title: string, body: string) {
  if (kind === "dynamic_tool" && /^(?:[a-z0-9_]+__)?[a-z_]+$/.test(title) && title.includes("_")) {
    const name = title.split("__").at(-1)!.replaceAll("_", " ").trim()
    return name.charAt(0).toUpperCase() + name.slice(1) || "Tool"
  }
  if (kind !== "command_execution") return shorten(title, 128)
  const exit = title.match(/ · exit -?\d+$/)?.[0] ?? ""
  const line = body.slice(0, 2048).trimStart()
    .replace(/^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)\s+-[a-z]*c\s+["']?/, "")
    .replace(/^cd [^;&\n]+(?:&&|;)\s*/, "")
    .split(/[;|\n]|&&/, 1)[0]!.trim().replace(/['"]$/, "")
  const parts = line.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []
  const args = parts.slice(1).filter(x => !x.startsWith("-")).map(x => x.replace(/^['"]|['"]$/g, ""))
  let label = line ? "Running " + line : "Command"
  if (/^git status\b/.test(line)) label = "Checking repository status"
  else if (/^git diff\b/.test(line)) label = "Reviewing changes"
  else if (/^git log\b/.test(line)) label = "Reading commit history"
  else if (/^(?:bun|npm|pnpm|yarn|npx|deno|cargo|go|python3?|pytest|vitest|jest)\b.*\b(?:tests?|pytest|vitest|jest|unittest)\b|^(?:pytest|vitest|jest)\b/.test(line)) label = "Running tests"
  else if (/^(?:(?:bun x|npx|pnpm exec) )?tsc\b/.test(line)) label = "Checking TypeScript"
  else if (/^(?:rg|grep|git grep)\b/.test(line)) {
    const term = args[line.startsWith("git ") ? 1 : 0]
    label = term ? "Searching files for " + term : "Searching files"
  } else if (/^(?:cat|head|tail|sed|less|bat)\b/.test(line)) {
    const file = args.at(-1)
    label = file ? "Reading " + file : "Reading files"
  } else if (/^(?:ls|find|fd)\b/.test(line)) label = "Listing files"
  return shorten(label, 128 - exit.length) + exit
}

async function visibleEntry(item: FullThreadEntry, tools: boolean, preview = false): Promise<FullThreadEntry> {
  const { i, role, text, title, kind, status, child } = item
  if (!Number.isSafeInteger(i) || i < 0 || !label(kind) || !label(status)) throw Error()
  if (role !== "user" && role !== "assistant" && !(tools && role === "tool")) throw Error()
  if (typeof text !== "string" || (title !== undefined && typeof title !== "string")) throw Error()
  const at = typeof item.at === "string" ? Date.parse(item.at) : NaN
  const body = await hideAsync(text)
  return {
    i, role, kind, status, text: preview ? shorten(body, 320) : body,
    ...(title && { title: toolTitle(kind, await hideAsync(title), body) }),
    ...(kind === "subagent" && id(child) && { child }),
    ...(Number.isFinite(at) && { at }),
  }
}

/** Undefined is unavailable. Null means the requested child is outside this recorded thread. */
export async function readFullThread(
  server: Server, project: string, thread: string, tools: boolean, before?: number, child?: string,
): Promise<FullThreadPage | null | undefined> {
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) return
  if (child !== undefined && (!id(child) || child === thread)) return null
  try {
    const page = await snapshot(server, project, thread, {
      TREE: "0", CHILD: child ?? "", TOOLS: tools ? "1" : "0", BEFORE: String(before ?? Number.MAX_SAFE_INTEGER),
    }) as FullThreadPage & { missing?: boolean }
    if (page?.missing && child) return null
    if (!Array.isArray(page?.entries) || page.entries.length > 60 || typeof page.running !== "boolean") return
    const entries: FullThreadEntry[] = []
    for (const item of page.entries) {
      if (item.i <= (entries.at(-1)?.i ?? -1) || item.i >= (before ?? Number.MAX_SAFE_INTEGER)) return
      entries.push(await visibleEntry(item, tools))
    }
    if (page.before !== undefined && page.before !== entries[0]?.i) return
    return { entries, running: page.running, ...(page.before !== undefined && { before: page.before }) }
  } catch {
    return
  }
}

export async function readFullThreadTree(
  server: Server, project: string, root: string, activity: boolean,
): Promise<FullThreadTree | undefined> {
  try {
    const data = await snapshot(server, project, root, {
      TREE: "1", ACTIVITY: activity ? "1" : "0",
    }) as FullThreadTree
    if (data?.root !== root || typeof data.running !== "boolean" || !Array.isArray(data.descendants) || data.descendants.length > 128) return
    const tree: FullThreadTree = { root, running: data.running, descendants: [] }
    const seen = new Set([root])
    for (const { thread, parent, title, status, running } of data.descendants) {
      if (!id(thread) || !seen.has(parent) || seen.has(thread) || typeof title !== "string" ||
          !label(status) || typeof running !== "boolean") return
      seen.add(thread)
      tree.descendants.push({ thread, parent, title: shorten(await hideAsync(title), 128), status, running })
    }
    if (data.truncated) tree.truncated = true
    if (activity) {
      if (!Array.isArray(data.activity) || data.activity.length > seen.size * 3) return
      tree.activity = []
      for (const { thread, entry } of data.activity) {
        if (!seen.has(thread)) return
        tree.activity.push({ thread, entry: await visibleEntry(entry, true, true) })
      }
    }
    return tree
  } catch {
    return
  }
}
