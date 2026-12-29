/** Exercise the local fd 3 program, including Chromium's scoped Unix socket. */
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { byAgent, run } from "../../src/servers.ts"
import { runBrowserLocally } from "../../src/tryout.ts"

// The before run can include the portable observer for first-attempt evidence.
// Both checkouts must open and inspect the real page even without it.
const companion = join(import.meta.dir, "../browser-startup-probe.ts")
const probe: typeof import("../browser-startup-probe.ts") | undefined =
  existsSync(companion) ? await import(companion) : undefined

function need(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

const root = mkdtempSync(join(tmpdir(), "startup-"))
const previous = byAgent.run
const sentinel = "private-startup-sentinel"

const selected = join(root, "selected")

function select(temp: string, executable?: string) {
  byAgent.run = async (server, script, env, input, ms, recheck) => {
    env.TMPDIR = temp
    if (executable) {
      env.ICHOR_CHROME = executable
      return undefined
    }
    // Export after the login shell has initialized, just like the fixtures.
    if (process.env.ICHOR_CHROME) env.ICHOR_CHROME = process.env.ICHOR_CHROME
    // A source label such as "path" can cover several binaries. Record the
    // actual choice inside the private test root, even on an early exit.
    rmSync(selected, { force: true })
    const anchor = "const chromeBin = findChrome()"
    const observed = script.replace(anchor, () =>
      anchor + `\nif (chromeBin) await Bun.write(${JSON.stringify(selected)}, chromeBin)`)
    delete byAgent.run
    return run(server, observed, env, input, ms, recheck)
  }
}

// Observe the live socket, since the probe estimates its name before launch.
// Keep the private target in memory. Only its byte count goes in the report.
function liveSocket(root: string) {
  try {
    const profiles = readdirSync(root).filter(name => name.startsWith("ichor-tryout-"))
    if (profiles.length !== 1) return
    const link = join(root, profiles[0]!, "SingletonSocket")
    const target = readlinkSync(link)
    if (statSync(link).isSocket() && realpathSync(link).startsWith(realpathSync(root) + "/")) {
      return target
    }
  } catch { return }
}

async function compare(storage: string) {
  let socket: string | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      socket ??= liveSocket(storage)
      return new Response("<!doctype html><main>Browser startup reached the test page.</main>",
        { headers: { "content-type": "text/html; charset=utf-8" } })
    },
  })
  const originalSpawn = Bun.spawn
  const receipt = join(root, "startup.jsonl")
  let control: string | undefined
  try {
    control = mkdtempSync("/var/tmp/ichor-control-")
    const short = join(control, "t")
    symlinkSync(storage, short)
    // On Linux the profile link still fits (70 + 36 bytes), while the
    // scoped directory used for the actual bind takes the name past 107.
    const long = short.padEnd(70, "x")
    symlinkSync(storage, long)
    probe?.useImageChromium()
    probe?.install(receipt)
    let selection: unknown
    let executable: string | undefined
    // Two spellings of the same directory. Keep HOME, browser discovery and page fixed.
    for (const temp of [short, long]) {
      rmSync(receipt, { force: true })
      socket = undefined
      select(temp)
      const result = await runBrowserLocally({
        url: `http://127.0.0.1:${server.port}/`, totalMs: 15_000, retries: 0,
        look: { path: "/", words: "Browser startup reached the test page" },
      })
      const label = temp === short ? "short" : "long"
      let row: Record<string, unknown> | undefined
      if (probe && existsSync(receipt)) {
        const lines = readFileSync(receipt, "utf8").trim().split("\n")
        need(lines.length === 1, "Expected exactly one observed launch")
        row = probe.safeRow(JSON.parse(lines[0]!))
        console.log(JSON.stringify({ temp: label, observation: row }))
      }
      need(result.ok || !result.noChrome, row?.version ? "Chromium version check failed" : "Required full Chromium not found")
      need(existsSync(selected), "Missing Chromium selection")
      const bin = readFileSync(selected, "utf8")
      executable ??= bin
      need(bin && bin === executable, "Chromium executable changed between controls")
      if (probe) {
        need(row, "Missing first-attempt startup observation")
        need(row.family !== "shell", "Required full Chromium not found (headless shell only)")
        need(row.version === "passed" && row.spawn === "started" && row.family === "full",
          "The singleton regression requires full Chromium")
        if (temp === short) selection = row.source
        need(selection && selection === row.source, "Browser source changed between controls")
        need(row.connectedMs !== null, label + " TMPDIR failed before the DevTools connection")
      } else if (!result.ok) {
        console.log(label, result.why === "The browser stopped before it was ready."
          ? "startup-early-exit" : result.why === "The browser did not start in time." ? "startup-timeout" : "failed")
      }
      need(result.ok && result.tried.how === "browser", label + " TMPDIR failed to start Chromium")
      for (const what of ["page", "look"]) {
        need(result.tried.checks.some(c => c.what === what && c.ok), label + " browser page check failed")
      }
      if (process.platform === "linux") {
        need(socket, "Missing private Chromium singleton socket")
        const socketBytes = Buffer.byteLength(socket)
        need(socketBytes < 108, "The live socket is too long")
        console.log(label, "live socket bytes", socketBytes)
        if (temp === short) {
          const projected = socketBytes + Buffer.byteLength(long) - Buffer.byteLength(short)
          console.log("same scoped socket under long TMPDIR in bytes", projected)
          need(projected >= 108, "Control did not exercise the Linux socket limit")
        } else {
          need(!existsSync(dirname(dirname(dirname(socket)))), "Successful launch left its socket alias behind")
        }
      }
      need(!readdirSync(storage).some(n => n.startsWith("ichor-tryout-")), "Profile survived browser exit")
      console.log(label, "TMPDIR: Chromium reached the page and removed its profile")
    }
  } finally {
    Reflect.set(Bun, "spawn", originalSpawn)
    server.stop(true)
    if (control) rmSync(control, { recursive: true, force: true })
  }
}

