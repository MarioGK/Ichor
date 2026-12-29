import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const root = resolve(import.meta.dir, "../..")
const home = mkdtempSync(join(tmpdir(), "ichor-ship-test-"))
const origin = join(home, "origin.git"), work = join(home, "work"), other = join(home, "other")
const env = {
  HOME: home, TMPDIR: home, PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "Local", GIT_AUTHOR_EMAIL: "local@example.invalid",
  GIT_COMMITTER_NAME: "Local", GIT_COMMITTER_EMAIL: "local@example.invalid",
  ICHOR_URL: "", TSC: join(root, "node_modules/typescript/bin/tsc"), BUN_BIN: process.execPath,
}

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}
const tip = (cwd: string) => git(cwd, "rev-parse", "HEAD")
const write = (name: string, body: string) => writeFileSync(join(work, name), body)
const test = "deploy/tests/late.ts"
const good = "export const value: number = 42\n"

function ship(mode = "") {
  rmSync(join(home, "attempts"), { force: true })
  const remoteBefore = tip(origin)
  const r = spawnSync(process.execPath, ["run", "ship", "Ship local work"], {
    cwd: work, env: { ...env, MODE: mode }, encoding: "utf8", timeout: 45_000,
  })
  assert.ifError(r.error)
  const output = r.stdout + r.stderr
  console.log({ mode, remoteBefore, candidate: tip(work), remoteAfter: tip(origin), shipExit: r.status })
  console.log(output)
  const records = r.stdout.split("\n").filter(line => line.startsWith('{"attempt":')).map(line => JSON.parse(line))
  return { status: r.status, output, records: records.filter(r => r.outcome !== "started") }
}

