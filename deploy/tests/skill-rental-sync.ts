/** A fresh process restores the private acceptance rows, then reconciles an already awake rental. */
import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, lstatSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { discover } from "../skill-discovery.ts"
import { skillDiscoveryPath } from "../tests.ts"

if (!process.env.ICHOR_SKILL_FIXTURE) {
  const tools = skillDiscoveryPath()
  const root = mkdtempSync("/tmp/ichor-skill-rental-")
  try {
    for (const phase of ["seed", "restart"]) {
      const child = Bun.spawnSync([process.execPath, import.meta.path, phase], {
        env: { HOME: root, PATH: tools, ICHOR_HOME: join(root, "ichor"), ICHOR_TEST: "1",
          ICHOR_SKILL_FIXTURE: root, T3CODE_HOME: join(root, "t3"), AGENT37_KEY: "fixture-only",
          AGENT37_EXEC_URL: "http://fixture.invalid/v1" },
        stdout: "inherit", stderr: "inherit",
      })
      assert.equal(child.exitCode, 0, phase)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  process.exit(0)
}

const root = process.env.ICHOR_SKILL_FIXTURE
const worker = join(root, "worker")
const gitHome = join(root, "git-host")
mkdirSync(gitHome, { recursive: true })
const repo = join(root, "library.git")
const snapshot = join(root, "rows")
const name = "rental-probe"
const path = `skills/${name}/SKILL.md`
const body = (version: string, slug = name) => `---\nname: ${slug}\ndescription: Check ${version}.\n---\nRead ${version}.\n`
const file = (slug: string) => join(worker, ".agents/skills", slug, "SKILL.md")
const store = await import("../../src/store.ts")
const { privateTable } = await import("../../src/private-store.ts")
const rows = privateTable("skills_accepted")
const home = await import("../../src/home.ts")
const skills = await import("../../src/skills.ts")
const { defaults } = await import("../../src/elastic.ts")
const { byAgent } = await import("../../src/servers.ts")
const load = { online: true, at: Date.now(), cores: 4, load1: 0, freeGb: 8, totalGb: 16 }
store.save("server", { id: "git", ssh: null, on: true, load })
async function bash(dir: string, script: string, env: Record<string, string>, input: string) {
  const p = Bun.spawn(["bash", "-c", script], {
    cwd: dir, env: { PATH: process.env.PATH!, HOME: dir, ...env },
    stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe",
  })
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { ok: code === 0, out, err }
}
const installs: string[] = []
const denied = ["private-canary", "other-project-canary", "waiting-canary", "ghp_" + "x".repeat(30)]
function inspect(input: string) {
  for (const line of input.split("\n")) {
    if (!line.startsWith("INSTALL ")) continue
    const [, slug, hash, , , archive] = line.split(" ")
    assert.equal(slug, name)
    const tar = Buffer.from(archive!, "base64")
    for (const marker of denied) assert(!tar.includes(marker))
    installs.push(hash!)
  }
}
const peer = () => store.get("server", "rental")!
function connected(up: boolean) {
  store.show("server", { ...peer(), load: { ...load, online: up }, agent: { joined: 1, connected: up } })
}
let withdrawAtFallback = false
let interrupt = false
let hold: (() => Promise<void>) | undefined
byAgent.run = async (server, script, env, input) => {
  if (server.id === "git") return bash(gitHome, script, env, input)
  if (server.id.startsWith("policy-")) {
    for (const line of input.split("\n").filter(line => line.startsWith("INSTALL "))) {
      assert([name, "legacy"].includes(line.split(" ")[1]!))
      const tar = Buffer.from(line.split(" ")[5]!, "base64")
      for (const marker of denied) assert(!tar.includes(marker))
    }
    return bash(join(root, server.id), script, env, input)
  }
  assert.equal(server.id, "rental")
  if (input && withdrawAtFallback) {
    withdrawAtFallback = false
    await withdraw(name)
    return undefined
  }
  if (!server.agent?.connected) return undefined
  if (!input && hold) await hold()
  inspect(input)
  if (input && interrupt) {
    interrupt = false
    connected(false)
    const partial = await bash(worker, script, env, input.slice(0, -8))
    assert(!partial.ok && partial.out.includes("@truncated"))
    return { ok: false, out: "", err: "connection lost" }
  }
  return bash(worker, script, env, input)
}
// Run the actual Agent 37 exec envelope. Skip system profiles so they cannot reset the fixture HOME.
let execCalls = 0
const originalFetch = globalThis.fetch
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  assert.equal(String(url), "http://fixture.invalid/v1/instances/fixture/exec")
  const { command } = JSON.parse(String(init?.body)) as { command: string }
  const encoded = /printf %s '([^']*)' \| base64 -d > \$d\/i/.exec(command)
  assert(encoded)
  inspect(Buffer.from(encoded[1]!, "base64").toString())
  execCalls++
  const r = await bash(worker, command.replace("bash -l $d/s", "bash --noprofile -l $d/s"), {}, "")
  return Response.json({ exit_code: r.ok ? 0 : 1, stdout: r.out, stderr: r.err })
}) as typeof fetch

