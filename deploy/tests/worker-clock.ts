/** Millisecond timestamps must agree across proof runs and worker benchmarks. */
import assert from "node:assert/strict"
import { workerMilliseconds } from "../../src/worker-clock.ts"

for (const shell of ["bash", "sh"]) {
  const sample = (instant: string) => {
    const result = Bun.spawnSync([shell, "-c", `set -eu
date() { command date -u -d "@$SAMPLE" "$@"; }
printf '%s' "${workerMilliseconds}"`], { env: { PATH: process.env.PATH!, SAMPLE: instant } })
    assert.equal(result.exitCode, 0, result.stderr.toString())
    return Number(result.stdout.toString())
  }
  const fractions = ["000000000", "000526096", "007397833", "013698438", "098517971", "100000000", "405000001", "999999999"]
  for (const digits of fractions) {
    const at = "1798531588." + digits
    const actual = sample(at)
    console.log(shell, at, actual)
    assert.equal(actual, 1798531588000 + Number(digits.slice(0, 3)))
  }
  const elapsed = sample("1798531589.000526096") - sample("1798531588.999999999")
  assert.equal(elapsed, 1)
  console.log(shell, "a one-millisecond rollover measured", elapsed, "ms")
}
