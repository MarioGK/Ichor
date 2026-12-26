// Keep the measurements in a file so the proof command cannot expand them in the shell.
import assert from "node:assert/strict"

const results: string[] = []
for (let run = 1; run <= 3; run++) {
  const start = performance.now()
  const child = Bun.spawn([process.execPath, "deploy/smoke.ts"], {
    env: { PATH: process.env.PATH },
    stdout: "inherit",
    stderr: "inherit",
  })
  const code = await child.exited
  const elapsed = (performance.now() - start).toFixed(1)
  results.push(`Smoke ${run}: exit ${code}, ${elapsed} ms`)
}

console.log(results.join("\n"))
assert.equal(results.length, 3)
for (const [index, line] of results.entries()) {
  assert.match(line, new RegExp(`^Smoke ${index + 1}: exit 0, [0-9]+[.][0-9] ms$`))
}
