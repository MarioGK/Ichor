/**
 * Runs the repository check: installs missing packages from the lock file first, then runs
 * tsc --noEmit, deploy/smoke.ts, deploy/push.ts and every deploy/tests/*.ts side by side.
 * Imports only Bun and Node built-ins so it can start before node_modules exists.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { limit, runParts, tracker, type RunPart } from "./side.ts"
import { testParts } from "./tests.ts"

const root = join(import.meta.dir, "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}
const pkgs = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]
const missing = !existsSync(join(root, "node_modules"))
  || !existsSync(join(root, "node_modules", "typescript", "bin", "tsc"))
  || pkgs.some(n => !existsSync(join(root, "node_modules", ...n.split("/"), "package.json")))

if (missing) {
  const inst = Bun.spawnSync([process.execPath, "install", "--frozen-lockfile"], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  })
  if (inst.exitCode !== 0) process.exit(inst.exitCode || 1)
}

const baseEnv: Record<string, string> = {
  PATH: process.env.PATH!,
  HOME: process.env.HOME!,
  ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
}

const parts: RunPart[] = [
  { name: "tsc --noEmit", cmd: [process.execPath, join(root, "node_modules", "typescript", "bin", "tsc"), "--noEmit"], cwd: root, env: baseEnv },
  { name: "deploy/smoke.ts", cmd: [process.execPath, join(root, "deploy", "smoke.ts")], cwd: root, env: baseEnv },
  { name: "deploy/push.ts", cmd: [process.execPath, join(root, "deploy", "push.ts")], cwd: root, env: baseEnv },
  ...testParts(),
]

const jobs = limit(2)
const started = Date.now()
const results = await runParts(parts, jobs, tracker())
const failed = results.filter(r => !r.ok)
const passed = results.length - failed.length
console.log(`\n${passed}/${results.length} check parts passed in ${((Date.now() - started) / 1000).toFixed(1)}s (${jobs} parallel).`)
if (failed.length) {
  console.error(`Failed: ${failed.map(r => r.name).join(", ")}`)
  process.exit(1)
}
