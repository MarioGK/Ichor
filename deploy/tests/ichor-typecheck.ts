/** Exercise the real worker script, Git worktrees and the same locked compiler as Ichor. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Proof } from "../../src/types.ts"

type Ref = readonly [string, string]
const mode = process.argv[2]
if (!mode) {
  // The pre-Quest 70 comparison checkout predates the independent compiler check.
  assert(await Bun.file(join(import.meta.dir, "../../src/ichor-typecheck.ts")).exists(),
    "Ichor lacks independent compiler verification for Git commits and trees")
  // The store, worker slots and receipt signer are process singletons.
  for (const format of ["sha256", "sha1"]) {
    execFileSync(process.execPath, [import.meta.path, format], { stdio: "inherit" })
  }
  process.exit(0)
}
assert(["sha256", "sha1", "--sha256-positive", "--candidate"].includes(mode))
const format = mode === "--sha256-positive" ? "sha256" : mode
// This fixture is also copied alone to older checkouts. Pin both executables
// before the local worker gets an empty HOME and resets PATH at login.
const node = Bun.which("node")
const probe = node && Bun.spawnSync([node, "-p", "process.execPath"], { timeout: 5000 })
const binary = probe && probe.exitCode === 0 ? probe.stdout.toString().trim() : ""
const tools = [dirname(process.execPath), ...(binary.startsWith("/") ? [dirname(binary)] : []), process.env.PATH].join(":")
const home = mkdtempSync(join(mode === "--candidate" ? process.env.HOME! : "/tmp", "ichor-tsc-"))
const repo = mode === "--candidate" ? join(import.meta.dir, "../..") : join(home, format)
const origin = mode === "--candidate" ? join(home, "candidate.git") : repo
process.env.BUN_INSTALL_CACHE_DIR ??= join(process.env.HOME!, ".bun/install/cache")
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_REPO: origin, ICHOR_TEST: "1", T3CODE_HOME: join(home, "t3") })
for (const key of ["TS_KEY", "TS_KEY_FILE", "FILES", "BASES", "CHECK_FILES", "TRIAL_SCAN", "ICHOR_RENTED"]) delete process.env[key]

try {
  const { runIchorTypecheck: check, validIchorTypecheck: valid, needsIchorTypecheck: needs } = await import("../../src/ichor-typecheck.ts")
  const { prove } = await import("../../src/proving.ts")
  const { save, show } = await import("../../src/store.ts")
  const { read } = await import("../../src/media.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const p = save("project", { id: `compiler-${format}-${crypto.randomUUID()}`, name: "Ichor", url: origin, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const on = save("server", { id: "local", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })
  const run = "bun x tsc --noEmit"
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
  assert(needs(p) && !needs({ ...p, url: origin + "-other" }))
  const original = byAgent.run
  try {
    // A login shell can reset HOME. Export it inside the shell, then fall through
    // to the real local worker (including its bare clone and detached worktrees).
    byAgent.run = async (_, __, env) => {
      if (env.COMMIT) show("server", { ...on, load: { ...on.load!, at: Date.now() } })
      env.HOME = home
      env.PATH = tools
      if (mode === "--candidate") {
        env.BUN_INSTALL_CACHE_DIR = process.env.BUN_INSTALL_CACHE_DIR!
        console.log("candidate worker", env.CMD ? "compile" : "prepare", new Date().toISOString())
      }
      return undefined
    }
    await exercise()
  } finally {
    if (original) byAgent.run = original
    else delete byAgent.run
  }

  async function exercise() {
    const head = (): Ref => [git("rev-parse", "HEAD"), git("rev-parse", "HEAD^{tree}")]
    async function compile(ref: Ref) {
      const objectFormat = git("rev-parse", "--show-object-format")
      console.log("git rev-parse --show-object-format", objectFormat, "requested", ...ref, run)
      if (mode !== "--candidate") assert.equal(objectFormat, format)
      const width = objectFormat === "sha256" ? 64 : 40
      for (const id of ref) assert.match(id, new RegExp(`^[0-9a-f]{${width}}$`))
      const proof = await check(p, on, ...ref)
      if ("wait" in proof) {
        console.log("valid", false, "wait", proof.wait)
        assert.fail(JSON.stringify(proof))
      }
      const now = proof.now
      assert(now?.out, JSON.stringify(proof))
      const output = new TextDecoder().decode((await read(now.out))!.bytes)
      const accepted = valid([proof], ...ref)
      console.log("requested", now.requested, "observed", now.commit, "tree", now.tree,
        "command", proof.what.run, "exit", now.code, "valid", accepted, "output", output)
      assert.equal(proof.what.run, run)
      assert.equal(now.requested, ref[0])
      assert.equal(now.commit, ref[0])
      assert.equal(now.tree, ref[1])
      assert.equal(now.cache, "fresh")
      assert.equal(now.reused, false)
      return { proof: { ...proof, now }, output, accepted }
    }
    async function passed(ref: Ref) {
      const { proof, accepted } = await compile(ref)
      assert.equal(proof.now.code, 0)
      assert(accepted, JSON.stringify(proof))
      return proof
    }
    if (mode === "--candidate") {
      const ref = head()
      // The outer proof is a detached worktree. Give the nested worker just its
      // exact commit, without cloning every quest and the entire shared history.
      git("init", "--bare", "-q", "-b", "main", `--object-format=${git("rev-parse", "--show-object-format")}`, origin)
      git("-C", origin, "fetch", "--depth=1", "--no-tags", repo, `${ref[0]}:refs/heads/main`)
      await passed(ref)
      assert.deepEqual(head(), ref)
      return
    }
    const write = (file: string, text: string) => writeFileSync(join(repo, file), text)
    function candidate(message: string) {
      git("add", ".")
      git("commit", "-q", "--allow-empty", "-m", message)
      return head()
    }
    mkdirSync(join(repo, "src"), { recursive: true })
    mkdirSync(join(repo, "deploy/tests"), { recursive: true })
    git("init", `--object-format=${format}`, "-q", "-b", "main")
    git("config", "user.name", "Test")
    git("config", "user.email", "test@localhost")
    const lock = Bun.JSONC.parse(readFileSync(join(import.meta.dir, "../../bun.lock"), "utf8")) as {
      lockfileVersion: number
      configVersion: number
      workspaces: { "": { devDependencies: { typescript: string } } }
      packages: { typescript: unknown }
    }
    const manifest = { name: "fixture", devDependencies: { typescript: lock.workspaces[""].devDependencies.typescript } }
    write("package.json", JSON.stringify(manifest))
    write("bun.lock", JSON.stringify({ lockfileVersion: lock.lockfileVersion, configVersion: lock.configVersion,
      workspaces: { "": manifest }, packages: { typescript: lock.packages.typescript } }))
    const config = { compilerOptions: { strict: true, incremental: true, tsBuildInfoFile: ".cache/test.tsbuildinfo", types: [] }, include: ["src", "deploy"] }
    write("tsconfig.json", JSON.stringify(config))
    write("src/index.ts", "export const ok = true")
    write("deploy/tests/only.ts", "export const value: number = 1")
    const fixed = candidate("clean src and deploy")
    const first = await passed(fixed)
    if (mode === "--sha256-positive") return
    const next = candidate("same tree at a new commit")
    assert.equal(fixed[1], next[1])
    assert.notEqual(fixed[0], next[0])
    write("deploy/tests/only.ts", "invalid unsaved draft")
    assert(valid(JSON.parse(JSON.stringify([first])), ...fixed))
    assert(!valid([first], ...next))
    const [second, third] = await Promise.all([passed(next), passed(next)])
    assert.equal(new Set([first.now.out, second.now.out, third.now.out]).size, 3)

    write("deploy/tests/only.ts", 'export const value: number = "wrong"')
    const broken = candidate("test file alone fails")
    const { proof: bad, output, accepted } = await compile(broken)
    assert(!accepted && bad.state === "bad" && bad.now.code && bad.now.code > 0)
    assert.match(output, /deploy\/tests\/only.ts\(1,\d+\): error TS2322: Type 'string' is not assignable to type 'number'/)
    assert.match(bad.why ?? "", /TS2322/)

    // External documents may lack required fields. Cross the same JSON boundary
    // as persisted evidence instead of making ProofRun.tree optional.
    function external(patch: Record<string, unknown>): Proof[] {
      return JSON.parse(JSON.stringify([{ ...first, now: { ...first.now, ...patch } }]))
    }
    for (const patch of [{ key: "fake" }, { code: null }, { requested: undefined }, { tree: undefined }, { out: undefined },
      { late: true }, { error: "stopped" }, { cache: "server" }, { cache: "store" }, { cache: "inflight" }, { reused: true }, { ms: first.now.ms + 1 }]) {
      assert(!valid(external(patch), ...fixed))
    }
    assert(!valid([{ ...first, now: { ...first.now, commit: next[0], requested: next[0] } }], ...next))
    assert(!valid([{ ...first, what: { run: "true" } }], ...fixed))
    assert(!valid([first, bad], ...fixed))

    async function repair(message: string, detail: RegExp) {
      const ref = candidate(message)
      const proof = await check(p, on, ...ref)
      console.log(message, proof)
      assert("state" in proof && proof.state === "bad" && proof.why, JSON.stringify(proof))
      assert.match(proof.why, detail)
      assert(!valid([proof], ...ref))
    }
    write("tsconfig.json", '{ "compilerOptions": {')
    await repair("invalid configuration", /tsconfig|configur|TS[0-9]+/i)
    write("tsconfig.json", JSON.stringify({ ...config, exclude: ["deploy/tests"] }))
    await repair("hide broken test", /deploy|coverage|include|missing|tsconfig/i)
    write("tsconfig.json", JSON.stringify({ ...config, compilerOptions: { noCheck: true } }))
    await repair("disable checking", /noCheck|tsconfig/i)
    write("tsconfig.json", JSON.stringify(config))
    write("deploy/tests/only.ts", "export const value: number = 1")
    mkdirSync(join(repo, ".cache"))
    write(".cache/test.tsbuildinfo", "stale")
    await repair("tracked incremental state", /incremental|build info|tsbuildinfo|cache/i)
    rmSync(join(repo, ".cache"), { recursive: true })
    assert("wait" in await check(p, on, "f".repeat(fixed[0].length), fixed[1]))

    const prep = `@commit-sha ${fixed[0]}\n@commit-tree ${fixed[1]}\n@prep-ok\n`
    const incomplete = "@code 0\n@late 0\n@ms 1\n@size 0\n@all \n@proof-done\n"
    byAgent.run = async (_, __, env) => ({ ok: true, out: env.CMD ? incomplete : prep, err: "" })
    const ordinary = await prove(p, { on, commit: fixed[0], wants: [{ run }], ids: ["ichor-tsc"] })
    assert("proofs" in ordinary && ordinary.proofs[0]?.state === "ok")
    assert(!valid(ordinary.proofs, ...fixed))
    assert("wait" in await check(p, on, ...fixed))

    const mixed = "a".repeat(format === "sha256" ? 40 : 64)
    for (const id of [mixed, ...[39, 41, 63, 65].map(n => "b".repeat(n)), "z" + fixed[0].slice(1), fixed[0] + "\n"]) {
      assert(!valid(external({ requested: id }), ...fixed))
      assert(!valid(external({ commit: id }), ...fixed))
      assert(!valid(external({ tree: id }), ...fixed))
      const invalidRefs: Ref[] = [[id, fixed[1]], [fixed[0], id]]
      if (id !== mixed) invalidRefs.push([id, id])
      for (const ref of invalidRefs) {
        let called = false
        byAgent.run = async () => {
          called = true
          return { ok: false, out: "", err: "unexpected worker call" }
        }
        assert(!valid([first], ...ref))
        assert("wait" in await check(p, on, ...ref))
        assert(!called, JSON.stringify(ref))
      }
    }

    for (const fault of ["prep", "setup", "cached", "commit", "tree", "empty", "timeout", "missing tool", "interrupted", "lost", "size",
      "prep mixed", "prep mismatch", "mixed commit", "mixed tree", "wrong commit", "wrong tree", "malformed commit", "malformed tree", "install"]) {
      byAgent.run = async (_, __, env) => {
        if (!env.CMD) {
          const out = fault === "prep" ? prep.slice(prep.indexOf("@commit-tree"))
            : fault === "prep mixed" ? prep.replace(fixed[1], mixed)
            : fault === "prep mismatch" ? prep.replace(fixed[0], next[0]) : prep
          return { ok: true, out, err: "" }
        }
        if (fault === "install") return { ok: false, out: "", err: "registry connection timed out" }
        const ready = `@prepared ${env.KEY}\n`
        const answer = ready + `@executed ${env.KEY}\n@prov 3\n@commit ${fixed[0]}\n@tree ${fixed[1]}\n` + incomplete
        const out = fault === "setup" ? ready + incomplete : fault === "cached" ? "@cached 1\n" + answer
          : fault === "mixed commit" ? answer.replace(fixed[0], mixed) : fault === "mixed tree" ? answer.replace(fixed[1], mixed)
          : fault === "wrong commit" ? answer.replace(fixed[0], next[0]) : fault === "wrong tree" ? answer.replace(fixed[1], broken[1])
          : fault === "malformed commit" ? answer.replace(fixed[0], "invalid") : fault === "malformed tree" ? answer.replace(fixed[1], "abc")
          : fault === "empty" ? answer.replace("@code 0", "@code ") : fault === "timeout" ? answer.replace("@late 0", "@late 1")
          : fault === "missing tool" ? answer.replace("@code 0", "@code 127") : fault === "size" ? answer.replace("@size 0", "@size 1")
          : answer.replace(new RegExp(`@${fault} .*\\n`), "")
        return { ok: fault !== "interrupted", lost: fault === "lost", out, err: "" }
      }
      assert("wait" in await check(p, on, ...fixed), fault)
    }
    console.log(format, "rejected malformed, mixed, mismatched, stale and incomplete evidence")
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
