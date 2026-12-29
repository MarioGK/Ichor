/** Which commands may share a build before the Angel, and which results of a shared run count. */
import assert from "node:assert/strict"
import { ownRun, sharedChecks, stepCodes } from "../../src/shared-checks.ts"
import type { ProofRun, Prove } from "../../src/types.ts"

const bryta = { url: "https://github.com/bryta-tech/bryta" }
const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const build = `${limited} dotnet build Bryta.slnx -c Release`
const review = ".agents/skills/bryta-review/scripts/review-diff.sh"
const run = (args: string) => `${limited} dotnet run --project tests/Bryta.Journey -c Release -- ${args}`
const share = (wants: Prove[], bases: (string | undefined)[] = [], repo = bryta) => sharedChecks(repo, wants, bases)

for (const command of ["dotnet test", `${build} || true`, `${build}; exit 0`, `${run("--sale-cancellation core")} | tail -3`, run("--help"), `X=1 ${build}`]) {
  assert.equal(share([{ run: command }]), undefined, command)
  assert.deepEqual(share([{ run: command }, { run: build }])![0]!.checks.map(c => c.at), [1], command)
}
for (const url of ["https://github.com/other/bryta", "https://github.com/bryta-tech/bryta-copy", "/srv/bryta"]) assert.equal(share([{ run: build }], [], { url }), undefined, url)
assert.equal(share([{ run: build, exit: 1 }]), undefined)
assert.equal(share([{ run: review }]), undefined)
for (const base of ["", undefined]) assert.equal(share([{ run: build, before: true }], [base]), undefined, "No verified old version")

const wants: Prove[] = [{ run: run("--app loja") }, { run: `BRYTA_JOURNEY_VOUCHERS=ledger ${run("--app loja")}`, before: true, files: ["a"] },
  { run: run("--sale-cancellation core"), before: true, files: ["b"] }, { run: `${review} && ${build} -p:RestoreLockedMode=true` }]
const [now, ...old] = share(wants, [undefined, "o", "o", undefined])!
assert.deepEqual(old.map(o => [o.base, o.what.files]), [["o", ["a"]], ["o", ["b"]]], "Checks with other files shared an old side")
assert.deepEqual(now!.parts.map(p => p.name), ["review", "build", "sale-cancellation-core", "app-loja", "voucher-ledger"])
assert.deepEqual(now!.checks.map(c => c.parts), [["build", "app-loja"], ["build", "voucher-ledger"], ["build", "sale-cancellation-core"], ["review", "build"]])
assert(!old[0]!.what.run!.includes("covered voucher"), "The full chapter cannot say what the old code did")

const where = { commit: "c".repeat(40), tree: "t", main: "m" }
const line = `Bryta checks ${now!.digest}: 0 0 1 0 0`
const ok: ProofRun = { key: "k", commit: where.commit, requested: where.commit, tree: "t", comparisonMain: "m", code: 1, ms: 9, at: 1, server: "s", last: line }
const codes = stepCodes(now!, ok, where)!
assert.equal(codes.get("sale-cancellation-core"), 1)
for (const change of [{ commit: "d" }, { requested: "d" }, { tree: "x" }, { comparisonMain: "x" }, { late: true }, { error: "lost" }, { code: null }, { code: 0 }, { code: 3 }, { last: "" },
  { last: line.replace(now!.digest, old[0]!.digest) }, { last: line.slice(0, -2) }, { last: line + " 0" }, { last: line.replace("0 0 1", "0  1") },
  { last: line.replace("0 0 1", "0 x 1") }, { last: "x " + line }]) assert.equal(stepCodes(now!, { ...ok, ...change }, where), undefined, JSON.stringify(change))
assert.equal(stepCodes(now!, undefined, where), undefined)
// What a check prints is indented, so it cannot pass for the section of another one.
const output = "== build exit 0, 480s\n  0 Error(s)\n== sale-cancellation-core exit 1, 7s\n  == app-loja exit 0, 1s\n  FAIL core: total\n== app-loja exit 0, 300s\n  PASS loja\n"
const failed = ownRun(now!, now!.checks[2]!, codes, ok, output), passed = ownRun(now!, now!.checks[0]!, codes, ok, output)
assert.deepEqual([failed.run.code, failed.run.last, failed.run.ms], [1, "FAIL core: total", 487_000])
assert.deepEqual([passed.run.code, passed.run.last, passed.run.ms], [0, "PASS loja", 780_000])
assert(!passed.text.includes("FAIL core"))
assert(new Set(["k", failed.run.key, passed.run.key]).size === 3, "A split result can be read from the cache as the shared run")
const many = share(Array.from({ length: 24 }, (_, i) => ({ run: run(`--a-suite-with-a-rather-long-name-${i}`) })))![0]!
assert(`Bryta checks ${many.digest}:${many.parts.map(() => " 255").join("")}`.length <= 200, "The runner would cut the line with the exit codes")
console.log("Unknown commands and repositories keep their own check. A result of another plan, version or shape never counts.")