try {
  git(home, "init", "--bare", "-b", "main", origin)
  git(home, "init", "-b", "main", work)
  git(work, "remote", "add", "origin", origin)
  git(work, "commit", "--allow-empty", "-m", "Seed main")
  git(work, "push", "-u", "origin", "main")
  mkdirSync(join(work, "deploy/tests"), { recursive: true })
  mkdirSync(join(work, "src"))
  mkdirSync(join(work, "node_modules/.bin"), { recursive: true })
  for (const dep of ["@types", "bun-types", "typescript"])
    symlinkSync(join(root, "node_modules", dep), join(work, "node_modules", dep))
  for (const name of ["deploy/ship.ts", "deploy/ship-check.ts", "deploy/release-readiness.ts", "deploy/compiler.ts", "deploy/file-lock.ts", "tsconfig.json"]) {
    if (existsSync(join(root, name))) copyFileSync(join(root, name), join(work, name))
  }
  write(".gitignore", "node_modules/\n.cache/\n")
  write("package.json", JSON.stringify({ type: "module", scripts: { starts: "sh starts.sh", ship: "bun deploy/ship.ts" } }))
  write("starts.sh", `if [ "$MODE" = startup ] && [ -f "$HOME/started" ]; then echo 'final startup refused'; exit 1; fi
if [ "$MODE" = startup ]; then touch "$HOME/started"; fi
exit 0
`)
  write("src/main.ts", good)
  write(test, good)
  // Interpose only inside this clone. Successful runs always invoke the installed compiler.
  writeFileSync(join(work, "node_modules/.bin/tsc"), `#!/bin/sh
set -eu
git rev-parse HEAD >> "$HOME/attempts"
for arg in "$@"; do
  case "$arg" in *.tsbuildinfo) info="$arg" ;; esac
done
case "$MODE" in
  save) "$BUN_BIN" "$TSC" "$@"; cp "$info" "$HOME/saved"; exit 0 ;;
  stale) cp "$HOME/saved" "$info"; exit 0 ;;
  unavailable) echo 'compiler unavailable' >&2; exit 75 ;;
  empty) exit 0 ;;
  transient)
    test "$(git --git-dir="$HOME/origin.git" rev-parse HEAD)" = "$(cat "$HOME/expected")"
    if [ "$(wc -l < "$HOME/attempts")" -eq 1 ]; then echo 'try again' >&2; exit 75; fi ;;
  dirty) touch unexpected ;;
  moved) git commit -q --allow-empty -m moved ;;
esac
exec "$BUN_BIN" "$TSC" "$@"
`, { mode: 0o755 })

  assert.equal(ship().status, 0)
  const base = tip(work)
  assert.equal(tip(origin), base)
  git(home, "clone", origin, other)
  write("src/local.ts", good)
  git(work, "add", ".")
  git(work, "commit", "-m", "Local divergence")
  const before = tip(work)
  writeFileSync(join(other, test), 'export const value: number = "late"\n')
  git(other, "commit", "-am", "Break only the test")
  git(other, "push", "origin", "main")
  const late = tip(other)
  const broken = ship()
  const rebased = tip(work)
  assert.notEqual(rebased, before)
  assert.equal(git(work, "rev-parse", "HEAD^"), late)
  // Also run on the old command, which has no helper or compiler records.
  const diagnosis = spawnSync(process.execPath, ["x", "tsc", "--noEmit", "--pretty", "false"], {
    cwd: work, env: { ...env, MODE: "diagnose" }, encoding: "utf8", timeout: 45_000,
  })
  assert.ifError(diagnosis.error)
  console.log({ rebased, compilerExit: diagnosis.status, stdout: diagnosis.stdout, stderr: diagnosis.stderr })
  assert.ok(diagnosis.status === 1 || diagnosis.status === 2)
  assert.match(diagnosis.stdout, /deploy\/tests\/late.ts.*error TS2322/)
  if (tip(origin) !== late) {
    assert.equal(broken.status, 0)
    assert.equal(tip(origin), rebased)
    assert.fail(`ship pushed a rebased deploy/tests error: ${late} -> ${rebased}`)
  }
  assert.notEqual(broken.status, 0)
  assert.match(broken.output, /deploy\/tests\/late.ts.*error TS2322/)
  assert.equal(broken.records[0].sha, rebased)
  assert.equal(broken.records[0].outcome, "blocked")
  assert.ok(broken.records[0].exit > 0)

  write(test, good)
  const compiler = join(work, "node_modules/.bin/tsc")
  renameSync(compiler, compiler + ".missing")
  const missing = ship()
  assert.notEqual(missing.status, 0)
  assert.equal(missing.records.length, 3)
  assert.ok(missing.records.every(r => r.exit === "unavailable"))
  assert.equal(tip(origin), late)
  renameSync(compiler + ".missing", compiler)
  for (const mode of ["startup", "unavailable", "empty", "dirty", "moved"]) {
    const prior = tip(work)
    const run = ship(mode)
    assert.notEqual(run.status, 0, mode)
    assert.equal(tip(origin), late, mode)
    assert.ok(run.records.every(r => r.outcome !== "passed"))
    if (mode === "startup") assert.match(run.output, /final startup refused/)
    if (mode === "unavailable" || mode === "empty") {
      assert.equal(run.records.length, 3)
      assert.match(run.output, /Retrying verification/)
      assert.ok(run.records.every(r => r.sha === prior && r.exit === (mode === "empty" ? 0 : 75)))
    }
    if (mode === "dirty") {
      assert.match(run.output, /Dirty candidate/)
      rmSync(join(work, "unexpected"))
    }
    if (mode === "moved") {
      assert.notEqual(tip(work), prior)
      assert.match(run.output, /HEAD changed/)
    }
  }

  const config = readFileSync(join(work, "tsconfig.json"), "utf8")
  write("tsconfig.json", JSON.stringify({ ...JSON.parse(config), exclude: ["deploy/tests"] }))
  assert.match(ship().output, /Root tsconfig missed: deploy\/tests\/late.ts/)
  assert.equal(tip(origin), late)
  write("tsconfig.json", config)
  // Reject a verified push on the server, then replay its real compiler output.
  const hook = join(origin, "hooks/pre-receive")
  writeFileSync(hook, "#!/bin/sh\necho refused-by-remote >&2\nexit 1\n", { mode: 0o755 })
  const rejected = ship("save")
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.output, /refused-by-remote/)
  assert.equal(rejected.records[0].outcome, "passed")
  assert.equal(rejected.records[0].sha, tip(work))
  assert.equal(tip(origin), late)
  rmSync(hook)
  const stale = ship("stale")
  assert.notEqual(stale.status, 0)
  assert.match(stale.output, /stale TypeScript proof/)
  assert.equal(stale.records[0].sha, rejected.records[0].sha)
  assert.equal(tip(origin), late)
  writeFileSync(join(home, "expected"), late)
  const fixed = ship("transient")
  assert.equal(fixed.status, 0)
  assert.deepEqual(fixed.records.map(r => r.outcome), ["inconclusive", "passed"])
  const pass = fixed.records[1]
  assert.match(pass.command, /^bun x tsc --noEmit/)
  assert.notEqual(pass.command, rejected.records[0].command)
  assert.equal(pass.exit, 0)
  assert.equal(pass.sha, tip(work))
  assert.equal(tip(origin), pass.sha)
  assert.deepEqual(readFileSync(join(home, "attempts"), "utf8").trim().split("\n"), [pass.sha, pass.sha])
  // A resolved integration already includes main. Replaying local patches
  // would discard its resolution or reintroduce a conflict.
  git(other, "pull", "--ff-only")
  write("src/shared.ts", "export const value = 1\n")
  git(work, "add", ".")
  git(work, "commit", "-m", "Local change")
  writeFileSync(join(other, "src/shared.ts"), "export const value = 2\n")
  git(other, "add", ".")
  git(other, "commit", "-m", "Concurrent change")
  git(other, "push", "origin", "main")
  git(work, "fetch", "origin")
  git(work, "merge", "-X", "ours", "--no-edit", "origin/main")
  const integrated = tip(work)
  assert.equal(ship().status, 0)
  assert.equal(tip(origin), integrated)
  console.log("Shipped the verified merge without replaying its resolved conflicts.")
  console.log(`Rejected ${rebased} after rebase. Pushed checked commit ${pass.sha}.`)
} finally {
  rmSync(home, { recursive: true, force: true })
}
