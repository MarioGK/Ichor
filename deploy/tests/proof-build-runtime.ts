/** The worker shell applies its .NET budget without expanding a proof command
 * and defers a duplicate compile of the same candidate revision across restarts. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildBudget, buildScope, plannedBuild, startupLock } from "../../src/proof-build.ts"

for (const command of ["dotnet build", "env CI=1 dotnet run", "bash -c 'dotnet test'", "/usr/bin/dotnet publish"]) {
  assert.equal(plannedBuild(command), "dotnet")
}
for (const command of ["bun x tsc --noEmit", "node node_modules/typescript/bin/tsc", "npx tsgo -p ."]) {
  assert.equal(plannedBuild(command), "typescript")
}
for (const command of ["bun run phone", "bun deploy/phone.ts"]) assert.equal(plannedBuild(command), "phone")
for (const command of ["git diff --check", "dotnet --info", "cat tsconfig.json", "bun deploy/tests/phone-fixture.ts"]) {
  assert.equal(plannedBuild(command), undefined)
}
const load = { at: Date.now(), online: true, load1: 0, freeGb: 10, totalGb: 16, cores: 4 }
assert.deepEqual(buildBudget(load, true), { concurrent: 1, cpus: 4 })
assert.deepEqual(buildBudget(load, false), { concurrent: 1, cpus: 3 })
assert.deepEqual(buildBudget({ ...load, load1: 20 }, false), { concurrent: 1, cpus: 1 })
assert.deepEqual(buildBudget({ ...load, cores: 56, load1: 51 }, false), { concurrent: 1, cpus: 5 })
assert.deepEqual(buildBudget({ ...load, cores: 56, load1: 55 }, false), { concurrent: 1, cpus: 1 })

const dir = mkdtempSync(join(tmpdir(), "proof-build-runtime-"))
try {
  writeFileSync(join(dir, "systemd-run"), `#!/bin/bash
set -eu
[ -z "\${FAIL_SCOPE:-}" ] || exit 1
[ "$1 $2 $3 $4" = "--user --scope -q --expand-environment=no" ]
shift 4
props=()
while [ "$#" -gt 0 ] && [ "$1" = -p ]; do props+=("$2"); shift 2; done
export ACTUAL="\${props[*]-none}"
exec "$@"`, { mode: 0o755 })
  const env = { PATH: dir + ":" + process.env.PATH!, shop: dir }
  const shell = (script: string, more: Record<string, string> = {}) => {
    const result = Bun.spawnSync(["bash", "-c", "set -eu\n" + script], { env: { ...env, ...more } })
    assert.equal(result.exitCode, 0, result.stderr.toString())
    return result.stdout.toString().trim()
  }
  const report = buildScope + `
"\${scope[@]}" bash -c 'p=table:hash; printf "%s %s %s %s" "\${ACTUAL:-none}" "\${DOTNET_PROCESSOR_COUNT:-0}" "\${MSBUILDDISABLENODEREUSE:-0}" "\${p#*:}"'`
  const hot = { ICHOR_BUILD_CPUS: "5" }
  assert.equal(shell(report), "CPUWeight=100 0 0 hash")
  assert.equal(shell(report, hot), "CPUWeight=100 CPUQuota=500% 5 1 hash")
  assert.equal(shell(report, { ...hot, DOTNET_PROCESSOR_COUNT: "3" }), "CPUWeight=100 CPUQuota=300% 3 1 hash")
  assert.equal(shell(report, { ...hot, FAIL_SCOPE: "1" }), "none 5 1 hash")
  assert.equal(shell(report, { ICHOR_BUILD_CPUS: "5;exit 9" }), "CPUWeight=100 0 0 hash")
  const attempt = startupLock + "\necho started"
  // The previous controller is gone, but its worker still holds the candidate lock.
  const candidate = { root: dir, ICHOR_DOTNET_CANDIDATE: "a".repeat(64) }
  const prior = 'mkdir -p "$root/done"; exec 8>"$root/done/dotnet-' + candidate.ICHOR_DOTNET_CANDIDATE + '.lock"; flock -n 8\n'
  const handoff = prior + '(sleep 0.3; flock -u 8) &\n'
  assert.equal(shell(handoff + attempt, candidate), "started")
  assert.equal(shell(prior + attempt, candidate), "@busy")
  assert.equal(shell(prior + attempt, { ...candidate, ICHOR_DOTNET_CANDIDATE: "b".repeat(64) }), "started")
  assert.equal(shell(attempt, candidate), "started")
  console.log("A surviving .NET checkout deferred its own candidate, allowed another revision and released the lock.")
  console.log("Verified build detection, explicit CPU ceilings, literal shell arguments, fallback and candidate lock handoff.")
} finally { rmSync(dir, { recursive: true, force: true }) }
