/** A Bryta repair lost its final comparison after character 2,000. */
import { strict as assert } from "node:assert"
import { readCommandFixes } from "../../src/command-fix.ts"
import { oversizedProofAnswer } from "../../src/proof-command.ts"
import { planProofProblems, readProve } from "../../src/proving.ts"

const long = "test -n '" + "x".repeat(2_100) + "' && test -f candidate"
const other = long + ".old"
const repaired = readCommandFixes([{ was: other, use: long }], [long, other])
assert.equal(repaired[0]?.use.length, long.length, "repair must keep the closing quote and final check")
assert.equal(repaired[0]?.was, other, "common prefixes must not redirect a repair")
assert.equal(readProve([{ run: long }])[0]?.run, long)
assert.equal(Bun.spawnSync(["bash", "-n", "-c", repaired[0]!.use]).exitCode, 0)
const exact = long.padEnd(8_191, "x") + "y"
assert.equal(readProve([{ run: exact }])[0]?.run, exact)
const over = exact + "z"
assert.equal(oversizedProofAnswer([{ run: exact }], [{ was: other, use: long }]), false)
assert.equal(oversizedProofAnswer([{ run: long }, { run: over }], undefined), true)
assert.equal(oversizedProofAnswer(undefined, [{ was: other, use: over }]), true)
assert.equal(readProve([{ run: over }]).length, 0)
assert.equal(readCommandFixes([{ was: long, use: over }], [long]).length, 0)
assert.equal(readCommandFixes([{ was: over, use: long }], [exact]).length, 0)
for (const role of ["builder", "scout"]) {
  const errors = planProofProblems([{ title: "Compare", brief: "Check both", proof: [{ run: long }, { run: over }], role }])
  assert.match(errors.join(" "), /proof 2: .*8192/)
}
console.log("Complete proof commands, distinct repairs and explicit size errors passed.")
