/**
 * What runs on a server besides agents: the tests of quests, and the whole check after going live. Rented machines do little else,
 * so without this they look free while they are at their limit. Pure, from the documents that the page has already.
 */
import type { Project, Quest } from "../../types.ts"

export type MachineTest = { key: string; server: string; project: string; since: number; does: string; href: string; quests: number[] }

const TESTED = new Set(["judging", "pushing"])

/** Where this quest is being tested right now, by its last event. Whatever comes next is another event. */
function testing(q: Quest): { server: string; at: number } | undefined {
  if (!TESTED.has(q.state) || (q.judge && q.judge.ended === undefined)) return
  const e = q.events?.at(-1)
  return e?.what === "step" && e.step === "test" && e.server ? { server: e.server, at: e.at } : undefined
}

const list = (ns: number[]) => ns.length < 2 ? ns.join("") : `${ns.slice(0, -1).join(", ")} and ${ns.at(-1)}`

/** One entry for each run: quests that are tested together are one. */
export function testsByServer(quests: readonly Quest[], projects: readonly Project[]): Map<string, MachineTest[]> {
  const out = new Map<string, MachineTest[]>()
  const add = (t: MachineTest) => { const l = out.get(t.server); if (l) l.push(t); else out.set(t.server, [t]) }
  for (const p of projects) {
    if (p.archived) continue
    const here = new Map<string, { since: number; quests: Quest[] }>()
    for (const q of quests) {
      const t = q.project === p.id ? testing(q) : undefined
      if (!t) continue
      const run = here.get(t.server)
      if (run) { run.quests.push(q); run.since = Math.min(run.since, t.at) } else here.set(t.server, { since: t.at, quests: [q] })
    }
    for (const [server, run] of here) {
      // Who goes live together with one is tested in the same run, and says so only there.
      const ns = [...new Set(run.quests.flatMap(q => [q.n, ...((q as Quest & { turn?: { with?: number[] } }).turn?.with ?? [])]))].sort((a, b) => a - b), first = run.quests[0]!
      add({
        key: `test:${server}:${p.id}`, server, project: p.name, since: run.since, quests: ns, href: `w/${p.id}/quest/${first.id}`,
        does: ns.length > 1 ? `Quests ${list(ns)} together` : `Quest ${first.n}: ${first.title}`,
      })
    }
    if (p.after?.state === "waits" && p.after.on)
      add({ key: `after:${p.id}`, server: p.after.on.server, project: p.name, since: p.after.on.since, quests: [], href: `w/${p.id}`, does: "The whole check of what is live" })
  }
  return out
}

export const testsLabel = (n: number): string => n === 1 ? "1 test" : `${n} tests`