async function refresh() {
  store.save("settings", { id: "main", rent: { ...defaults }, home: repo })
  await home.refresh()
  assert.equal(home.status().state, "ok")
}
async function write(version: string) {
  const result = await home.save([{ op: "write", path, text: body(version) }], "Update skill", "the owner")
  assert(result.ok && result.pushed)
}
async function withdraw(slug: string) {
  const result = await home.save([{ op: "remove", path: `skills/${slug}/SKILL.md` }], "Withdraw skill", "the owner")
  assert(result.ok && result.pushed)
}
function accept(slug = name) {
  const hash = skills.text(slug)!.hash
  assert(skills.accept(slug, hash).ok)
  return hash
}
async function until(label: string, check: () => boolean) {
  const deadline = Date.now() + 8000
  while (!check()) {
    assert(Date.now() < deadline, label)
    await Bun.sleep(10)
  }
}
async function verified(version: string) {
  const hash = rows.get(name)!.hash
  await until(`awake rental missing ${version}`, () => skills.view().skills.find(s => s.name === name)
    ?.on.some(s => s.server === "rental" && s.ours && s.hash === hash) === true)
  assert.equal(readFileSync(file(name), "utf8"), body(version))
  const manifest = JSON.parse(readFileSync(join(worker, ".ichor/skills.json"), "utf8"))
  assert.equal(manifest.skills[name].commit, rows.get(name)!.commit_sha)
  console.log("Verified rental", version, hash)
}

if (process.argv[2] === "seed") {
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: root })
    assert.equal(r.exitCode, 0, r.stderr.toString())
  }
  git("init", "-b", "main", "seed")
  for (const [slug, version] of Object.entries({ [name]: "first", legacy: "shared", unaccepted: "waiting-canary", waiting: denied[2]!, foreign: "foreign", locked: "locked" })) {
    mkdirSync(join(root, "seed/skills", slug), { recursive: true })
    writeFileSync(join(root, "seed/skills", slug, "SKILL.md"), body(version, slug))
  }
  mkdirSync(join(root, "seed/god/other"), { recursive: true })
  writeFileSync(join(root, "seed/god/other/INSTRUCTIONS.md"), denied[1]!)
  mkdirSync(join(root, "ichor/gods/other/skills/private"), { recursive: true })
  writeFileSync(join(root, "ichor/gods/other/skills/private/SKILL.md"), body(denied[0]!, "private"))
  git("-C", "seed", "add", ".")
  git("-C", "seed", "-c", "user.name=Fixture", "-c", "user.email=test@localhost", "commit", "-m", "Seed")
  git("clone", "--bare", "seed", repo)
  await refresh()
  for (const slug of [name, "legacy"]) {
    accept(slug)
    const row = rows.get(slug)!
    rows.set(slug, { ...row, target: "own" })
  }
  for (let i = 1; i <= 4; i++) {
    const id = "policy-" + i
    mkdirSync(join(root, id))
    const server = store.save("server", { id, ssh: null, on: true, load,
      rented: { instance: id, state: "awake", made: 1 } })
    await skills.bring(server)
    for (const slug of [name, "legacy"]) {
      const location = join(root, id, ".agents/skills", slug, "SKILL.md")
      assert(existsSync(location), `Legacy acceptance missing on ${id}: ${slug}`)
      assert.equal(readFileSync(location, "utf8"), body(slug === name ? "first" : "shared", slug))
    }
  }
  const accepted = skills.view().skills.filter(skill => skill.accepted)
  assert.equal(accepted.length, 2)
  for (const row of accepted) {
    assert(!("to" in row))
    const rentals = row.on.filter(item => item.server.startsWith("policy-"))
    assert.equal(rentals.length, 4)
    assert(rentals.every(item => item.state === "same" && item.ours))
  }
  console.log("Two legacy acceptances verified on four awake rentals")
  await withdraw("legacy")
  accept("foreign")
  accept("locked")
  assert(!("target" in rows.get("locked")!))
  writeFileSync(snapshot, JSON.stringify(rows.entries()))
  process.exit(0)
}

