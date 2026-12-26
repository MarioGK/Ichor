import { deepStrictEqual, equal, throws } from "node:assert/strict"
import type { KeptTask } from "../../src/quests.ts"
import type { Quest, Proof } from "../../src/types.ts"
import { correct, focused } from "../q96-proofs.ts"

const broad = 'bun deploy/trial.ts "the train: finished quests that wait are joined"'
const checkout = "git checkout origin/ichor/q96 -- deploy/trials/takeback-shared.ts && " + broad
const keep = ["bun deploy/tests/undo.ts", "bun deploy/tests/takeback-page.ts", "bun deploy/tests/undo-train.ts"]
const proof = (run: string, id: string): Proof => ({ id, what: { run }, state: "bad", why: "old result" })
const q: Quest = {
  id: "q", n: 96, project: "ichor", title: "Take it back: a quest joined with others",
  goal: "", state: "working", round: 1, at: 1,
  plan: { summary: "", assumed: [], risks: [], tests: [broad, ...keep, checkout] },
  proofs: [proof(broad, "P1"), proof(checkout, "P2")],
}
const task = (n: number): KeptTask => ({
  id: String(n), n, quest: q.id, title: "", brief: "", after: [], tries: 1, state: "done",
})
const prior = [task(2), { ...task(9), role: "repair" as const }].map(t => ({
  ...t, prove: [{ run: broad }], agentProve: [{ run: checkout }],
  proofs: [...q.proofs!, ...keep.map((run, i) => proof(run, "P" + (i + 3)))],
}))
const added: KeptTask = { ...task(18), state: "running" }
const { quest, changed } = correct(q, [...prior, added, { ...prior[0]!, quest: "other" }])
deepStrictEqual(quest.plan?.tests, [...keep, focused.run])
deepStrictEqual(quest.retiredProofs, q.proofs)
deepStrictEqual(quest.proofs, [])
deepStrictEqual(changed.map(t => t.n), [2, 9, 18])
for (const t of changed.slice(0, 2)) {
  deepStrictEqual(t.prove, [])
  deepStrictEqual(t.agentProve, [])
  deepStrictEqual(t.proofs?.map(p => p.what.run), keep)
  deepStrictEqual(t.retiredProofs, q.proofs)
}
deepStrictEqual(changed[2]?.prove, [focused])
equal(correct(quest, changed).changed.length, 0)
throws(() => correct({ ...q, n: 97 }, [added]))
console.log("Ichor #96 keeps the earlier results as history and requests the focused trial once.")
