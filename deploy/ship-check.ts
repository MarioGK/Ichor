import { spawnSync } from "node:child_process"
import { accessSync, constants, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { admitted, runShipCommand } from "./compiler.ts"

class Blocked extends Error {}

function git(...args: string[]) {
  const result = spawnSync("git", args, { encoding: "utf8", timeout: 30_000, maxBuffer: 16 << 20 })
  if (result.error || result.signal || result.status !== 0 || typeof result.stdout !== "string")
    throw new Error(`git ${args.join(" ")} failed: ${result.error ?? result.signal ?? result.stderr}`)
  return result.stdout
}

function head() {
  const sha = git("rev-parse", "--verify", "HEAD^{commit}").trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error("Missing full HEAD")
  return sha
}

function requireClean(expected: string) {
  const sha = head()
  if (sha !== expected) throw new Blocked(`HEAD changed to ${sha}`)
  const dirty = git("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none")
  if (dirty) throw new Blocked(`Dirty candidate ${sha}\n${dirty}`)
}

// A new incremental file both isolates this run from prior results and lists the actual program.
function requireCoverage(dir: string, info: string) {
  const build = JSON.parse(readFileSync(info, "utf8"))
  // The compiler records outDir relative to the build file even with noEmit.
  // A replayed successful build from another attempt must never count.
  if (typeof build.options?.outDir !== "string" || resolve(dir, build.options.outDir) !== join(dir, basename(dir)))
    throw new Blocked("Missing or stale TypeScript proof")
  if (!Array.isArray(build.fileNames) || build.fileInfos?.length !== build.fileNames.length ||
      build.errors || build.checkPending || build.semanticDiagnosticsPerFile?.length)
    throw new Error("Incomplete TypeScript build information")
  const included = new Set(build.fileNames.map((name: string) => resolve(dir, name)))
  const files = git("ls-files", "-z", "--", "src", "deploy").split("\0").filter(f => /\.(?:[cm]?ts|tsx)$/i.test(f))
  for (const area of ["src/", "deploy/tests/"]) {
    if (!files.some(f => f.startsWith(area))) throw new Blocked(`Missing TypeScript inputs under ${area}`)
  }
  const missing = files.filter(f => !included.has(resolve(f)))
  if (missing.length) throw new Blocked(`Root tsconfig missed: ${missing.join(", ")}`)
}

export async function checkedCommit(): Promise<string> {
  return admitted(process.cwd(), verifyCommit)
}

async function verifyCommit(runningLock: string): Promise<string> {
  let sha: string | undefined
  for (let attempt = 1; ; attempt++) {
    let command = "bun x tsc --noEmit", exit: number | string = "unavailable"
    let stdout = "", stderr = "", outcome = "inconclusive"
    try {
      sha ??= head()
      requireClean(sha)
      command = "bun run starts"
      const starts = spawnSync(process.execPath, ["run", "starts"], { encoding: "utf8", timeout: 180_000, maxBuffer: 16 << 20 })
      exit = starts.status ?? "unavailable"
      stdout = starts.stdout ?? ""
      stderr = starts.stderr ?? ""
      if (starts.status === 1 && !starts.error && !starts.signal) throw new Blocked("Final startup failed")
      if (starts.error || starts.signal || starts.status !== 0)
        throw new Error(`Final startup failed: ${starts.error ?? starts.signal ?? starts.status}`)
      requireClean(sha)
      console.log(JSON.stringify({ attempt, sha, command, exit, stdout, stderr, outcome: "started" }))
      command = "bun x tsc --noEmit"
      exit = "unavailable"
      stdout = stderr = ""
      accessSync("node_modules/.bin/tsc", constants.X_OK)
      const dir = mkdtempSync(join(tmpdir(), "ichor-ship-"))
      try {
        const info = join(dir, "ship.tsbuildinfo")
        const args = ["x", "tsc", "--noEmit", "--project", "tsconfig.json", "--noCheck", "false",
          "--incremental", "--tsBuildInfoFile", info, "--outDir", join(dir, basename(dir)), "--pretty", "false"]
        command = ["bun", ...args].join(" ")
        const result = await runShipCommand(process.cwd(), args, {
          runningLock,
          timeoutMs: 300_000,
          maxBuffer: 16 << 20,
        })
        exit = result.status ?? "unavailable"
        stdout = result.stdout ?? ""
        stderr = result.stderr ?? ""
        if (result.error || result.signal || result.status == null || result.stdout == null || result.stderr == null)
          throw new Error(String(result.error ?? result.signal ?? "Incomplete compiler result"))
        if (/error TS\d+:/.test(stdout + stderr)) throw new Blocked("Correct TypeScript errors before shipping")
        if (exit !== 0 || stdout.trim() || stderr.trim()) throw new Error("Unexpected compiler result")
        requireCoverage(dir, info)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
      requireClean(sha)
      outcome = "passed"
      return sha
    } catch (error) {
      outcome = error instanceof Blocked ? "blocked" : "inconclusive"
      console.error(String(error))
      if (error instanceof Blocked || attempt >= 3) throw error
    } finally {
      console.log(JSON.stringify({ attempt, sha: sha ?? "unavailable", command, exit, stdout, stderr, outcome }))
    }
    const delay = 500 * 2 ** (attempt - 1)
    console.error(`Retrying verification in ${delay} ms`)
    await Bun.sleep(delay)
  }
}
