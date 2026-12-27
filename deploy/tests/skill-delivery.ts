// Real Git snapshot, scanner, tar extraction and receiver, all in temporary homes.
import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const root = mkdtempSync("/tmp/ichor-delivery-")
process.env.ICHOR_TEST = "1"
process.env.ICHOR_HOME = join(root, "ichor")
process.env.T3CODE_HOME = join(root, "t3")
process.env.HOME = root
const store = await import("../../src/store.ts")
const home = await import("../../src/home.ts")
const skills = await import("../../src/skills.ts")
const { byAgent } = await import("../../src/servers.ts")
const { defaults } = await import("../../src/elastic.ts")

const worker = join(root, "worker")
const library = join(root, "library")
const canonical = (name: string) => join(worker, ".agents/skills", name)
const claude = (name: string) => join(worker, ".claude/skills", name)
const gemini = (name: string) => join(worker, ".gemini/config/skills", name)
const openCode = (name: string) => join(worker, ".opencode/skills", name)
const doc = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n`
function put(dir: string, contents: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), contents)
}
const load = { online: true, at: Date.now(), cores: 2, load1: 0, freeGb: 4, totalGb: 8 }
const peer = () => store.get("server", "worker")!
const bring = () => skills.bring(peer())
const on = (name: string) => skills.view().skills.find(s => s.name === name)?.on.find(s => s.server === "worker")
const failures: string[] = []
async function check(label: string, run: () => Promise<void>) {
  try {
    await run()
    console.log("PASS", label)
  } catch (error) {
    failures.push(label)
    console.error("FAIL", label, String(error))
  }
}

try {
  for (const dir of [worker, join(root, "git")]) mkdirSync(dir)
  const names = ["repair", "collision", "shadow", "orphan", "bundle", "neighbor", "retargeted", "locked", "local"]
  for (const name of names) put(join(library, "skills", name), doc(name, "Shared"))
  const paths = ["a".repeat(101), "d".repeat(160) + "/run.sh", "z".repeat(99) + "/run.sh"]
  const content = Buffer.from([0, 1, 255])
  for (const path of paths) {
    const file = join(library, "skills/bundle", path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content, { mode: 0o755 })
  }
  for (const args of [["init", "-b", "main"], ["add", "."], ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "Seed"], ["clone", "--bare", ".", join(root, "repo.git")]]) {
    const git = Bun.spawnSync(["git", ...args], { cwd: library })
    assert.equal(git.exitCode, 0, git.stderr.toString())
  }
  byAgent.run = async (server, script, env, input) => {
    const dir = join(root, server.id)
    const result = Bun.spawnSync(["bash", "-c", script], {
      cwd: dir, env: { PATH: process.env.PATH!, HOME: dir, ...env }, stdin: Buffer.from(input),
    })
    return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() }
  }
  store.save("server", { id: "git", ssh: null, on: true, load })
  store.save("settings", { id: "main", rent: { ...defaults }, home: join(root, "repo.git") })
  await home.refresh()
  assert.equal(home.status().state, "ok", JSON.stringify(home.status()))
  store.save("server", { id: "worker", ssh: null, on: true, load })
  function accept(name: string) {
    const hash = skills.text(name)!.hash
    assert(skills.accept(name, hash).ok)
    return hash
  }

  const hash = accept("repair")
  accept("shadow")
  for (const name of ["retargeted", "locked", "local"]) accept(name)
  await bring()
  for (const name of ["repair", "retargeted", "locked", "local"]) rmSync(canonical(name), { recursive: true })
  rmSync(claude("retargeted"))
  symlinkSync("elsewhere", claude("retargeted"))
  writeFileSync(join(worker, ".agents/.skill-lock.json"), JSON.stringify({ skills: { locked: { source: "external" } } }))
  mkdirSync(canonical("local"))
  writeFileSync(join(canonical("local"), "notes"), "Keep me")
  await check("missing managed directory repaired with both links", async () => {
    await bring()
    assert.equal(on("repair")?.state, "same")
    assert(on("repair")?.ours)
    assert.equal(on("repair")?.hash, hash)
    for (const dir of [claude("repair"), gemini("repair")]) assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), doc("repair", "Shared"))
  })

  await check("recovery preserves redirected links, locks and local files", async () => {
    assert.equal(readlinkSync(claude("retargeted")), "elsewhere")
    assert.equal(readlinkSync(gemini("retargeted")), "../../../.agents/skills/retargeted")
    assert(!existsSync(canonical("retargeted")))
    assert(!existsSync(canonical("locked")))
    assert.equal(readlinkSync(claude("locked")), "../../.agents/skills/locked")
    assert.equal(readFileSync(join(canonical("local"), "notes"), "utf8"), "Keep me")
    assert(!existsSync(join(canonical("local"), "SKILL.md")))
  })

  put(openCode("collision"), doc("collision", "Local"))
  put(openCode("shadow"), doc("shadow", "Local"))
  accept("collision")
  await bring()
  await check("OpenCode copy blocks a competing install", async () => {
    assert.equal(on("collision")?.state, "different")
    assert(!existsSync(canonical("collision")))
    assert.equal(readFileSync(join(openCode("collision"), "SKILL.md"), "utf8"), doc("collision", "Local"))
  })
  await check("OpenCode override prevents a false match", async () => {
    assert.equal(on("shadow")?.state, "different")
    assert.equal(on("shadow")?.ours, false)
    assert.equal(readFileSync(join(openCode("shadow"), "SKILL.md"), "utf8"), doc("shadow", "Local"))
    assert.equal(readFileSync(join(canonical("shadow"), "SKILL.md"), "utf8"), doc("shadow", "Shared"))
  })

  // Remove the other foreign blockers so this startup check isolates just orphan.
  for (const name of ["local", "retargeted"]) put(canonical(name), doc(name, "Local"))
  accept("orphan")
  symlinkSync("../../.agents/skills/orphan", claude("orphan"))
  symlinkSync("../../../.agents/skills/orphan", gemini("orphan"))
  await check("unowned dangling links stay untouched and cannot pass startup", async () => {
    const before = peer()
    store.show("server", { ...before, rented: { instance: "fixture", state: "making", made: 1 } })
    try {
      await assert.rejects(bring(), /not current/)
      assert(!existsSync(canonical("orphan")))
      assert.equal(readlinkSync(claude("orphan")), "../../.agents/skills/orphan")
      assert.equal(readlinkSync(gemini("orphan")), "../../../.agents/skills/orphan")
    } finally {
      store.show("server", before)
    }
  })

  await check("long companion names, modes, bytes and neighboring install", async () => {
    const hash = accept("bundle")
    accept("neighbor")
    await bring()
    assert.equal(on("bundle")?.hash, hash)
    assert(on("neighbor")?.ours)
    for (const path of paths) {
      const file = join(canonical("bundle"), path)
      assert.deepEqual(readFileSync(file), content)
      assert(lstatSync(file).mode & 0o100)
    }
  })
  assert.deepEqual(failures, [])
} finally {
  rmSync(root, { recursive: true, force: true })
}
