/**
 * Gives the tests a /tmp of their own that goes away with them. In the shared one they left thousands of folders, and every start of bun
 * reads the folders above its code: with 58,000 entries there that took up to 50 seconds instead of 0.3 (gamma, 25 December 2026).
 * Where the system does not allow it (a container, macOS), everything runs as before. Only Bun and Node built-ins.
 */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"

const UNSHARE = ["unshare", "--user", "--map-current-user", "--keep-caps", "--mount", "bash", "-c"]
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch (e) { return (e as { code?: string }).code === "EPERM" } }

/** Runs this same program again with its own /tmp and ends with its exit code, or returns at once when it has one or cannot get one. */
export async function ownTmp(): Promise<void> {
  const home = process.env.HOME
  if (process.env.ICHOR_OWN_TMP || process.env.ICHOR_PROOF || process.platform !== "linux" || !home || home.startsWith("/tmp") || process.cwd().startsWith("/tmp") || import.meta.dir.startsWith("/tmp")) return
  const root = join(home, ".cache", "ichor-tmp")
  let dir: string
  try {
    mkdirSync(root, { recursive: true })
    // What a killed run left behind goes with the next one.
    for (const name of readdirSync(root)) {
      const pid = Number(/^(\d+)-/.exec(name)?.[1])
      if (pid && !alive(pid)) rmSync(join(root, name), { recursive: true, force: true })
    }
    dir = mkdtempSync(join(root, `${process.pid}-`))
  } catch { return }
  const clean = () => rmSync(dir, { recursive: true, force: true })
  const can = Bun.spawnSync([...UNSHARE, 'mount --bind "$0" /tmp', dir], { stdout: "ignore", stderr: "ignore" })
  if (can.exitCode !== 0) return clean()
  const child = spawn(UNSHARE[0]!, [...UNSHARE.slice(1), 'mount --bind "$0" /tmp && exec "$@"', dir, process.execPath, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, ICHOR_OWN_TMP: "1", TMPDIR: "/tmp" } })
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => child.kill(s))
  const code = await new Promise<number>(done => child.on("exit", (c, s) => done(c ?? (s ? 1 : 0))))
  clean()
  process.exit(code)
}
