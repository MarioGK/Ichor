/** Q36 kept returning to small rentals across deployments without ever finishing a retry. */
import assert from "node:assert/strict"
import { overdueAngelProof } from "../../src/angel-proof-minutes.ts"
import type { Happened, Proof } from "../../src/types.ts"

const now = 10_000_000, min = 60_000
const test = (minutes: number): Happened => ({ at: now - minutes * min, what: "step", step: "test", server: "rented" })
const proof: Proof = { id: "P4", state: "runs", what: { run: "build", minutes: 25 } }
const q = {
  n: 36, commit: "a", trying: { commits: "36 a", server: "rented" },
  asked: [{ of: 2, what: "build", there: false, saw: "timed out", proofs: ["P4"] }],
  proofs: [proof], events: [test(39), test(21), test(4)],
}
assert.equal(overdueAngelProof([q], now), true)
assert.equal(overdueAngelProof([q, q], now), false)
assert.equal(overdueAngelProof([{ ...q, commit: "b" }], now), false)
assert.equal(overdueAngelProof([{ ...q, asked: [] }], now), false)
assert.equal(overdueAngelProof([{ ...q, proofs: [{ ...proof, state: "ok" }] }], now), false)
assert.equal(overdueAngelProof([{ ...q, events: [test(24), test(2)] }], now), false)
assert.equal(overdueAngelProof([{ ...q, events: [test(39)] }], now), false)
assert.equal(overdueAngelProof([{ ...q, events: [test(39), { what: "step", step: "join", at: now - 20 * min }, test(12), test(8)] }], now), false)
console.log("Only a repeatedly interrupted Angel proof past its planned limit on the current candidate can change workshop.")
