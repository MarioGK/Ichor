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
const task = { prove: [{ run: A, before: true, files: ["e2e/x.ts"], minutes: 9 }, { run: B }], proofs: [{ id: "P1", n: 4, what: { run: A, before: true }, state: "bad", why: "exit 1" }, { id: "P2", what: { run: B }, state: "ok" }] } satisfies Pick<Task, "prove" | "proofs"> as Pick<Task, "prove" | "proofs">
const next = withCommands(task, fixes)!
need(next.prove![0]!.run === R && next.prove![0]!.before && next.prove![0]!.minutes === 9 && next.prove![1]!.run === B, "everything else of the wish for proof stays")
need(next.proofs![0]!.state === "waits" && next.proofs![0]!.id === "P1" && !next.proofs![0]!.why && next.proofs![1]!.state === "ok", "what the wrong one said is forgotten, the others stay")
need(task.prove![0]!.run === A && withCommands({ prove: [{ run: B }] }, fixes) === undefined, "nothing is changed in place, and nothing where it is not named")
need(fixLine(fixes[0]!).includes(A) && fixLine(fixes[0]!).includes(R) && fixLine(fixes[0]!).includes("it needs the build"), "the Angel reads all of it")
console.log("A wrong command of a plan is put right: passed.")
