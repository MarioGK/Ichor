/** Exercise the command as a black box. Only --repeat and --historical need a real browser. */
import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dir, "../..")
const before = "013e7f87d6a6019e0794bccec2dfc237756d23c342772b3654483f94a7a7f73f"
const test = "deploy/tests/chat-width.ts"
const mode = process.argv[2]
// TMPDIR is sometimes mounted noexec by the test host.
const base = mkdtempSync("/tmp/width-driver-")

// Check detached groups too. startIchor strips the environment except for its
// dedicated home. A live child still has that address even after unlink.
function survivors(dir: string) {
  const pids: number[] = []
  for (const pid of readdirSync("/proc").filter(x => /^\d+$/.test(x))) {
    try {
      const vars = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")
      if (vars.includes("TMPDIR=" + dir) || vars.some(v => v.startsWith("ICHOR_HOME=" + dir + "/"))) pids.push(Number(pid))
    } catch { /* exited or belongs to someone else */ }
  }
  return pids
}

async function command(cwd: string, chrome: string, label: string, limit: number) {
  const dir = join(base, label)
  mkdirSync(dir)
  const start = Date.now()
  const proc = Bun.spawn([process.execPath, test], {
    cwd, detached: true, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ICHOR_CHROME: chrome, TMPDIR: dir, HOME: base, WIDTH_TRACE: join(base, label + ".trace") },
  })
  const interrupt = () => proc.kill("SIGTERM")
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)
  let expired = false
  const timer = setTimeout(() => {
    expired = true
    proc.kill("SIGTERM")
  }, limit)
  const force = setTimeout(() => {
    for (const pid of survivors(dir)) {
      try { process.kill(pid, "SIGKILL") } catch {}
    }
    if (proc.exitCode === null) proc.kill("SIGKILL")
  }, limit + 5_000)
  try {
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const elapsed = Date.now() - start
    console.log(label, "exit", code, elapsed + "ms")
    console.log(out.trim())
    if (err) console.log(err.trim().slice(0, 1000))
    const until = Date.now() + 1_500
    let alive = survivors(dir)
    while (alive.length && Date.now() < until) {
      await Bun.sleep(50)
      alive = survivors(dir)
    }
    for (const pid of alive) {
      try { process.kill(pid, "SIGKILL") } catch {}
    }
    assert.deepEqual(alive, [], "surviving owned processes " + alive.join(","))
    assert.deepEqual(readdirSync(dir).filter(name => /^(ichor-chat-width-|chrome-)/.test(name)), [])
    assert(!expired && elapsed < limit, label + " exceeded external deadline")
    console.log(label, "no surviving processes or profiles")
    return { code, out, err }
  } finally {
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
    clearTimeout(timer)
    clearTimeout(force)
  }
}

async function failure(stall: boolean) {
  const label = stall ? "stall" : "early-exit"
  const bin = join(base, label + ".sh")
  writeFileSync(bin, `#!/bin/sh
echo "$$ $1" >> "$WIDTH_TRACE"
if [ "$1" = --version ]; then
  echo 'Chromium 124.0.0.0'
  exit 0
fi
${stall ? `trap 'wait; exit 143' TERM
sleep 120 &
echo "$! child" >> "$WIDTH_TRACE"
wait` : "exit 23"}
`, { mode: 0o700 })
  const { code, err } = await command(root, bin, label, stall ? 40_000 : 28_000)
  assert.equal(code, 2)
  assert.match(err, /infrastructure engine=chromium stage=browser-launch .*elapsed=\d+ms/)
  assert.match(err, stall ? /deadline/ : /Chromium exited early/)
  const trace = readFileSync(join(base, label + ".trace"), "utf8")
  assert.match(trace, / --version\n/)
  assert.match(trace, / --headless=new\n/)
  if (stall) assert.match(trace, / child\n/)
  for (const line of trace.trim().split("\n")) {
    const pid = Number(line.split(" ")[0])
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "stand-in or child survived")
  }
}

function historicalTree() {
  const tree = join(base, "before")
  mkdirSync(tree)
  const archive = join(base, "before.tar")
  for (const args of [["git", "archive", "-o", archive, before], ["tar", "-xf", archive, "-C", tree]]) {
    const result = Bun.spawnSync(args, { cwd: root, timeout: 30_000 })
    assert.equal(result.exitCode, 0, args[0] + " failed")
  }
  // phone.ts derives REPO from import.meta.dir. Copy it, never symlink it.
  // Keep the old data module (identical little dataset, compatible status imports).
  for (const file of ["phone", "phone-lifecycle", "phone-webkit", "phone-weight", "phone-interactions",
    "phone-share", "phone-editor", "phone-sheet-layout", "logo-shots", "side"]) {
    const path = "deploy/" + file + ".ts"
    copyFileSync(join(root, path), join(tree, path))
  }
  copyFileSync(join(root, test), join(tree, test))
  symlinkSync(realpathSync(join(root, "node_modules")), join(tree, "node_modules"), "dir")
  console.log("Historical page", before)
  return tree
}

