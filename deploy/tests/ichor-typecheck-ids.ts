/** Exercise the strict worker protocol and process receipts without installing a compiler. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

const home = mkdtempSync("/tmp/ichor-tsc-ids-")
const url = join(home, "candidate")
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_REPO: url, ICHOR_TEST: "1", T3CODE_HOME: join(home, "t3") })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  assert(await Bun.file(join(import.meta.dir, "../../src/ichor-typecheck.ts")).exists(), "Ichor lacks independent Git commit and tree verification")
  const { sameGitObjectFormat: same, runIchorTypecheck: check, validIchorTypecheck: valid } = await import("../../src/ichor-typecheck.ts")
  const { save, show } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { completeTypecheck } = await import("../../src/proving.ts")
  const p = save("project", { id: "ids", name: "Ichor", url, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const on = save("server", { id: "local", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })
  assert(!same())
  for (const width of [40, 64]) {
    const commit = "a".repeat(width), tree = "b".repeat(width), other = "c".repeat(width)
    const mixed = "d".repeat(width === 40 ? 64 : 40)
    assert(same(commit) && same(commit, tree, other.toUpperCase()))
    for (const invalid of [undefined, "", mixed, commit.slice(1), commit + "0", "g" + commit.slice(1), commit.slice(1) + "\n"]) {
      assert(!same(invalid, commit, tree))
      assert(!same(commit, invalid, tree))
      assert(!same(commit, commit, invalid))
    }

    let edit = (answer: string) => answer
    let calls = 0
    byAgent.run = async (_, __, env) => {
      calls++
      const answer = env.COMMIT ? `@commit-sha ${commit}\n@commit-tree ${tree}\n@prep-ok\n`
        : `@prepared ${env.KEY}\n@executed ${env.KEY}\n@prov 3\n@commit ${commit}\n@tree ${tree}\n`
          + "@code 0\n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n"
      return { ok: true, out: edit(answer), err: "" }
    }
    assert("wait" in await check(p, on, mixed, tree))
    assert("wait" in await check(p, on, commit, mixed))
    assert.equal(calls, 0)
    const proof = await check(p, on, commit, tree)
    assert("now" in proof && proof.now && valid([proof], commit, tree), JSON.stringify(proof))
    const now = proof.now
    assert(valid(JSON.parse(JSON.stringify([proof])), commit, tree))
    assert(!valid([proof, proof], commit, tree))
    assert(!valid([proof], other, tree))
    assert(!valid([proof], commit, other))
    assert(!valid([proof], mixed, tree))
    assert(!valid([proof], commit, mixed))
    // Independent compiler runs never check out a comparison main.
    for (const comparisonMain of [mixed, other]) {
      assert(!valid([{ ...proof, now: { ...now, comparisonMain } }], commit, tree),
        `Accepted a ${width}-digit compiler receipt with an unrelated ${comparisonMain.length}-digit comparison commit`)
    }
    for (const patch of [{ key: "fake" }, { cache: "store" }, { reused: true }, { last: "changed" }, { out: "another" },
      { server: "another" }, { at: now.at + 1 }, { ms: now.ms + 1 }, { code: 1 }, { late: true }, { error: "lost" }]) {
      assert(!valid(JSON.parse(JSON.stringify([{ ...proof, now: { ...now, ...patch } }])), commit, tree))
    }
    for (const id of [mixed, other, undefined, commit.slice(1)]) {
      for (const field of ["requested", "commit", "tree"]) {
        assert(!valid(JSON.parse(JSON.stringify([{ ...proof, now: { ...now, [field]: id } }])), commit, tree))
      }
    }
    assert(!valid([{ ...proof, now: { ...now, requested: other, commit: other } }], other, tree))
    assert(!valid([{ ...proof, now: { ...now, tree: other } }], commit, other))
    for (const field of ["commit-sha", "commit-tree", "commit", "tree"]) {
      for (const id of [mixed, other, ""]) {
        edit = answer => answer.replace(new RegExp("^@" + field + " .*", "m"), "@" + field + " " + id)
        assert("wait" in await check(p, on, commit, tree), field)
      }
    }
    for (const mutation of ["@cached 1\n", "@executed stale\n", ""]) {
      edit = answer => answer.replace(/^@executed .*\n/m, mutation)
      assert("wait" in await check(p, on, commit, tree))
    }
    const body = Buffer.from("TypeScript configuration: Remove noCheck from tsconfig.json.")
    const invalid = (answer: string) => answer.replace(/^@prepared .*\n@executed /, "@invalid ")
      .replace("@code 0", "@code 1").replace("@ms 10", "@ms 0")
      .replace("@size 0\n@all ", `@size ${body.length}\n@all ${body.toString("base64")}`)
    edit = invalid
    const bad = await check(p, on, commit, tree)
    assert("now" in bad && bad.state === "bad" && bad.why?.includes("noCheck") && bad.now?.code === 1)
    assert(!valid([{ ...bad, state: "ok", why: undefined, now: { ...bad.now, code: 0 } }], commit, tree))
    edit = answer => invalid(answer).replace("@code 1", "@code 0")
    assert("wait" in await check(p, on, commit, tree))
    edit = answer => invalid(answer).replace("@tree " + tree, "@tree " + other)
    assert("wait" in await check(p, on, commit, tree))
    const rental = save("server", { id: "a37-test", ssh: null, on: true,
      load: { ...on.load!, at: Date.now() },
      rented: { project: p.id, instance: "test", made: 1, state: "awake" } })
    show("server", { ...on, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })
    const worker = byAgent.run
    const workers: string[] = [], jobs: string[] = []
    byAgent.run = async (server, ...args) => {
      if (args[1].CMD) { workers.push(server.id); jobs.push(args[1].JOB!) }
      if (server.id === rental.id && args[1].CMD) return { ok: false, out: "", err: "worker disconnected private-marker" }
      return worker(server, ...args)
    }
    edit = answer => answer
    const warnings: string[] = []
    const warn = console.warn
    console.warn = (...args) => { warnings.push(args.join(" ")) }
    const retried = await check(p, rental, commit, tree).finally(() => { console.warn = warn })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /^Incomplete TypeScript proof a37-test a{12} primary worker unavailable \d+ ms$/)
    assert(!warnings[0]!.includes("private-marker"))
    assert.deepEqual(workers, [rental.id, on.id])
    console.log("Workshop lock modes for rental and owned retry", jobs)
    assert.deepEqual(jobs, ["light", "light"], "A retry slot must never evict the main workshop job")
    assert("now" in retried && retried.now?.server === on.id && valid([retried], commit, tree))
    edit = answer => answer.replace("@tree " + tree, "@tree " + other)
    assert("wait" in await check(p, rental, commit, tree))
    workers.length = 0
    assert("wait" in await check(p, on, commit, tree))
    assert.deepEqual(workers, [on.id])
    assert.equal(jobs.at(-1), p.id + ":" + commit, "An ordinary compiler still respects the workshop lock")
    byAgent.run = worker
    edit = invalid
    const diagnostic = await check(p, rental, commit, tree)
    assert("now" in diagnostic && diagnostic.state === "bad" && diagnostic.now?.server === rental.id)

    // Verify safe reason codes from completeTypecheck without leaking raw output.
    const spec = { key: "k1", requested: commit, checkout: commit, tree, limitSec: 300 }
    const goodBase = `@prepared k1\n@executed k1\n@prov 3\n@commit ${commit}\n@tree ${tree}\n`
    assert.equal(completeTypecheck(`${goodBase}@code 0\n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n`, spec), "ok")
    assert.equal(completeTypecheck(`${goodBase}@code 0\n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n`, { ...spec, checkout: other }), "id-format")
    assert.equal(completeTypecheck(`@prepared stale\n@executed k1\n@prov 3\n@commit ${commit}\n@tree ${tree}\n@code 0\n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n`, spec), "prefix")
    assert.equal(completeTypecheck(`${goodBase}@code 137\n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n`, spec), "bad-exit:137")
    assert.equal(completeTypecheck(`${goodBase}@code \n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n`, spec), "format")
    assert.equal(completeTypecheck(`${goodBase}@code 0\n@late 0\n@ms 300000\n@size 0\n@all \n@proof-done\n`, spec), "ms-limit")
    assert.equal(completeTypecheck(`${goodBase}@code 0\n@late 0\n@ms 10\n@size 1\n@all !!!\n@proof-done\n`, spec), "base64")
    assert.equal(completeTypecheck(`${goodBase}@code 0\n@late 0\n@ms 10\n@size 99\n@all \n@proof-done\n`, spec), "size")
    const secret = Buffer.from("SECRET-TOKEN-NEVER-LOG")
    assert.equal(completeTypecheck(`${goodBase}@code 0\n@late 0\n@ms 10\n@size ${secret.length}\n@all ${secret.toString("base64")}\n@proof-done\n`, spec), "nonempty-zero")
    const badInv = Buffer.from("wrong-prefix")
    assert.equal(completeTypecheck(`@invalid k1\n@prov 3\n@commit ${commit}\n@tree ${tree}\n@code 1\n@late 0\n@ms 0\n@size ${badInv.length}\n@all ${badInv.toString("base64")}\n@proof-done\n`, spec), "invalid-shape")

    // Verify safe reason tokens appear in console.warn for prep-timeout, killed-137, nonempty-zero, prefix, ms-limit.
    const checkWarn = async (out: string, expected: string) => {
      const seen: string[] = []
      const prevWarn = console.warn
      const prevRun = byAgent.run
      console.warn = (...args) => { seen.push(args.join(" ")) }
      byAgent.run = async (_, __, env) => env.COMMIT
        ? { ok: true, out: `@commit-sha ${commit}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
        : { ok: true, out: out.replaceAll("__KEY__", env.KEY!), err: "" }
      try {
        assert("wait" in await check(p, on, commit, tree))
      } finally {
        console.warn = prevWarn
        byAgent.run = prevRun
      }
      assert.equal(seen.length, 1)
      assert.match(seen[0]!, new RegExp(`^Incomplete TypeScript proof local ${commit.slice(0, 12)} primary ${expected} \\d+ ms$`))
      assert(!seen[0]!.includes("SECRET-TOKEN"))
    }
    await checkWarn("@prep-timeout coverage\nSECRET-TOKEN\n", "prep-timeout:coverage")
    await checkWarn("@prep-killed install\nSECRET-TOKEN\n", "prep-killed:install")
    await checkWarn("@killed 137\nSECRET-TOKEN\n", "bad-exit:137")
    await checkWarn(`@prepared __KEY__\n@bad-exit 137\n`, "bad-exit:137")
    await checkWarn(`@prepared __KEY__\n@executed __KEY__\n@prov 3\n@commit ${commit}\n@tree ${tree}\n@code 0\n@late 0\n@ms 10\n@size ${secret.length}\n@all ${secret.toString("base64")}\n@proof-done\n`, "nonempty-zero")
    await checkWarn(`@prepared __KEY__\n@executed stale\n@prov 3\n@commit ${commit}\n@tree ${tree}\n@code 0\n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n`, "prefix")
    await checkWarn(`@prepared __KEY__\n@executed __KEY__\n@prov 3\n@commit ${commit}\n@tree ${tree}\n@code 0\n@late 0\n@ms 999999\n@size 0\n@all \n@proof-done\n`, "ms-limit")

    console.log("Incomplete rental compiler result retried once on an owned worker. Wrong tree rejected, real diagnostics preserved.")
    console.log(width, "hex digits confirmed, mixed or stale evidence rejected, configuration failures bound to checkout")
  }
  delete byAgent.run
} finally {
  rmSync(home, { recursive: true, force: true })
}
