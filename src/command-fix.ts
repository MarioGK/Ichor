/**
 * The plan names the commands that prove a quest, and sometimes one is wrong itself: it misses a step, such as building what it needs.
 * Whoever repairs then names the right one, and it is run at once. Before, the whole quest was planned anew for it: 25 December 2026, a
 * quest had the right command after 67 seconds and lost more than 15 minutes. Pure: what was said, and what it changes.
 */
import type { Proof, Prove, Task } from "./types.ts"

export type CommandFix = { was: string; use: string; why: string; files?: string[] }

const one = (s: unknown, max: number) => typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : ""
/** What says yes to everything proves nothing. */
const EMPTY = /^(?:true|:|exit(?: 0)?|echo\b[^;&|]*|printf\b[^;&|]*)$|(?:\|\||;)\s*(?:true|:|exit 0)\s*\)?$/

/** Reads "commands" of an answer. Only a command that failed just now can be changed. */
export function readCommandFixes(raw: unknown, failed: readonly string[]): CommandFix[] {
  const out: CommandFix[] = []
  for (const x of Array.isArray(raw) ? raw.slice(0, 5) : []) {
    const said = one(x?.was, 2_000), use = typeof x?.use === "string" ? x.use.trim().slice(0, 2_000) : ""
    const was = failed.find(f => one(f, 2_000) === said) ?? (failed.length === 1 ? failed[0] : undefined)
    if (!was || !use || use === was || EMPTY.test(use) || out.some(o => o.was === was)) continue
    out.push({ was, use, why: one(x.why, 300) })
  }
  return out
}

const swap = (w: Prove, fixes: readonly CommandFix[]): Prove => {
  const f = w.run ? fixes.find(f => f.was === w.run) : undefined
  return f ? { ...w, run: f.use, ...(w.why && f.why && { why: f.why }), ...(f.files && { before: true, files: f.files }) } : w
}

/** The same task with the right commands. What the wrong ones said is forgotten. Nothing when it names none of them. */
export function withCommands<T extends Pick<Task, "prove" | "proofs">>(t: T, fixes: readonly CommandFix[]): T | undefined {
  const hit = (w: Prove) => fixes.some(f => f.was === w.run)
  if (!t.prove?.some(hit) && !t.proofs?.some(p => hit(p.what))) return
  return { ...t, prove: t.prove?.map(w => swap(w, fixes)), proofs: t.proofs?.map((p): Proof => hit(p.what) ? { id: p.id, ...(p.n !== undefined && { n: p.n }), what: swap(p.what, fixes), state: "waits" } : p) }
}

/** What the Angel reads, so that it looks at exactly this. */
export const fixLine = (f: CommandFix) => `The command of the plan was changed from \`${f.was}\` to \`${f.use}\`${f.why ? `: ${f.why}` : "."}`
