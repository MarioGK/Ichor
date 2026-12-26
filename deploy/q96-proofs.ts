/** One-time correction for the existing Ichor quest. Run with the writer stopped, before the shared checks. */
import type { Kept, KeptTask } from "../src/quests.ts"
import type { Proof, Prove } from "../src/types.ts"

const broad = "the train: finished quests that wait are joined"
const old = (run = "") => run.includes("bun deploy/trial.ts") && run.includes(broad)
export const focused = {
  run: 'bun deploy/trial.ts "a change that two of a train both made stays for the other"',
  before: true, files: ["deploy/trials/takeback-shared.ts"],
}
type History = { retiredProofs?: Proof[] }

function retire<T extends History & { proofs?: Proof[] }>(doc: T) {
  const removed = doc.proofs?.filter(p => old(p.what.run))
  if (!removed?.length) return doc
  return {
    ...doc, proofs: doc.proofs!.filter(p => !old(p.what.run)),
    retiredProofs: [...(doc.retiredProofs ?? []), ...removed],
  }
}

export function correct(q: Kept & History, tasks: (KeptTask & History)[]) {
  if (q.n !== 96 || q.title !== "Take it back: a quest joined with others" || !q.plan) throw Error("Expected the plan of Ichor #96.")
  const parts = tasks.filter(t => t.quest === q.id)
  const added = parts.find(t => t.n === 18 && t.role !== "repair")
  if (!added) throw Error("Missing the builder for the corrected proof.")
  const current = (w: Prove) => w.run === focused.run && w.before && w.files?.length === 1 && w.files[0] === focused.files[0]
  if (added.state === "done" && !added.proofs?.some(p => current(p.what))) throw Error("Task 18 has no focused proof.")
  const changed: (KeptTask & History)[] = []
  for (const t of parts) {
    const next = retire(t)
    const keep = (w: Prove) => !old(w.run)
    const add = t === added && !t.prove?.some(current) && !t.agentProve?.some(current)
    if (!add && next === t && t.prove?.every(keep) !== false && t.agentProve?.every(keep) !== false) continue
    const prove = t.prove?.filter(keep) ?? []
    if (add) prove.push(focused)
    changed.push({ ...next, prove, agentProve: t.agentProve?.filter(keep) })
  }
  const tests = q.plan.tests.filter(s => !old(s) && s !== focused.run)
  tests.push(focused.run)
  const next = retire(q)
  if (!changed.length && next === q && JSON.stringify(tests) === JSON.stringify(q.plan.tests)) return { quest: q, changed }
  return { quest: { ...next, plan: { ...q.plan, tests }, provedCommit: undefined }, changed }
}

if (import.meta.main) {
  const { all, openStore, save, settled, state } = await import("../src/store.ts")
  await openStore()
  const projects = all("project").filter(p => !p.archived && /^(?:https:\/\/github\.com\/|git@github\.com:)MarioGK\/Ichor(?:\.git)?\/?$/i.test(p.url))
  const matches = all("quest").filter(q => q.n === 96 && projects.some(p => p.id === q.project))
  if (matches.length !== 1) throw Error("Expected exactly one Ichor #96.")
  const { quest, changed } = correct(matches[0]!, all("task"))
  for (const task of changed) save("task", task)
  if (quest !== matches[0]) save("quest", quest)
  await settled()
  if (!state.ok) throw Error(state.why)
  console.log("Ichor #96 updated tasks", changed.map(t => t.n))
  process.exit(0)
}
