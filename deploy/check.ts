import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { limit, runParts, tracker, type RunPart } from "./side.ts"
import { ownTmp, tmpEnv } from "./own-tmp.ts"
import { refuseInWriter } from "./writer.ts"

const root = join(import.meta.dir, "..")

export function checkEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    PATH: env.PATH!,
    HOME: env.HOME!,
    ...tmpEnv(env),
  }
}

export function checkParts(env: NodeJS.ProcessEnv = process.env): RunPart[] {
  const baseEnv = checkEnv(env)
  return [
    { name: "tsc --noEmit", cmd: [process.execPath, join(root, "deploy", "compiler.ts"), "--noEmit"], cwd: root, env: baseEnv },
    { name: "deploy/starts.ts", cmd: [process.execPath, join(root, "deploy", "starts.ts")], cwd: root, env: baseEnv },
  ]
}

if (import.meta.main) {
  refuseInWriter(root)
  await ownTmp()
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
      env: { ...process.env },
      stdout: "inherit",
      stderr: "inherit",
    })
    if (inst.exitCode !== 0) process.exit(inst.exitCode || 1)
  }

  const parts = checkParts()
  const jobs = limit(2)
  const started = Date.now()
  const track = tracker()
  const results = await runParts(parts, jobs, track)
  const failed = results.filter(r => !r.ok)
  const passed = results.length - failed.length
  console.log(`\n${passed}/${results.length} check parts passed in ${((Date.now() - started) / 1000).toFixed(1)}s (${jobs} parallel).`)
  if (failed.length) {
    console.error(`Failed: ${failed.map(r => r.name).join(", ")}`)
    process.exit(1)
  }
}