async function setupFailure(temp: string, mode: "profile-create" | "spawn") {
  const bin = join(root, mode)
  writeFileSync(bin, `#!/bin/sh
[ "$1" = --version ] || exit 42
rm "$0"
`, { mode: 0o700 })
  const blocked = join(root, sentinel)
  writeFileSync(blocked, "a file, not a directory")
  select(mode === "profile-create" ? blocked : temp, bin)
  const result = await runBrowserLocally({ url: "http://127.0.0.1/", totalMs: 4_000, cookie: "sid=" + sentinel })
  need(!existsSync(bin), "The selected executable was not probed")
  need(!result.ok && !result.noChrome && result.why === `Browser startup failed (${mode}).`, "Unexpected or private setup error")
  need(!readdirSync(temp).some(n => n.startsWith("ichor-tryout-")), "Profile survived a setup failure")
  console.log(mode, "explicit safe failure, no profile left")
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return false; throw e }
}

async function failure(temp: string, mode: "exit" | "timeout") {
  const bin = join(root, mode)
  writeFileSync(bin, `#!/bin/sh
if [ "$1" = --version ]; then echo probe >> "$0.calls"; exit 0; fi
for arg do
  case "$arg" in
    --user-data-dir=*) profile=\${arg#*=} ;;
    --remote-debugging-port=0) port=yes ;;
  esac
done
[ -d "$profile" ] && [ "$port" = yes ] || exit 41
[ "$TMPDIR" -ef "$(dirname "$profile")" ] || exit 42
echo launch >> "$0.calls"
printf %s "$profile" > "$0.profile"
printf %s "$TMPDIR" > "$0.temp"
echo $$ > "$0.pid"
echo "${sentinel} $profile" >&2
${mode === "exit" ? "exit 37" : `(trap '' TERM; exec sleep 45) &
echo $! > "$0.child"
wait`}
`, { mode: 0o700 })
  select(temp, bin)
  const start = Date.now()
  const result = await runBrowserLocally({ url: "http://127.0.0.1/", totalMs: 4000, cookie: "sid=" + sentinel })
  need(Date.now() - start < 15_000, "Startup exceeded cleanup budget")
  const read = (suffix: string) => readFileSync(bin + "." + suffix, "utf8").trim()
  need(read("calls") === "probe\nlaunch", "Expected one version probe and one launch")
  need(!result.ok && !result.noChrome, "Launch failure reported as missing or successful")
  need(result.why === (mode === "exit" ? "The browser stopped before it was ready." : "The browser did not start in time."),
    "Unexpected or private startup error")
  need(!JSON.stringify(result).includes(sentinel), "Private startup data escaped")
  const alias = read("temp")
  const socket = join(alias, ".org.chromium.Chromium.scoped_dir.XXXXXX", "SingletonSocket")
  need(Buffer.byteLength(socket) < (process.platform === "darwin" ? 104 : 108), "Socket name still too long")
  need(!existsSync(dirname(alias)), "Socket alias directory survived cleanup")
  const profile = read("profile")
  need(dirname(profile) === temp && !existsSync(profile), "Profile escaped isolation or survived failed launch")
  for (const file of mode === "exit" ? ["pid"] : ["pid", "child"]) {
    const pid = Number(read(file))
    need(Number.isSafeInteger(pid) && pid > 1, "Invalid fixture PID")
    for (const end = Date.now() + 2000; alive(pid) && Date.now() < end;) await Bun.sleep(20)
    need(!alive(pid), "Fixture process survived cleanup")
  }
  console.log(mode, "explicit safe failure, owned processes and directories removed")
}

try {
  const long = mkdtempSync(join(root, "nested-".repeat(16)))
  await compare(long)
  await setupFailure(long, "profile-create")
  await setupFailure(long, "spawn")
  await failure(long, "exit")
  await failure(long, "timeout")
} finally {
  if (previous) byAgent.run = previous
  else delete byAgent.run
  rmSync(root, { recursive: true, force: true })
}
