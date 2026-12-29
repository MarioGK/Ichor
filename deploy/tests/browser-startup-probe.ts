import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRow } from "../browser-startup-probe.ts"

const sentinel = "private-observation-sentinel"
const marker = "Chromium try-own passed: HTTP and WebSocket read-only, signed in, revoked 401, signed-out hard fault, cleanup."
const [action, bin] = process.argv.slice(2)
if (action === "--fixture" && bin) {
  const { byAgent } = await import("../../src/servers.ts")
  const { runBrowserLocally } = await import("../../src/tryout.ts")
  byAgent.run = async (_, __, env) => {
    env.ICHOR_CHROME = bin
    if (bin.endsWith("/chromium")) {
      env.ICHOR_CHROME = bin + ".rejected"
      env.PATH = tmpdir() + ":" + process.env.PATH
    }
    env.TMPDIR = tmpdir()
    env.XDG_RUNTIME_DIR = tmpdir()
    return undefined
  }
  const result = await runBrowserLocally({ url: "http://127.0.0.1/", cookie: "sid=" + sentinel, totalMs: 4000 })
  console.error(sentinel)
  if (result.ok || result.noChrome) process.exit(53)
  // This fixture's success is an expected startup rejection. Exercise both test exit paths.
  if (process.argv[4] === "accept") console.log(marker)
  else process.exit(37)
} else {
  const root = mkdtempSync(join(tmpdir(), sentinel + "-"))
  const runner = join(import.meta.dir, "../browser-release-check.ts")
  const cases = {
    exit: "exit 41",
    chromium: "exit 41",
    "headless-library": 'echo "error while loading shared libraries: $0" >&2; exit 127',
    closed: "exec 2>&-; exec sleep 60",
    timeout: "exec sleep 60",
    socket: 'echo "Socket path too long: $profile" >&2; exit 42',
  }
  async function run(kind: keyof typeof cases, observe: boolean, accept = false, brokenSink = false) {
    const dir = mkdtempSync(join(root, "case-"))
    const executable = join(dir, kind)
    if (kind === "chromium") writeFileSync(executable + ".rejected",
      `#!/bin/sh\necho "error while loading shared libraries: ${sentinel}" >&2\nexit 127\n`, { mode: 0o700 })
    if (brokenSink) mkdirSync(join(dir, "startup.jsonl"))
    writeFileSync(executable, `#!/bin/sh
if [ "$1" = --version ]; then
  echo probe >> "$0.calls"
  echo "${sentinel}"
  exit 0
fi
for arg do
  case "$arg" in
    --user-data-dir=*) profile=\${arg#*=} ;;
    --remote-debugging-port=0) port=yes ;;
    --headless=new) full=yes ;;
  esac
done
[ -d "$profile" ] && [ "$port" = yes ] && [ "$XDG_RUNTIME_DIR" = "$TMPDIR" ] || exit 52
echo "launch $full" >> "$0.calls"
echo "$$" > "$0.pid"
printf %s "$profile" > "$0.profile"
echo "${sentinel} $profile https://invalid.example/?cookie=${sentinel}" >&2
${cases[kind]}
`, { mode: 0o700 })
    const cmd = [process.execPath, import.meta.path, "--fixture", executable, accept ? "accept" : "reject"]
    const prefix = [process.execPath, runner, "--observe", "diagnostic-loaded", "deploy/tests/try-own.ts"]
    const child = Bun.spawn(observe ? [...prefix, ...cmd] : cmd, {
      env: { ...process.env, HOME: dir, TMPDIR: dir, ICHOR_HOME: dir, ICHOR_TEST: "1" },
      stdout: "pipe", stderr: "pipe",
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    // The fixture can claim success without opening a browser. Its original
    // exit is retained, but an incomplete diagnostic must fail closed.
    assert.equal(code, accept ? (observe ? 1 : 0) : 37)
    assert.ok(readFileSync(executable + ".calls", "utf8").trim() === (kind === "headless-library" ? "probe\nlaunch" : "probe\nlaunch yes"))
    assert.ok(!existsSync(readFileSync(executable + ".profile", "utf8")))
    const pid = Number(readFileSync(executable + ".pid", "utf8"))
    assert.ok(Number.isSafeInteger(pid) && pid > 1)
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
    if (!observe) { assert.ok(err.includes(sentinel)); return }
    assert.ok(!(out + err).includes(sentinel) && !/https?:|cookie=|\//.test(out + err))
    assert.equal(err.length, 0)
    const record = JSON.parse(out)
    assert.equal(record.exit, accept ? 0 : 37)
    if (accept) assert.equal(record.evidence, "incomplete")
    assert.equal(record.test, "try-own")
    assert.equal(record.mode, "loaded")
    assert.equal(record.attempt, 1)
    if (brokenSink) { assert.equal(record.observation, null); return }
    const row = record.observation
    assert.ok(row)
    assert.equal(row.source, kind === "chromium" ? "path" : "override")
    if (kind === "chromium") {
      assert.equal(row.rejected, 1)
      assert.equal(row.rejectedVersion, "library")
    }
    assert.equal(row.family, kind === "headless-library" ? "shell" : "full")
    assert.equal(row.version, "passed")
    assert.equal(row.spawn, "started")
    assert.equal(row.profile, "writable")
    assert.equal(row.runtime, "writable")
    assert.ok(row.socketBytes > 0)
    assert.equal(row.endpointMs, null)
    assert.equal(row.stage, kind === "closed" ? "stderr-eof" : kind === "timeout" ? "timeout" : "early-exit")
    if (kind === "closed" || kind === "timeout") {
      assert.equal(row.termination, "during-cleanup")
      assert.ok(row.signal)
      if (kind === "timeout") assert.ok(row.timeoutMs > 0)
      else assert.equal(row.timeoutMs, null)
    } else {
      assert.equal(row.stderr, "eof")
      assert.equal(row.exit, kind === "headless-library" ? 127 : kind === "socket" ? 42 : 41)
    }
    assert.equal(row.libraries, kind === "headless-library" ? "missing" : null)
    assert.equal(row.hint, kind === "headless-library" ? "library" : kind === "socket" ? "socket-length" : null)
  }
  try {
    const bad = safeRow({ signal: "SIG" + sentinel, stage: sentinel, exit: Infinity, cookie: sentinel, files: -1 })
    assert.ok(Object.values(bad).every(value => value === null))
    for (const accept of [false, true]) {
      await run("exit", false, accept)
      await run("exit", true, accept)
      await run("exit", true, accept, true)
    }
    for (const kind of ["chromium", "headless-library", "closed", "timeout", "socket"] as const) await run(kind, true)
    console.log("Version, launch, dependency, exit, EOF, timeout, socket, cleanup, private output and unchanged test exits verified.")
  } finally { rmSync(root, { recursive: true, force: true }) }
}
