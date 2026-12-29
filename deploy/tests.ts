/** Runs every deploy/tests/*.ts (skipping _* helpers) side by side in its own process with throwaway TMPDIR, HOME, ICHOR_HOME, T3CODE_HOME and no TS_KEY. */
import { existsSync, mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { limit, runParts, tracker, type RunPart } from "./side.ts"
import { bunPath } from "./compiler.ts"
import { ownTmp } from "./own-tmp.ts"
import { refuseInWriter } from "./writer.ts"

const root = join(import.meta.dir, "..")
const dir = join(import.meta.dir, "tests")

// The locked tsc runs under this Bun, also when a sandbox replaces HOME.
export function compilerPath() {
  return bunPath()
}

// Resolve the runtimes before the sandbox replaces HOME. A version-manager
// shim can no longer find its installation there. Installed clients use Node.
function clientPath() {
  const node = Bun.which("node")
  const probe = node && Bun.spawnSync([node, "-p", "process.execPath"], { timeout: 5000 })
  const binary = probe && probe.exitCode === 0 ? probe.stdout.toString().trim() : ""
  return [dirname(process.execPath), ...(isAbsolute(binary) ? [dirname(binary)] : []), process.env.PATH].join(":")
}

// Discovery runs the installed clients without inheriting a real client home.
// Resolve mise launchers before both the suite and the fixture swap HOME.
export function skillDiscoveryPath(tools = clientPath()) {
  const mise = Bun.which("mise")
  if (!mise) return tools
  const dirs = ["opencode", "codex"].flatMap(name => {
    if (!Bun.which(name)) return []
    const result = Bun.spawnSync([mise, "which", name], {
      env: { ...process.env, MISE_AUTO_INSTALL: "0" }, timeout: 5000,
    })
    const client = result.stdout.toString().trim()
    return result.exitCode === 0 && isAbsolute(client) && existsSync(client) ? [dirname(client)] : []
  })
  return [...dirs, tools].join(":")
}

export function testParts(): RunPart[] {
  const files = existsSync(dir)
    ? readdirSync(dir).filter(f => f.endsWith(".ts") && !f.startsWith("_")).sort()
    : []
  const tools = compilerPath()
  return files.map(file => ({
    name: `deploy/tests/${file}`,
    cmd: [process.execPath, join(dir, file)],
    cwd: root,
    env: { PATH: file === "skill-rental-sync.ts" ? skillDiscoveryPath()
      : /^ichor-(landing|takeback|typecheck|typecheck-batch)\.ts$/.test(file) ? tools : process.env.PATH!, ICHOR_TEST: "1" },
    mkTmp: () => mkdtempSync(join(tmpdir(), "ichor-test-")),
  }))
}

if (import.meta.main) {
  refuseInWriter(root)
  await ownTmp()
  const parts = testParts()
  if (!parts.length) {
    console.log("No tests in deploy/tests/.")
    process.exit(0)
  }
  const jobs = limit(2)
  const started = Date.now()
  const results = await runParts(parts, jobs, tracker())
  const failed = results.filter(r => !r.ok)
  if (failed.length) {
    console.error(`${failed.length} of ${parts.length} test files failed: ${failed.map(r => r.name).join(", ")}`)
    process.exit(1)
  }
  console.log(`All ${parts.length} test files passed in ${((Date.now() - started) / 1000).toFixed(1)}s (${jobs} parallel).`)
}
