// Keep this runnable unchanged on the revision before the cache existed.
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync,
  symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs"
import { join } from "node:path"

if (!process.env.ICHOR_SCAN_FIXTURE) {
  const root = mkdtempSync("/tmp/ichor-scan-")
  try {
    for (const dir of ["client", "host", "ichor", "bin"]) mkdirSync(join(root, dir))
    function script(name: string, body: string) {
      writeFileSync(join(root, "bin", name), "#!/usr/bin/env bash\nset -e\n" + body, { mode: 0o755 })
    }
    script("ssh", `
while [[ "$1" == -o ]]; do shift 2; done
[[ "$1" == -- && "$2" == host ]]
export HOME="${root}/host"
exec bash -c "\${3/bash -lc/bash -c}"
`)
    script("readlink", `
echo 1 >> "$HOME/readlinks"
exec "${Bun.which("readlink")!}" "$@"
`)
    // Count paths actually passed by xargs, excluding all streaming digests.
    script("sha256sum", `
if [[ "$1" == -- ]]; then
  echo "$(($# - 1))" >> "$HOME/files"
  [[ ! -e "$HOME/fail-hash" ]] || exit 1
fi
exec "${Bun.which("sha256sum")!}" "$@"
`)
    script("head", `
if [[ "$3" == */SKILL.md ]]; then
  echo 1 >> "$HOME/heads"
  [[ ! -e "$HOME/fail-head" ]] || exit 1
  if [[ -e "$HOME/race" ]]; then
    echo changed >> "$3"
    rm "$HOME/race"
  fi
fi
exec "${Bun.which("head")!}" "$@"
`)
    script("find", `
[[ ! -e "$HOME/fail-find" ]] || exit 1
exec "${Bun.which("find")!}" "$@"
`)
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: `${root}/bin:${process.env.PATH}`, HOME: join(root, "client"),
        ICHOR_HOME: join(root, "ichor"), T3CODE_HOME: join(root, "t3"),
        ICHOR_TEST: "1", ICHOR_SCAN_FIXTURE: root,
      },
      stdout: "inherit", stderr: "inherit",
    })
    process.exitCode = child.exitCode ?? 1
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
} else {
  await exercise(join(process.env.ICHOR_SCAN_FIXTURE, "host"))
}

