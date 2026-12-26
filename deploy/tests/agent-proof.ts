/** Exercise the real proof runner against a throwaway repository and two local workshops. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project, Server } from "../../src/types.ts"

const root = process.env.ICHOR_AGENT_PROOF_FIXTURE
if (!root) {
  const tmp = mkdtempSync("/tmp/ichor-agent-proof-")
  let code = 1
  try {
    // Git and Bash may live in a system profile. Keep the host tools, excluding real T3 installations.
    const dirs = (process.env.PATH ?? "").split(":").filter(dir => dir.startsWith("/") && !existsSync(join(dir, "t3")))
    symlinkSync(process.execPath, join(tmp, "bun"))
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: {
        HOME: tmp, ICHOR_HOME: join(tmp, "store"), ICHOR_TEST: "1", ICHOR_REPO: join(tmp, "repo"),
        ICHOR_AGENT_PROOF_FIXTURE: tmp, PATH: [tmp, ...dirs].join(":"),
      },
      stdout: "inherit", stderr: "inherit",
    })
    code = await child.exited
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
  }
  process.exit(code)
}
assert(root.startsWith("/tmp/ichor-agent-proof-") && process.env.HOME === root)
const { prove } = await import("../../src/proving.ts")
const { save, show } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { takeShop, shopJobs } = await import("../../src/shop.ts")
const { read } = await import("../../src/media.ts")
const repo = join(root, "repo")
const host = join(root, "agent")
const runtime = join(host, ".t3")
const binary = join(runtime, "runtime/versions/test/t3")
const mode = join(root, "mode")
const trace = join(root, "trace")
mkdirSync(join(repo, "deploy"), { recursive: true })
mkdirSync(join(root, "ordinary"))
mkdirSync(dirname(binary), { recursive: true })
mkdirSync(join(runtime, "userdata"))
writeFileSync(join(host, ".gitconfig"), "[user]\nname = Private\n")
const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") })
endpoint.unref()
writeFileSync(join(runtime, "userdata/server-runtime.json"), JSON.stringify({ serverVersion: "test", port: endpoint.port }, null, 2))
writeFileSync(binary, `#!${Bun.which("bash")}
set -eu
case "$1 \${2:-}" in
  "--version ") echo test ;;
  "mcp url") echo '{"url":"http://127.0.0.1:${endpoint.port}/mcp"}' ;;
  "project add"|"thread show"|"project remove")
    [[ "$T3CODE_HOME" = "${runtime}" && "$GIT_CONFIG_GLOBAL" = /dev/null ]]
    [[ "$HOME" = "${host}"/ichor/proofs/home-*/tmp/ichor-ask-real-*/home ]]
    [[ "$ICHOR_HOME" = "\${HOME%/home}/ichor" && -d "$HOME/repo/.git" ]]
    [[ "$(readlink -f "$0")" = "${binary}" ]]
    printf '%s %s\\n' "$1" "$2" >> "${trace}"
    if [[ "$1" = thread ]]; then
      case "$(cat "${mode}")" in
        claude|mixed) echo '{"thread":{"status":"failed"},"error":"Claude API rate limit reached. Try again later.","messages":[{"text":"HTTP 429 monthly spending limit token=private12345"}]}' ;;
        claude-only) echo '{"thread":{"status":"failed"},"error":"Claude API rate limit reached. Try again later."}' ;;
        limit|limit-missing|limit-cleanup) echo '{"thread":{"status":"failed"},"error":{"message":"HTTP 429 monthly spending limit token=private12345"}}' ;;
        failed) echo '{"thread":{"status":"failed"},"error":{"message":"unexpected failure"},"messages":[{"text":"Claude API rate limit reached. Try again later. HTTP 429 monthly spending limit"}]}' ;;
        done-no-ask) echo '{"thread":{"status":"completed"}}' ;;
      esac
    fi
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })

// Like q14, lose T3 and TMPDIR when entering the second HOME. Its compact
// sed pattern misses the formatted JSON, so even raw observation and removal
// need the fallback executable after bash -lc.
writeFileSync(join(repo, "deploy/ask-real.ts"), `
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import assert from "node:assert/strict"
const { HOME, PATH, ICHOR_HOME, T3CODE_HOME } = process.env
if (!process.env.ICHOR_ASK_REAL_CHILD) {
  assert(HOME.startsWith("${host}/ichor/proofs/home-"))
  assert.equal(ICHOR_HOME, HOME + "/ichor")
  assert.equal(tmpdir(), HOME + "/tmp")
  assert.equal(T3CODE_HOME, "${runtime}")
  const dir = mkdtempSync(tmpdir() + "/ichor-ask-real-")
  mkdirSync(dir + "/home")
  mkdirSync(dir + "/ichor")
  const p = Bun.spawnSync([process.execPath, import.meta.path], {
    env: { PATH, T3CODE_HOME, HOME: dir + "/home", ICHOR_HOME: dir + "/ichor", ICHOR_ASK_REAL_CHILD: "1" },
    stdout: "inherit", stderr: "inherit",
  })
  rmSync(dir, { recursive: true })
  process.exit(p.exitCode)
}
const mode = readFileSync("${mode}", "utf8")
function cli(command) {
  const script = 'set -e; shopt -q login_shell; git init -q "$HOME/repo"; T3=t3; ' +
    'v=$(sed -n \\'s/.*"serverVersion":"\\\\([^"]*\\\\)".*/\\\\1/p\\' "$T3CODE_HOME/userdata/server-runtime.json"); ' +
    '[ -z "$v" ] || T3="$T3CODE_HOME/runtime/versions/$v/t3"; "$T3" ' + command
  const p = Bun.spawnSync(["bash", "-lc", script], { stdout: "pipe", stderr: "inherit" })
  assert.equal(p.exitCode, 0)
  return p.stdout.toString()
}
cli("project add")
console.log("a".repeat(110000))
if (["claude", "claude-only", "limit", "failed", "mixed", "limit-missing", "limit-cleanup", "done-no-ask"].includes(mode)) {
  for (let n = 1; n <= 3; n++) {
    console.log("[Case 4 attempt " + n + "/3] Starting waiting agent...")
    if (mode === "mixed" && n === 3) {
      console.log("[Case 4 attempt 3] Not proven yet (threwAsking=false, unchanged=false).")
      continue
    }
    const rawState = JSON.parse(cli("thread show")).thread.status
    const state = rawState === "completed" ? "done" : rawState
    console.log("[Case 4 attempt " + n + "] Agent ended in state=" + JSON.stringify(state) + ' instead of "asks".')
  }
  console.log("Case 4: NOT PROVEN after 3 tries.")
} else {
  console.log("[Case 4 attempt 1/3] Starting waiting agent...")
  cli("thread show")
  if (mode !== "missing") console.log("Case 4: PROVEN.")
}
if (mode === "false") console.log("Case 4: NOT PROVEN after 3 tries.")
for (const m of ["antigravity/gemini-helium", "opencode/opencode-go/deepseek-v4.1-flash", "codex/gpt-6.2-sol"]) {
  console.log("Provider probe (" + m + "): PROVEN (via production attend/handleToolAsk).")
  if (!["provider", "limit-missing"].includes(mode) || !m.startsWith("codex")) console.log("Case 2: PROVEN (via production answerQuestion/deliverAnswer).")
}
console.log("Cleaning up 4 thread(s) and temporary project...")
cli("project remove")
if (mode === "unsettled") console.warn("The thread abc on server is not settled: failed")
if (mode === "cleanup" || mode === "limit-cleanup") console.warn("Temp project remove note: token=private12345")
if (mode === "lost") unlinkSync("${binary}")
console.log("b".repeat(110000))
if (mode === "nonzero") process.exit(1)
`)

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args], { cwd: repo })
  assert.equal(result.exitCode, 0, result.stderr.toString())
  return result.stdout.toString().trim()
}
git("init", "-q")
git("add", ".")
git("commit", "-qm", "fixture")
const commit = git("rev-parse", "HEAD")
const project: Project = save("project", {
  id: "fixture", name: "Ichor", url: repo, branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "test", leader: "test", party: "test", judge: "test", helper: "test" },
})
const server = (id: string): Server => save("server", {
  id, ssh: null, on: true,
  load: { at: Date.now(), online: true, cores: 8, freeGb: 16, totalGb: 32, diskGb: 100, load1: 0.1 },
})
const workshops = [server("ordinary"), server("agent")]
// Simulate the regular load reports even when the fixture runs longer than a minute.
const renewLoad = setInterval(() => {
  for (const s of workshops) show("server", { ...s, load: { ...s.load!, at: Date.now() } })
}, 5_000)
renewLoad.unref()
byAgent.run = async (s, script, env) => {
  const p = Bun.spawn(["bash", "-c", script], {
    env: { HOME: join(root, s.id), PATH: process.env.PATH, ...env }, stdout: "pipe", stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { ok: code === 0, out, err }
}
const held = takeShop(project, "fixture", "own", "ordinary")!
assert.equal(held.server.id, "ordinary")
const run = "bun deploy/ask-real.ts --cases 4 --providers"
const ordinary = { run: 'test -z "$T3CODE_HOME$T3" && echo "bun deploy/ask-real.ts --cases 4 --providers"' }
const attempt = async (name: string) => {
  writeFileSync(mode, name)
  const result = await prove(project, { commit, on: held.server, wants: name === "ok" ? [ordinary, { run }] : [{ run, exit: name === "nonzero" ? 1 : 0 }] })
  assert.deepEqual(shopJobs().map(j => j.server), ["ordinary"])
  assert(!readdirSync(join(host, "ichor/proofs")).some(f => f.startsWith("home-")))
  return result
}
const ok = await attempt("ok")
assert("proofs" in ok, JSON.stringify(ok))
assert.deepEqual(ok.proofs.map(p => [p.state, p.now?.server]), [["ok", "ordinary"], ["ok", "agent"]], JSON.stringify(ok))
assert.equal(readFileSync(trace, "utf8"), "project add\nthread show\nproject remove\n")
const { agentProof } = await import("../../src/agent-proof.ts")
assert.equal(agentProof({ ...project, url: repo + "-other" }, run), undefined)
assert.equal(agentProof(project, run + " && echo ok"), undefined)
assert.equal(agentProof(project, run + "\ntrue"), undefined)
const output = async (id: string) => new TextDecoder().decode((await read(id))!.bytes)
assert.match(await output(ok.proofs[1]!.now!.out!), /Case 4: PROVEN\./)
console.log("Mixed batch kept its workshop and used one matching CLI for setup, inspection and removal.")
const limited = await attempt("limit")
assert("wait" in limited && limited.cause === "room", JSON.stringify(limited))
assert.equal(limited.wait, "Provider HTTP 429: monthly spending limit")
console.log(limited.cause, limited.wait)
for (const name of ["claude", "claude-only"]) {
  const blocked = await attempt(name)
  assert("wait" in blocked && blocked.cause === "room", JSON.stringify(blocked))
  assert.equal(blocked.wait, "Provider rate limited: Claude API")
  console.log(name, blocked.cause, blocked.wait)
}
// The same command and commit already passed once. After a capacity wait,
// require a new waiting-agent run instead of reusing that earlier success.
const priorTrace = readFileSync(trace, "utf8")
const recovered = await attempt("recovered")
assert("proofs" in recovered, JSON.stringify(recovered))
assert.equal(readFileSync(trace, "utf8"), priorTrace + "project add\nthread show\nproject remove\n")
assert.equal(recovered.proofs[0]!.state, "ok", JSON.stringify(recovered))
assert.match(await output(recovered.proofs[0]!.now!.out!), /^Case 4: PROVEN\.$/m)
for (const name of ["nonzero", "unsettled", "failed", "mixed", "limit-missing", "limit-cleanup", "done-no-ask", "missing", "false", "provider", "cleanup"]) {
  const failed = await attempt(name)
  assert("proofs" in failed, JSON.stringify(failed))
  const proof = failed.proofs[0]!
  assert.equal(proof.now?.code, name === "nonzero" ? 1 : 0)
  assert.equal(proof.state, "bad", name)
  assert.doesNotMatch(await output(proof.now!.out!), /private12345/)
  console.log(name, proof.now?.code, proof.state, proof.why)
}
for (const name of ["lost", "absent"]) {
  const wait = await attempt(name)
  assert("wait" in wait && wait.cause === "room", JSON.stringify(wait))
  assert(!wait.wait.includes(root))
  console.log(name, wait.cause, wait.wait)
}
assert(!existsSync(join(host, "repo")))
assert.equal(readFileSync(join(host, ".gitconfig"), "utf8"), "[user]\nname = Private\n")
held.leave()
clearInterval(renewLoad)
endpoint.stop(true)
