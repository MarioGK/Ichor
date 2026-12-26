import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const repo = resolve(import.meta.dir, "../..")
type Scenario = "SIGTERM" | "SIGINT" | "failure" | "ordinary"

async function until(ready: () => boolean, ms: number, message: string) {
  const end = Date.now() + ms
  while (!ready()) {
    if (Date.now() >= end) throw new Error(message)
    await Bun.sleep(25)
  }
}

// Keep the old-code signal checks runnable even without the lifecycle module.
async function ordinary() {
  const { withPhoneLifecycle } = await import("../phone-lifecycle.ts")
  const counts = () => [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")]
  const before = counts()
  await withPhoneLifecycle(async life => {
    const root = life.temp()
    const proc = Bun.spawn([process.env.ICHOR_CHROME!, `--user-data-dir=${root}`], { detached: true })
    life.child(proc.pid, proc.exited)
    await until(() => existsSync(join(tmpdir(), "dispose")), 30_000, "No release")
  })
  await withPhoneLifecycle(async life => { life.temp() })
  assert.deepEqual(counts(), before)
}

// Linux start ticks identify the same process even after adoption by init. Never signal by name.
function identity(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    if (fields[0] === "Z" || fields[0] === "X") return
    return { pid, parent: Number(fields[1]), start: fields[19]! }
  } catch { return }
}
type Identity = NonNullable<ReturnType<typeof identity>>

function descendants(runner: number) {
  const children = new Map<number, Identity[]>()
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const id = identity(Number(entry))
    if (!id) continue
    const list = children.get(id.parent) ?? []
    list.push(id)
    children.set(id.parent, list)
  }
  const found = children.get(runner) ?? []
  for (const child of found) found.push(...(children.get(child.pid) ?? []))
  return found
}

// Also find fixture processes adopted before the snapshot or started during shutdown.
function owned(dir: string) {
  const found: Identity[] = []
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const id = identity(Number(entry))
    if (!id) continue
    try {
      const argv = readFileSync(`/proc/${entry}/cmdline`, "utf8")
      if (!argv.includes(dir) && !argv.includes("src/main.ts") && !argv.includes("/chrome.ts")) continue
      const env = readFileSync(`/proc/${entry}/environ`, "utf8").split("\0")
      if (env.some(v => v === `TMPDIR=${dir}` || v.startsWith(`ICHOR_HOME=${dir}/`))) found.push(id)
    } catch {} // Exited during enumeration or belongs to another user.
  }
  return found
}

function survivors(recorded: Identity[]) {
  return recorded.filter(p => identity(p.pid)?.start === p.start)
}

function roots(dir: string) {
  return readdirSync(dir).filter(name => name.startsWith("ichor-phone-"))
}

// --version is findChromium's probe. The real launch never announces a CDP endpoint.
// The child holds no browser pipes and outlives even a failed wrapper.
const fixture = `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs"
if (process.argv.includes("--version")) process.exit(0)
const dir = process.env.TMPDIR
const child = Bun.spawn([process.execPath, "-e", \`
  process.on("SIGTERM", () => {})
  require("node:fs").writeFileSync(process.env.TMPDIR + "/child", String(process.pid))
  setInterval(() => {}, 1000)
\`, dir], { stdout: "ignore", stderr: "ignore" })
while (!existsSync(dir + "/child")) await Bun.sleep(10)
writeFileSync(dir + "/ready", String(process.pid))
while (!existsSync(dir + "/release")) await Bun.sleep(20)
console.error("fixture rejected CDP startup")
process.exit(7)
`

async function scenario(mode: Scenario, dir: string, chrome: string) {
  const home = join(dir, "home")
  mkdirSync(home)
  const cmd = mode === "ordinary" ? [process.execPath, import.meta.path, "ordinary"]
    : [process.execPath, "deploy/phone.ts", "--no-sheet", "--no-webkit"]
  const runner = Bun.spawn(cmd, {
    cwd: repo, stdout: "ignore", stderr: "pipe",
    env: { PATH: process.env.PATH!, TMPDIR: dir, HOME: home, ICHOR_HOME: join(home, "ichor"), ICHOR_CHROME: chrome },
  })
  const errors = new Response(runner.stderr).text()
  let recorded: Identity[] = []
  try {
    await until(() => existsSync(join(dir, "ready")) || runner.exitCode !== null, 75_000, "Fixture never started")
    if (runner.exitCode !== null) throw new Error(await errors)
    assert.equal(roots(dir).length, 1)
    recorded = descendants(runner.pid)
    const marked = (file: string) => recorded.find(p => p.pid === Number(readFileSync(join(dir, file), "utf8")))
    const browser = marked("ready")
    assert.ok(browser && browser.parent === runner.pid)
    assert.equal(marked("child")?.parent, browser.pid)
    const servers = recorded.filter(p => p.parent === runner.pid &&
      readFileSync(`/proc/${p.pid}/cmdline`, "utf8").split("\0").includes("src/main.ts"))
    assert.equal(servers.length, mode === "ordinary" ? 0 : 3)
    console.log(`${mode} before: root=${roots(dir)[0]} servers=${servers.length} browser=${browser.pid} child=${marked("child")!.pid}`)

    if (mode === "SIGTERM" || mode === "SIGINT") process.kill(runner.pid, mode)
    else writeFileSync(join(dir, mode === "ordinary" ? "dispose" : "release"), "")
    let code: number | undefined
    void runner.exited.then(value => { code = value })
    await until(() => code !== undefined, 12_000, `${mode} runner did not exit`)
    await until(() => !survivors(recorded).length, 2_000, "still running").catch(() => {})
    const live = new Set([...survivors(recorded), ...owned(dir)].map(p => p.pid))
    const left = roots(dir)
    console.log(`${mode}: exit=${code} survivors=${live.size} directories=${left.length}`)
    assert.equal(code, { SIGTERM: 143, SIGINT: 130, ordinary: 0, failure: 1 }[mode])
    assert.equal(live.size, 0, `Survivors: ${[...live]}`)
    assert.deepEqual(left, [])
    if (mode === "failure") assert.match(await errors, /fixture rejected CDP startup/)
  } finally {
    if (runner.exitCode === null && !runner.signalCode) runner.kill("SIGKILL")
    await runner.exited
    for (const p of [...recorded, ...owned(dir)]) {
      if (identity(p.pid)?.start !== p.start) continue
      try { process.kill(p.pid, "SIGKILL") } catch {}
    }
    await until(() => !survivors(recorded).length && !owned(dir).length, 3_000, "Fallback cleanup failed")
  }
}

if (process.argv[2] === "ordinary") {
  await ordinary()
} else {
  // TMPDIR can be a noexec memory mount. Keep the executable on /tmp.
  const base = mkdtempSync("/tmp/cleanup-test-")
  try {
    const chrome = join(base, "chrome.ts")
    writeFileSync(chrome, fixture, { mode: 0o755 })
    const failures: unknown[] = []
    for (const mode of ["SIGTERM", "SIGINT", "failure", "ordinary"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `cleanup-${mode}-`))
      try {
        await scenario(mode, dir, chrome)
      } catch (error) {
        failures.push(error)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    if (failures.length) throw new AggregateError(failures, "Phone cleanup failed")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}
