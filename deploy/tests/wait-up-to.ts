/** Completed worker commands and transcripts must not hold a Bun process open until their deadlines. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

if (process.env.ICHOR_WAIT_CHILD) {
  const { run } = await import("../../src/servers.ts")
  const result = await run({ id: "local", ssh: null, on: true }, "printf reply; printf diagnostic >&2")
  assert.equal(result.ok, true)
  assert.equal(result.out, "reply")
  assert.equal(result.err, "diagnostic")
  console.log("completed", Date.now())
  // Natural process exit is part of the assertion.
} else {
  const home = mkdtempSync(join(tmpdir(), "ichor-wait-"))
  try {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      stdout: "pipe", stderr: "pipe", timeout: 15_000,
      env: { HOME: home, PATH: process.env.PATH!, ICHOR_WAIT_CHILD: "1", ICHOR_HOME: join(home, "state"),
        ICHOR_EMPTY: "1", ICHOR_TEST: "1", T3CODE_HOME: join(home, ".t3") },
    })
    const [code, out, err] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    assert.equal(code, 0, err)
    const at = Number(out.match(/^completed (\d+)$/m)?.[1])
    const delay = Date.now() - at
    console.log("Bun exit after completed worker command (ms)", delay)
    assert.ok(delay >= 0 && delay < 1_500, "Completed pipes kept the process alive")
  } finally { rmSync(home, { recursive: true, force: true }) }

  const { waitUpTo } = await import("../../src/wait-up-to.ts")
  assert.equal(await waitUpTo(Promise.resolve(42), 60_000), 42)
  await assert.rejects(waitUpTo(Promise.reject(Error("early")), 60_000), /early/)
  const slow = Promise.withResolvers<string>()
  const start = performance.now()
  assert.equal(await waitUpTo(slow.promise, 50), undefined)
  assert.ok(performance.now() - start >= 40, "A pending job ended its wait early")
  slow.resolve("kept")
  assert.equal(await slow.promise, "kept")
  const failed = Promise.withResolvers<void>()
  assert.equal(await waitUpTo(failed.promise, 1), undefined)
  failed.reject(Error("late"))
  await Bun.sleep(5)
  console.log("Immediate success and error, expired wait, late result and late error checked.")
}