for (const [key, row] of JSON.parse(readFileSync(snapshot, "utf8"))) rows.set(key, row)
mkdirSync(join(worker, ".agents/skills/foreign"), { recursive: true })
writeFileSync(file("foreign"), "local")
writeFileSync(join(worker, ".agents/.skill-lock.json"), JSON.stringify({ skills: { locked: { source: "external" } } }))
store.save("project", { id: "one", name: "One", url: repo, branch: "main", rule: "any", servers: [],
  push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
store.save("server", { id: "rental", ssh: null, on: true, rented: { instance: "fixture", project: "one", state: "awake", made: 1 } })
connected(true)
const stop = new AbortController()
skills.skillsTiming.tickMs = 300_000
const loop = skills.skillsLoop(stop.signal)
try {
  await refresh()
  await verified("first")
  await Promise.all([skills.bring(peer()), skills.bring(peer())])
  assert.deepEqual(installs, [rows.get(name)!.hash])

  await write("second")
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  hold = async () => { entered.resolve(); await gate.promise }
  const stale = skills.bring(peer())
  await entered.promise
  accept()
  hold = undefined
  interrupt = true
  gate.resolve()
  await assert.rejects(stale)
  assert(!interrupt)
  assert.equal(readFileSync(file(name), "utf8"), body("first"))
  connected(true)
  await verified("second")
  assert.deepEqual(installs.slice(1), [rows.get(name)!.hash, rows.get(name)!.hash])
  await write("third")
  assert.deepEqual(skills.ownerSaved({ [path]: body("third") }), [name])
  await verified("third")
  await withdraw(name)
  await until("managed withdrawal", () => !existsSync(file(name)))
} finally {
  stop.abort()
  await loop
}

// Provision and wake use the same serialized entry point before load or agent attachment.
store.show("server", { ...peer(), on: false, load: undefined, agent: undefined, rented: { ...peer().rented!, state: "making" } })
await write("withdrawn")
accept()
withdrawAtFallback = true
await assert.rejects(skills.bring(peer()), /library changed/)
assert(!withdrawAtFallback && !existsSync(file(name)))
await write("third")
accept()
// Simulate an older private row that passed a less strict secret check.
const data = Buffer.from(body(denied[3]!, "waiting"))
rows.set("waiting", { ...rows.get(name)!, name: "waiting",
  hash: skills.skillHash([{ path: "SKILL.md", data }]),
  files_json: JSON.stringify([{ path: "SKILL.md", b64: data.toString("base64"), exec: false }]) })
const before = peer()
store.show("server", { ...before, rented: { ...before.rented!, project: "other" } })
await assert.rejects(skills.bring(before), /no longer available/)
assert(!existsSync(file(name)))
store.show("server", before)
await skills.bring(peer())
assert.equal(readFileSync(file(name), "utf8"), body("third"))
await write("fourth")
accept()
await skills.bring(peer())
assert.equal(readFileSync(file(name), "utf8"), body("fourth"))
assert(execCalls >= 6)
console.log("Agent 37 exec commands", execCalls)
for (const relative of readdirSync(worker, { recursive: true, encoding: "utf8" })) {
  const disk = join(worker, relative)
  if (!lstatSync(disk).isFile()) continue
  const bytes = readFileSync(disk)
  for (const marker of denied) assert(!bytes.includes(marker))
}
globalThis.fetch = originalFetch
await discover(worker, name, "Check fourth.", body("fourth"))
assert.equal(readFileSync(file("foreign"), "utf8"), "local")
for (const slug of ["legacy", "private", "waiting", "unaccepted", "locked"]) assert(!existsSync(file(slug)))
