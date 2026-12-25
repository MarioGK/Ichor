/** Runs every deploy/tests/*.ts in its own process with a throwaway HOME and ICHOR_HOME and no TS_KEY. */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"

const dir = join(import.meta.dir, "tests")
const files = existsSync(dir)
  ? readdirSync(dir).filter(f => f.endsWith(".ts")).sort()
  : []

if (!files.length) {
  console.log("No tests in deploy/tests/.")
  process.exit(0)
}

let failed = 0
for (const file of files) {
  const full = join(dir, file)
  const tmp = mkdtempSync("/tmp/ichor-test-")
  const started = Date.now()
  try {
    const child = Bun.spawn([process.execPath, full], {
      cwd: join(import.meta.dir, ".."),
      stdout: "inherit",
      stderr: "inherit",
      env: {
        PATH: process.env.PATH!,
        HOME: tmp,
        ICHOR_HOME: `${tmp}/ichor`,
        T3CODE_HOME: `${tmp}/t3`,
      },
    })
    const code = await child.exited
    if (code === 0) {
      console.log(`PASS deploy/tests/${file} (${Date.now() - started}ms)`)
    } else {
      failed++
      console.error(`FAIL deploy/tests/${file} (exit ${code})`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

if (failed) {
  console.error(`${failed} of ${files.length} test files failed.`)
  process.exit(1)
}
console.log(`All ${files.length} test files passed.`)
