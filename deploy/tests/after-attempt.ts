/** Exercise the actual worker scripts, with no live worker, store, rental or network. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { AfterAttempt } from "../../src/after-attempt.ts"
import type { Project, Prove, Server } from "../../src/types.ts"

const reading = process.argv[2] === "--read"
const home = reading ? process.env.HOME! : mkdtempSync("/tmp/ichor-attempt-")
assert.ok(home.startsWith("/tmp/ichor-attempt-"))
Object.assign(process.env, { HOME: home, ICHOR_HOME: home + (reading ? "/reader" : "/store"), T3CODE_HOME: home + "/t3", ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const { prove, readAfterAttempt, endProof } = await import("../../src/proving.ts")
const { byAgent } = await import("../../src/servers.ts")
const on: Server = { id: "local", ssh: null, on: true }
const repo = home + "/source"
const p: Project = { id: home.split("/").pop()!, name: "Proof", url: repo, branch: "main", servers: [], rule: "any",
  push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } }
const submissions: number[] = []
let offline = false
byAgent.run = async (_, script, env) => {
  if (offline) return { ok: false, out: "@absent\n", err: "lost", lost: true }
  if (reading) assert.ok(!env.CMD && !env.COMMIT, "reconciliation cannot submit or prepare")
  const proc = Bun.spawn(["bash", "-c", script], {
    env: { PATH: process.env.PATH!, HOME: home, ...env }, stdout: "pipe", stderr: "pipe", detached: true,
  })
  if (env.AFTER_CHECK) submissions.push(proc.pid)
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { ok: code === 0, out, err }
}
if (reading) {
  const { commit, what, attempt } = JSON.parse(process.argv[3]!)
  const result = await readAfterAttempt(on, p, commit, what, attempt)
  assert.equal(result.state, "done")
  if (result.state === "done") console.log(JSON.stringify(result.proof))
  process.exit(0)
}

const until = async (ready: () => boolean) => {
  const deadline = Date.now() + 20_000
  while (!ready()) {
    assert.ok(Date.now() < deadline, "worker did not reach the barrier")
    await Bun.sleep(15)
  }
}
try {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: home, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main", repo)
  const revision = (message: string) => {
    git("-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message, "--allow-empty")
    return git("-C", repo, "rev-parse", "HEAD")
  }
  const old = revision("old")
  const commit = revision("same tree")
  const attempt = (id: string, limitSec = 45): AfterAttempt => ({ id, server: on.id, started: Date.now(), limitSec, retry: false })
  const submit = (what: Prove, afterAttempt?: AfterAttempt) => prove(p, { commit, wants: [what], on, noRetry: true, afterAttempt })
  const read = (what: Prove, a: AfterAttempt) => readAfterAttempt(on, p, commit, what, a)
  const fresh = (what: Prove, a: AfterAttempt) => JSON.parse(execFileSync(process.execPath,
    [import.meta.path, "--read", JSON.stringify({ commit, what, attempt: a })], { encoding: "utf8", timeout: 15_000 }).trim())
  const gate = (name: string) => `touch ${home}/${name}.ready; while [ ! -f ${home}/${name}.go ]; do sleep 0.05; done`
  const release = (name: string) => writeFileSync(home + "/" + name + ".go", "")
  const a = attempt("first")
  const what = { run: `echo hit >> ${home}/count; ${gate("first")}; echo finished` }
  assert.equal(typeof readAfterAttempt, "function", "A worker result needs a read-only lookup by attempt")
  assert.equal((await read(what, a)).state, "absent")
  const first = submit(what, a)
  await until(() => existsSync(home + "/first.ready"))
  assert.equal((await read(what, a)).state, "running")
  const duplicate = submit(what, a)
  await until(() => submissions.length === 2)
  process.kill(-submissions[0]!, "SIGKILL")
  assert.ok("wait" in await first)
  assert.equal((await read(what, a)).state, "running")
  release("first")
  const reply = await duplicate
  assert.ok("proofs" in reply, JSON.stringify(reply))
  assert.equal(reply.proofs[0]?.state, "ok")
  assert.equal(fresh(what, a).now.last, "finished")
  await submit(what, a)
  assert.equal(readFileSync(home + "/count", "utf8"), "hit\n")
  assert.equal((await readAfterAttempt(on, p, old, what, a)).state, "absent")
  assert.equal((await readAfterAttempt(on, { ...p, id: "other" }, commit, what, a)).state, "absent")
  assert.equal((await read({ ...what, exit: 1 }, a)).state, "absent")
  assert.equal((await read({ run: "false" }, a)).state, "absent")
  assert.equal((await read(what, { ...a, id: "next" })).state, "absent")
  assert.equal((await read(what, { ...a, retry: true })).state, "absent")
  assert.equal((await read(what, { ...a, server: "other" })).state, "unknown")
  offline = true
  assert.equal((await read(what, a)).state, "unknown")
  offline = false
  const file = home + "/ichor/proofs/after/" + reply.proofs[0]!.now!.key
  const full = readFileSync(file, "utf8")
  writeFileSync(file, full.split("@sha256")[0]!)
  assert.equal((await read(what, a)).state, "unknown")
  rmSync(file)
  writeFileSync(file + ".new", full)
  assert.notEqual((await read(what, a)).state, "done")

  const counted = { run: `echo hit >> ${home}/ordinary` }
  await submit(counted)
  const b = attempt("uncached")
  assert.equal((await read(counted, b)).state, "absent")
  await submit(counted, b)
  await submit(counted, attempt("another"))
  assert.equal(readFileSync(home + "/ordinary", "utf8"), "hit\nhit\nhit\n")
  for (const [run, code] of [["exit 17", 17], ["sleep 30", null]] as const) {
    const next = attempt(run, code === null ? 1 : 10)
    await submit({ run }, next)
    const proof = fresh({ run }, next)
    assert.equal(proof.state, "bad")
    assert.equal(proof.now.code, code)
    assert.equal(!!proof.now.late, code === null)
  }

  const left = attempt("left"), right = attempt("right")
  const l = { run: gate("left") }, r = { run: gate("right") }
  const stopped = submit(l, left), kept = submit(r, right)
  await until(() => existsSync(home + "/left.ready") && existsSync(home + "/right.ready"))
  await endProof(on, p, commit, left.id)
  assert.equal((await read(r, right)).state, "running")
  release("right")
  assert.ok("wait" in await stopped)
  await kept
  assert.equal(fresh(r, right).state, "ok")
  assert.equal((await read(l, left)).state, "absent")
  console.log("One counted execution survived a disconnected submitter. Fresh readers recovered success, exit 17 and timeout. Scoped cancellation preserved its sibling.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
