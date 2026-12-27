/**
 * The plan names the commands that prove a quest, and sometimes one is wrong itself: it misses a step, such as building what it needs.
 * Whoever repairs then names the right one, and it is run at once. Before, the whole quest was planned anew for it: 25 December 2026, a
 * quest had the right command after 67 seconds and lost more than 15 minutes. Pure: what was said, and what it changes.
 */
import { PROOF_COMMAND_MAX, tooLongCommand } from "./proof-command.ts"
import { proveKey } from "./proof-scope.ts"
import type { Proof, Prove, Quest, Task } from "./types.ts"

export type CommandFix = { was: string; use: string; why: string; files?: string[] }

const one = (s: unknown, max: number) => typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, max) : ""
/** What says yes to everything proves nothing. */
const EMPTY = /^(?:true|:|exit(?: 0)?|echo\b[^;&|]*|printf\b[^;&|]*)$|(?:\|\||;)\s*(?:true|:|exit 0)\s*\)?$/

/** Reads "commands" of an answer. Only a command that failed just now can be changed. */
export function readCommandFixes(raw: unknown, failed: readonly (string | Prove)[]): CommandFix[] {
  const out: CommandFix[] = []
  const checks: Prove[] = failed.map(f => typeof f === "string" ? { run: f } : f)
  for (const x of Array.isArray(raw) ? raw.slice(0, 5) : []) {
    if (tooLongCommand(x?.was) || tooLongCommand(x?.use)) continue
    const said = one(x?.was, PROOF_COMMAND_MAX), use = typeof x?.use === "string" ? x.use.trim() : ""
    const named = checks.find(f => !tooLongCommand(f.run) && one(f.run, PROOF_COMMAND_MAX) === said)
    const was = named?.run ?? (checks.length === 1 ? checks[0]?.run : undefined)
    if (!was || !use || EMPTY.test(use) || out.some(o => o.was === was)) continue
    const why = one(x.why, 300)
    if (x.files !== undefined) {
      // Only remove files from the failed comparison. An empty list explicitly
      // asks to run against the old product without copying any candidate files.
      if (!named?.before || !named.files?.length || !why || !Array.isArray(x.files)) continue
      const keep = new Set<unknown>(x.files)
      const files = named.files.filter(path => keep.has(path))
      if (files.length !== keep.size || files.length === named.files.length) continue
      out.push({ was, use, why, files })
    } else if (use !== was) out.push({ was, use, why })
  }
  return out
}

const swap = (w: Prove, fixes: readonly CommandFix[]): Prove => {
  const f = w.run ? fixes.find(f => f.was === w.run) : undefined
  return f ? { ...w, run: f.use, ...(w.why && f.why && { why: f.why }), ...(f.files && { before: true, files: f.files }) } : w
}

function swapProof(p: Proof, fixes: readonly CommandFix[]): Proof {
  const what = swap(p.what, fixes)
  return what === p.what ? p : { id: p.id, ...(p.n !== undefined && { n: p.n }), what, state: "waits" }
}

/** The same task with the right commands. What the wrong ones said is forgotten. Nothing when it names none of them. */
export function withCommands<T extends Pick<Task, "prove" | "proofs">>(t: T, fixes: readonly CommandFix[]): T | undefined {
  const hit = (w: Prove) => fixes.some(f => f.was === w.run)
  if (!t.prove?.some(hit) && !t.proofs?.some(p => hit(p.what))) return
  return { ...t, prove: t.prove?.map(w => swap(w, fixes)), proofs: t.proofs?.map(p => swapProof(p, fixes)) }
}

/** Keep the IDs cited by the Angel. If two checks become one, prefer the unchanged check and its evidence. */
export function correctedQuestProofs({ proofs, asked }: Pick<Quest, "proofs" | "asked">, fixes: readonly CommandFix[]) {
  if (!proofs) return {}
  // Only planned checks participate. The independent compiler proof has its own identity.
  const planned = (p: Proof) => /^P\d+$/.test(p.id)
  const next = proofs.map(p => planned(p) ? swapProof(p, fixes) : p)
  const keptProofs = [...next]
  const claimed = new Map<string, number>()
  const redirects = new Map<string, string>()
  for (const [i, p] of next.entries()) {
    if (p === proofs[i] && planned(p)) claimed.set(proveKey(p.what, p.n), i)
  }
  for (const [i, p] of next.entries()) {
    if (p === proofs[i]) continue
    const key = proveKey(p.what, p.n)
    const index = claimed.get(key)
    if (index === undefined) { claimed.set(key, i); continue }
    const kept = keptProofs[index]!
    redirects.set(p.id, kept.id)
    if ((p.what.minutes ?? 0) > (kept.what.minutes ?? 0)) {
      keptProofs[index] = { ...kept, what: { ...kept.what, minutes: p.what.minutes } }
    }
  }
  if (!redirects.size) return { proofs: next }
  return {
    proofs: keptProofs.filter(p => !redirects.has(p.id)),
    asked: asked?.map(a => a.proofs ? { ...a, proofs: [...new Set(a.proofs.map(id => redirects.get(id) ?? id))] } : a),
  }
}

/** What the Angel reads, so that it looks at exactly this. */
export const fixLine = (f: CommandFix) => {
  const change = f.was === f.use ? `Kept \`${f.was}\`` : `The command of the plan was changed from \`${f.was}\` to \`${f.use}\``
  return change + (f.files ? `. Files copied onto the old code: ${JSON.stringify(f.files)}` : "") + (f.why ? `: ${f.why}` : ".")
}
