/** Threads of T3 Code, on any server, over its own command line. */
import { run } from "./servers.ts"
import { all } from "./store.ts"
import type { Project, Run, Server } from "./types.ts"

const folder = (p: Project) => `$HOME/ichor/projects/${p.id}`
const known = new Set<string>()

/** `claudeAgent/claude-opus-5-6:high` */
export function model(text: string) {
  const [path = "", effort] = text.split(":")
  const at = path.indexOf("/")
  return { provider: path.slice(0, at), name: path.slice(at + 1), effort }
}

/** The project is on the server, with the newest commits. */
async function ready(s: Server, p: Project) {
  const key = `${s.id} ${p.id}`
  const r = await run(s, `set -e; d="${folder(p)}"; [ -d "$d/.git" ] || git clone -q "$URL" "$d"; cd "$d"; git fetch -q --prune origin; ${known.has(key) ? "" : `t3 project add "$d" --title "$NAME" >/dev/null 2>&1 || true`}`, { URL: p.url, NAME: p.name }, "", 180_000)
  if (!r.ok) throw new Error(`${s.id} cannot get the repository: ${r.err}`)
  known.add(key)
}

export async function start(s: Server, p: Project, x: { title: string; message: string; model: string; base: string; branch: string }): Promise<Run> {
  await ready(s, p)
  const m = model(x.model)
  const r = await run(s, `cd "${folder(p)}"; set -- ; [ -z "$EFFORT" ] || set -- --option "effort=$EFFORT"; t3 thread start "${folder(p)}" - --title "$TITLE" --provider "$PROVIDER" --model "$MODEL" "$@" --worktree "$BASE" --branch "$BRANCH" --json`,
    { TITLE: x.title, PROVIDER: m.provider, MODEL: m.name, EFFORT: m.effort ?? "", BASE: x.base, BRANCH: x.branch }, x.message, 120_000)
  const id = read(r.out)?.threadId
  if (typeof id !== "string") throw new Error(`T3 Code on ${s.id} started nothing: ${r.err || r.out.slice(0, 300)}`)
  return { server: s.id, thread: id, link: "", model: x.model, branch: x.branch, started: Date.now() }
}

const at = (r: Run) => {
  const s = all("server").find(s => s.id === r.server)
  if (!s) throw new Error(`The server ${r.server} is gone.`)
  return s
}

export async function send(r: Run, text: string) {
  const x = await run(at(r), `t3 thread send "$ID" - --json`, { ID: r.thread }, text)
  if (!x.ok) throw new Error(`T3 Code on ${r.server} did not take the message: ${x.err}`)
}

export type Look = { state: "busy" | "done" | "failed" | "unknown"; text: string; link: string; why?: string }

export async function look(r: Run): Promise<Look> {
  const x = await run(at(r), `t3 thread show "$ID" --messages 1 --json`, { ID: r.thread }, "", 25_000)
  const d = read(x.out) as { thread?: { status: string; link: string }; messages?: { role: string; text: string }[]; error?: unknown } | undefined
  if (!d?.thread) return { state: "unknown", text: "", link: r.link, why: x.err }
  const last = d.messages?.at(-1)
  const text = last?.role === "assistant" ? last.text : ""
  const state = ["running", "starting", "queued", "preparing"].includes(d.thread.status) ? "busy" : d.thread.status === "completed" || d.thread.status === "idle" ? "done" : "failed"
  return { state, text, link: d.thread.link, why: state === "failed" ? (d.error ? JSON.stringify(d.error).slice(0, 300) : `The agent ended with "${d.thread.status}".`) : undefined }
}

/** Puts a finished thread out of the way in T3 Code. */
export const settle = (r: Run) => run(at(r), `t3 thread settle "$ID"`, { ID: r.thread }).catch(() => {})

function read(text: string): any {
  try { return JSON.parse(text) } catch {}
  const from = text.indexOf("{")
  try { return from < 0 ? undefined : JSON.parse(text.slice(from)) } catch { return undefined }
}

/** The last JSON object in an answer. */
export function answer<T>(text: string): T | undefined {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map(m => m[1] ?? "")
  for (const b of [...blocks.reverse(), text, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
    try { const v = JSON.parse(b); if (v && typeof v === "object") return v as T } catch {}
  }
}