type Reading = { widths: Record<string, string>; overflow: Record<string, string>; faults: string[] }

function readings(out: string, engine: string, historical: boolean) {
  const expected = new Set(["390x844 closed", "390x544 open", "360x640 closed", "360x340 open", "1440x900 closed"])
  let local = false
  for (const line of out.split("\n")) {
    if (!line.startsWith("engine=" + engine + " stage=measurement ")) continue
    const match = /viewport=(\S+) keyboard=(\S+) elapsed=\d+ms scrollWidth\/clientWidth (.+)$/.exec(line)
    assert(match, "incomplete measurement")
    const key = match[1] + " " + match[2]
    assert(expected.delete(key), "unexpected measurement " + key)
    const { widths, overflow, faults } = JSON.parse(match[3]!) as Reading
    const width = match[1]!.split("x")[0]!
    for (const selector of ["html", "body", ".chatpane", ".chatpane .scroller", ".chatpane .chat", ".gchat-stream",
      '[data-msg="width-word"] .md > p', '[data-msg="width-word"] .gchat-signs', '[data-msg="width-table"] .gchat-sign',
      '[data-msg="width-word"] .gchat-sign', '[data-msg="width-word"] .gchat-sign:nth-child(2)',
      '[data-msg="width-table"] .md-table-wrap', '[data-msg="width-chart"] .md-chart']) {
      assert.match(widths[selector] ?? "", /^[1-9]\d*\/[1-9]\d*$/, "missing width " + selector)
    }
    assert(!faults.some(f => /missing|hidden|unexpected viewport/i.test(f)), "invalid fixture " + key + " " + faults.join(", "))
    if (!historical) {
      assert.deepEqual(faults, [])
      assert.equal(widths.html, width + "/" + width)
      for (const ratio of Object.values(widths)) {
        const [scroll, client] = ratio.split("/")
        assert.equal(scroll, client)
      }
    } else {
      console.log(engine, key, "document", widths.html)
      for (const [selector, ratio] of Object.entries(overflow)) {
        const [scroll, client] = ratio.split("/").map(Number)
        if (width !== "1440" && selector.startsWith('[data-msg="width-') && scroll! > client! && client! > 0
          && faults.some(f => f.includes(" " + ratio + " bounds"))) {
          console.log(engine, key, "local overflow", selector, ratio)
          local = true
        }
      }
    }
  }
  assert.equal(expected.size, 0, "missing " + [...expected].join(", "))
  return local
}

// The proof home has no login environment. Playwright's full Chrome also
// links CUPS, which may be installed outside the system nix-ld library set.
function chromiumLibraries() {
  const lib = "/run/current-system/sw/share/nix-ld/lib"
  if (!existsSync(join(lib, "ld.so"))) return
  process.env.NIX_LD ||= join(lib, "ld.so")
  const paths = new Set((process.env.NIX_LD_LIBRARY_PATH || lib).split(":"))
  paths.add(lib)
  if (![...paths].some(path => existsSync(join(path, "libcups.so.2")))) {
    const cups = readdirSync("/nix/store").find(name =>
      name.includes("-cups-") && existsSync(join("/nix/store", name, "lib/libcups.so.2")))
    if (cups) paths.add(join("/nix/store", cups, "lib"))
  }
  process.env.NIX_LD_LIBRARY_PATH = [...paths].join(":")
}

async function real(historical: boolean) {
  const bin = process.env.ICHOR_CHROME?.trim()
  assert(bin, "Set ICHOR_CHROME to the installed Chromium executable")
  const chrome = resolve(bin)
  // Keep the selected launcher name (headless shell uses different flags).
  realpathSync(chrome)
  // Bun.spawn defaults to the environment at Bun startup. Both the version
  // probe and ChromiumBrowser.launch must inherit these paths from command().
  chromiumLibraries()
  const cwd = historical ? historicalTree() : root
  for (let i = 1; i <= (historical ? 1 : 3); i++) {
    const { code, out, err } = await command(cwd, chrome, "run-" + i, 165_000)
    assert.equal(code, historical ? 1 : 0)
    assert.doesNotMatch(err, /infrastructure|timeout|deadline/i)
    assert(out.includes(historical ? "chromium layout failure" : "chromium passed"))
    const local = readings(out, "chromium", historical)
    if (historical) {
      assert(local, "no measured Chromium phone overflow")
      console.log("Original 392/390 document fixture unproven. Local overflow is separate.")
    }
    assert.match(out, /^webkit (unavailable|passed|layout failure)$/m)
    if (!out.includes("webkit unavailable")) readings(out, "webkit", historical)
    assert.match(out, /^Physical iPhone Safari untested$/m)
  }
}

try {
  if (mode === "--repeat" || mode === "--historical") await real(mode === "--historical")
  else {
    assert(!mode, "Use --repeat or --historical")
    await failure(false)
    await failure(true)
  }
} finally {
  rmSync(base, { recursive: true, force: true })
}
