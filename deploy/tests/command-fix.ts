/** What an answer may change about the commands of a plan. */
import type { Task } from "../../src/types.ts"
import { fixLine, readCommandFixes, withCommands } from "../../src/command-fix.ts"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const A = "cd e2e && bun run e2e", B = "bun run verify", R = "(cd sdk && bun run build) && cd e2e && bun run e2e"

need(readCommandFixes([{ was: A, use: R, why: "it needs the build" }], [A, B])[0]?.use === R, "the named command is put right")
need(readCommandFixes([{ was: "cd e2e  &&  bun run e2e", use: R }], [A, B])[0]?.was === A, "other spaces are the same command")
need(!readCommandFixes([{ was: "something else", use: R }], [A, B]).length, "only what failed can be changed")
need(readCommandFixes([{ use: R }], [A])[0]?.was === A, "with one failed command it is clear which is meant")
for (const use of ["true", "exit 0", "echo ok", `${A} || true`, `${A}; exit 0`, "", A]) need(!readCommandFixes([{ was: A, use }], [A]).length, `proves nothing: ${use}`)
for (const bad of [undefined, null, "x", {}, [null], [{ was: 1 }]]) need(!readCommandFixes(bad, [A]).length, "nonsense changes nothing")

const fixes = readCommandFixes([{ was: A, use: R, why: "it needs the build" }], [A])
const task: Pick<Task, "prove" | "proofs"> = { prove: [{ run: A, before: true, files: ["e2e/x.ts"], minutes: 9 }, { run: B }], proofs: [{ id: "P1", n: 4, what: { run: A, before: true }, state: "bad" as const, why: "exit 1" }, { id: "P2", what: { run: B }, state: "ok" as const }] }
const next = withCommands(task, fixes)!
need(next.prove![0]!.run === R && next.prove![0]!.before && next.prove![0]!.minutes === 9 && next.prove![1]!.run === B, "everything else of the wish for proof stays")
need(next.proofs![0]!.state === "waits" && next.proofs![0]!.id === "P1" && !next.proofs![0]!.why && next.proofs![1]!.state === "ok", "what the wrong one said is forgotten, the others stay")
need(task.prove![0]!.run === A && withCommands({ prove: [{ run: B }] }, fixes) === undefined, "nothing is changed in place, and nothing where it is not named")
need(fixLine(fixes[0]!).includes(A) && fixLine(fixes[0]!).includes(R) && fixLine(fixes[0]!).includes("it needs the build"), "the Angel reads all of it")
console.log("A wrong command of a plan is put right: passed.")

// Bryta Q34 copied the fixed FinanceEntry.cs into both versions. The exact
// same command must run again against the unmodified old checkout.
const index = { run: "grep -q OriginId FinanceEntry.cs", before: true, files: ["FinanceEntry.cs"], minutes: 4 }
const cleanBase = { was: index.run, use: index.run, files: [], why: "Copied the new ledger onto the old code" }
const clear = readCommandFixes([cleanBase], [index])
need(clear.length === 1 && clear[0]!.files?.length === 0, "The repair can clear copied product code without changing the command")
const changed = withCommands({ prove: [index], proofs: [{ id: "P2", what: index, state: "bad" as const }] }, clear)!
need(changed.prove[0]!.before && !changed.prove[0]!.files?.length && changed.prove[0]!.minutes === 4 &&
  !changed.proofs[0]!.what.files?.length && String(changed.proofs[0]!.state) === "waits", "The planned and stored declarations both rerun with the old code")
need(fixLine(clear[0]!).includes(cleanBase.why) && fixLine(clear[0]!).includes("[]"), "The Angel sees which files remain and why")
const mixed = { ...index, files: ["probe.cs", "FinanceEntry.cs"] }
const retained = readCommandFixes([{ ...cleanBase, files: ["probe.cs"] }], [mixed])
need(retained[0]?.files?.join() === "probe.cs", "Keep only the test helper")
const implied = readCommandFixes([{ was: index.run, use: R }], [mixed])
need(withCommands({ prove: [mixed] }, implied)?.prove[0]?.files === mixed.files, "Omitted files leave the comparison unchanged")
for (const files of [null, undefined, "x", [""], [1], ["../outside"], ["other.cs"], index.files]) {
  need(!readCommandFixes([{ ...cleanBase, files }], [index]).length, "A repair cannot add files, silently clear invalid entries or repeat a no-op")
}
for (const wrong of [{ ...index, before: false }, { ...index, files: [] }, { ...index, run: B }])
  need(!readCommandFixes([cleanBase], [wrong]).length, "Only an explicitly named, failed comparison with copied files can be changed")
console.log("Bryta Q34 compares the original ledger with the changed ledger and retains requested test helpers.")