async function exercise(home: string) {
  const store = await import("../../src/store.ts")
  const skills = await import("../../src/skills.ts")
  const { byAgent, run } = await import("../../src/servers.ts")
  // Capture the actual script on either revision while leaving SSH in charge.
  let scanScript = ""
  byAgent.run = async (_, script, env) => {
    if (env.FULL_SCAN === "1") scanScript = script
    return undefined
  }
  const host = { id: "host", ssh: "host", on: true }
  store.save("server", host)
  store.show("server", { ...host, load: {
    at: Date.now(), online: true, cores: 4, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100,
  } })

  const base = join(home, ".agents/skills")
  const owned = "skill-0"
  const foreign = "skill-1"
  const size = 32, extras = 32, bytes = 8192
  const body = "fixture-only-body"
  const doc = (name: string, tag: string) =>
    `---\nname: ${name}\ndescription: example ${tag}\n---\n${body}\n`
  const expected = new Map<string, string>()
  const ownedData = Array.from({ length: extras }, (_, j) => ({ path: `data/f-${j}`, data: Buffer.alloc(bytes, j) }))
  for (let i = 0; i < size; i++) {
    const name = `skill-${i}`
    const dir = join(base, name)
    mkdirSync(join(dir, "data"), { recursive: true })
    const files = [{ path: "SKILL.md", data: Buffer.from(doc(name, "a")) }]
    for (let j = 0; j < extras; j++) files.push({ path: `data/f-${j}`, data: Buffer.alloc(bytes, i + j) })
    for (const file of files) writeFileSync(join(dir, file.path), file.data, { mode: 0o644 })
    expected.set(name, skills.skillHash(files))
  }
  for (const [dir, prefix] of [[".claude/skills", "../../"], [".gemini/config/skills", "../../../"]] as const) {
    mkdirSync(join(home, dir), { recursive: true })
    for (const name of expected.keys()) symlinkSync(prefix + ".agents/skills/" + name, join(home, dir, name))
  }
  const state = join(home, ".ichor")
  mkdirSync(state)
  writeFileSync(join(state, "skills.json"), JSON.stringify({ skills: { [owned]: { hash: expected.get(owned) } } }))
  writeFileSync(join(home, ".agents/.skill-lock.json"), JSON.stringify({ skills: { [foreign]: { source: "fixture" } } }))
  const md = join(base, owned, "SKILL.md")
  const stamp = new Date("2024-01-01T00:00:00Z")
  utimesSync(md, stamp, stamp)

  const counter = (name: string) => readFileSync(join(home, name), "utf8").split("\n").reduce((n, s) => n + Number(s), 0)
  async function measure() {
    for (const name of ["files", "heads"]) writeFileSync(join(home, name), "")
    const start = performance.now()
    await skills.look()
    const view = skills.view()
    const ms = Math.round(performance.now() - start)
    const skillsByName = new Map(view.skills.map(row => [row.name, row]))
    const on = (name: string) => skillsByName.get(name)?.on[0]
    const hash = (name: string) => on(name)?.hash
    const description = (name: string) => skillsByName.get(name)?.description
    const signature = createHash("sha256").update(JSON.stringify(view.skills)).digest("hex")
    const stats = { ms, files: counter("files"), heads: counter("heads"), signature, ownedHash: hash(owned) }
    return { stats, on, hash, description, online: view.servers[0]?.online }
  }
  type Sample = Awaited<ReturnType<typeof measure>>
  async function repeat(change: boolean) {
    const samples: Sample[] = []
    for (let i = 0; i < 5; i++) {
      if (change) {
        writeFileSync(md, doc(owned, String(i)))
        utimesSync(md, stamp, stamp)
      }
      samples.push(await measure())
    }
    const medianMs = samples.map(s => s.stats.ms).sort((a, b) => a - b)[2]!
    console.log(JSON.stringify({ phase: change ? "one-change" : "warm", medianMs, runs: samples.map(s => s.stats) }))
    return samples
  }
  console.log(JSON.stringify({ skills: size, filesPerSkill: extras + 1, dataBytesPerSkill: extras * bytes }))
  const cold = await measure()
  console.log(JSON.stringify({ phase: "cold", ...cold.stats }))
  const warm = await repeat(false)
  const changed = await repeat(true)
  const quick = []
  for (let i = 0; i < 5; i++) {
    writeFileSync(join(home, "readlinks"), "")
    const start = performance.now()
    const result = await run(host, scanScript, { FULL_SCAN: "0" })
    const ms = Math.round(performance.now() - start)
    const entries = result.out.split("\n").filter(line => line.startsWith("@entry\t"))
    quick.push({
      ms, readlinks: counter("readlinks"), entries: entries.length,
      complete: result.ok && result.out.endsWith("@done\n") && !/^@(hash|head)\t/m.test(result.out),
      exact: entries.includes(`@entry\t.claude/skills\t${owned}\t1\t1\t../../.agents/skills/${owned}\t${base}/${owned}`),
    })
  }
  console.log(JSON.stringify({ phase: "quick", medianMs: quick.map(s => s.ms).sort((a, b) => a - b)[2], runs: quick }))

  assert(cold.online && cold.on(owned)?.ours, skills.view().servers[0]?.why ?? "missing managed fixture")
  for (const sample of quick) {
    assert(sample.complete && sample.exact)
    assert.equal(sample.entries, size * 3)
    assert(sample.readlinks > 0 && sample.readlinks < sample.entries, "batch directory lookups")
  }
  assert.equal(cold.stats.files, size * (extras + 1))
  assert.equal(cold.stats.heads, size)
  for (const [name, hash] of expected) assert.equal(cold.hash(name), hash)
  for (const sample of warm) {
    assert(sample.online)
    assert.equal(sample.stats.signature, cold.stats.signature)
    assert.equal(sample.stats.files, 0, "unchanged trees must skip content hashing")
    assert.equal(sample.stats.heads, 0, "unchanged trees must skip description reads")
  }
  for (const [i, sample] of changed.entries()) {
    assert(sample.online)
    assert.equal(sample.stats.files, extras + 1)
    assert.equal(sample.stats.heads, 1)
    assert.equal(sample.description(owned), "example " + i)
    assert.equal(sample.hash(owned), skills.skillHash([
      { path: "SKILL.md", data: Buffer.from(doc(owned, String(i))) }, ...ownedData,
    ]))
    assert.equal(sample.on(owned)?.ours, false)
    assert.equal(sample.on(foreign)?.by, "fixture")
    assert.equal(sample.hash(foreign), expected.get(foreign))
  }

  const dir = join(base, foreign)
  const file = join(dir, "data/f-0")
  async function different(previous: Sample) {
    const next = await measure()
    assert(next.online && next.hash(foreign))
    assert.notEqual(next.hash(foreign), previous.hash(foreign))
    assert.equal(next.on(foreign)?.by, "fixture")
    return next
  }
  chmodSync(file, 0o755)
  const executable = await different(changed[4]!)
  writeFileSync(file + ".new", Buffer.alloc(bytes, 255))
  renameSync(file + ".new", file)
  const replaced = await different(executable)
  const link = join(dir, "current")
  symlinkSync("data/f-0", link)
  const added = await different(replaced)
  unlinkSync(link)
  symlinkSync("data/f-1", link)
  const retargeted = await different(added)
  unlinkSync(link)
  assert.equal((await different(retargeted)).hash(foreign), replaced.hash(foreign))
  unlinkSync(file)
  const removed = await different(replaced)
  const other = join(home, ".codex/skills", foreign)
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, "SKILL.md"), doc(foreign, "secondary"))
  assert.equal((await measure()).hash(foreign), removed.hash(foreign))
  renameSync(dir, join(home, "saved"))
  const moved = await different(removed)
  assert.equal(moved.description(foreign), "example secondary")
  rmSync(other, { recursive: true })
  assert.equal((await measure()).on(foreign), undefined)
  renameSync(join(home, "saved"), dir)
  const recovered = await measure()
  assert.equal(recovered.hash(foreign), removed.hash(foreign))

  const cache = join(state, "skill-scan.v1")
  assert.equal(statSync(cache).mode & 0o777, 0o600)
  for (const line of readFileSync(cache, "utf8").trim().split("\n").slice(1)) {
    assert(!Buffer.from(line.split(" ")[2]!, "base64").toString().includes(body))
  }
  async function fallback() {
    const scan = await measure()
    assert(scan.online)
    assert.equal(scan.stats.signature, recovered.stats.signature)
    assert.equal(scan.stats.heads, size)
    assert.equal(scan.stats.files, cold.stats.files - 1)
  }
  writeFileSync(cache, "v1 broken\n")
  await fallback()
  const outside = join(home, "outside")
  renameSync(cache, outside)
  const saved = readFileSync(outside)
  symlinkSync(outside, cache)
  await fallback()
  assert.deepEqual(readFileSync(outside), saved)
  unlinkSync(cache)
  mkdirSync(cache)
  await fallback()
  rmSync(cache, { recursive: true })

  for (const failure of ["fail-find", "fail-hash", "fail-head"]) {
    writeFileSync(join(home, failure), "")
    const failed = await measure()
    assert.equal(failed.online, false, failure)
    assert.equal(failed.on(owned)?.state, "unknown")
    unlinkSync(join(home, failure))
  }
  await fallback()
  unlinkSync(cache)
  writeFileSync(join(home, "race"), "")
  assert.equal((await measure()).online, false, "edit between hashing and head read")
  const retried = await measure()
  assert(retried.online)
  assert.equal(retried.stats.heads, size)
  assert.notEqual(retried.stats.signature, recovered.stats.signature)
  console.log("Verified edits, modes, membership, links, precedence, cache fallback and failed reads")
}
