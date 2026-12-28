import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { SkillDraft } from "../../src/skill-method.ts"
import type { Me } from "../../src/auth.ts"

const hero = process.argv.includes("--hero")
const gitEnv = { GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" }
if (!process.env.DRAFT_FIXTURE) {
  const root = mkdtempSync("/tmp/ichor-drafts-")
  try {
    for (const phase of ["save", "interrupt", "recover"]) {
      const child = Bun.spawnSync([process.execPath, import.meta.path, phase, ...(hero ? ["--hero"] : [])], {
        cwd: root,
        env: { HOME: process.env.HOME!, PATH: process.env.PATH!, ICHOR_HOME: join(root, "ichor"), ICHOR_TEST: "1",
          DRAFT_FIXTURE: root, T3CODE_HOME: join(root, "t3"), ...gitEnv },
        stdout: "inherit", stderr: "inherit",
      })
      assert.equal(child.exitCode, phase === "interrupt" ? 42 : 0, phase)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
  process.exit(0)
}

const root = process.env.DRAFT_FIXTURE
const phase = process.argv[2]
const repo = join(root, "library.git")
const snapshot = join(root, "saved")
globalThis.fetch = Object.assign(async (): Promise<Response> => { throw new Error("External requests are disabled") }, { preconnect: () => {} }) as typeof fetch
const { allOrders } = await import("../../src/orders.ts")
const { allow } = await import("../../src/allow.ts")
const { all, get, save, savePeople } = await import("../../src/store.ts")
const { BALANCED } = await import("../../src/model-sets.ts")
const { byAgent } = await import("../../src/servers.ts")
const { defaults } = await import("../../src/elastic.ts")
const skills = await import("../../src/skills.ts")
const { privateTable } = await import("../../src/private-store.ts")
const accepted = privateTable("skills_accepted")
const order = (await allOrders())["skills.draft"]
assert.equal(typeof order, "function", "Missing private skill draft order")
const owner: Me = { id: "owner", owner: true, session: "fixture" }
const project = save("project", { id: "workspace", name: "Example", branch: "main", url: "https://example.invalid",
  rule: "any", members: ["member", "manager"], models: BALANCED, servers: [], push: "ask" })
savePeople(project.id, ["member", "manager"], [], ["manager"])
const q = save("quest", { id: "delivery-canary", project: project.id, n: 1, round: 1, state: "delivered",
  title: "Private example", goal: "Do not share", at: 1 })
const task = save("task", { id: "part", quest: q.id, n: 1, title: "Repair", brief: "Private example",
  state: "done", tries: 1, after: [], result: "Fixed mobile overflow. Contact person@example.invalid." })
save("task", { ...task, id: "unfinished", n: 2, state: "running", result: "Added search." })
const other = save("quest", { ...q, id: "other", n: 2, built: "Fixed mobile overflow." })
const questSource = { kind: "quest", id: q.id }
const source = hero ? heroFixture() : questSource
function heroFixture() {
  const leader = save("leader", { id: q.id, project: project.id, name: "PortraitCanary", field: "Search",
    avatar: 1, xp: 900, level: 20, delivered: 1, done: [q.id], memory: [], skills: [], at: 1 })
  const transcript = "TranscriptCanary token=sample000000 person@example.invalid /home/fixture"
  const now = { key: "run-canary", commit: "commit-canary", tree: "tree-canary", server: "owned",
    code: 0, ms: 1, at: 1, last: transcript }
  const what = { run: "bun mobile-canary.ts", why: "Check mobile overflow." }
  const proof = { id: "P1", n: task.n, state: "ok" as const, what, now }
  const delivery = save("quest", { ...q, hero: leader.id, built: "Fixed mobile overflow.", words: [transcript],
    commit: now.commit, proofs: [proof], asked: [{ of: 1, what: "Fix mobile overflow.", there: true, saw: transcript, proofs: [proof.id] }] })
  const completed = save("task", { ...task, commit: now.commit, prove: [what], proofs: [proof] })
  const empty = save("leader", { ...leader, id: "unproven", done: ["unsupported", "foreign"] })
  save("quest", { ...q, id: "unsupported", n: 3, hero: empty.id, built: delivery.built })
  save("task", { ...task, id: "unsupported-task", quest: "unsupported" })
  const foreign = save("project", { ...project, id: "elsewhere" })
  save("quest", { ...delivery, id: "foreign", project: foreign.id, hero: empty.id })
  save("task", { ...completed, id: "foreign-task", quest: "foreign" })
  return { kind: "hero", id: leader.id }
}
const records = () => [all("leader"), all("quest"), all("task"), all("message")]
const originalRecords = structuredClone(records())
const questFile = join(root, "quest-draft")
async function unchanged() {
  if (!hero) return
  assert.deepEqual(await send("open", { source: questSource }), JSON.parse(readFileSync(questFile, "utf8")))
  assert.deepEqual(records(), originalRecords)
}
const ticket = "fixture"
async function send(action: string, fields: object = {}) {
  const request = { action, source, ticket, ...fields }
  const reply = await order(request, owner) as { skillDraft: { ticket: string; output: string } }
  assert.deepEqual(Object.keys(reply), ["skillDraft"])
  assert.equal(reply.skillDraft.ticket, ticket)
  const draft = JSON.parse(reply.skillDraft.output) as SkillDraft
  if (hero) assert.doesNotMatch(JSON.stringify({ ...draft, source: undefined }), /canary|sample000000|example[.]invalid|workspace|\/home\/fixture|search/i)
  return draft
}

const calls: string[] = []
const installs: string[] = []
const load = { online: true, at: Date.now(), cores: 4, load1: 0, freeGb: 8, totalGb: 16 }
for (const id of ["owned", "rental"]) {
  mkdirSync(join(root, id), { recursive: true })
  save("server", { id, ssh: null, on: true, load,
    ...(id === "rental" && { rented: { instance: "fixture", state: "awake" as const, made: 1 } }) })
}
byAgent.run = async (server, script, env, input) => {
  assert(["owned", "rental"].includes(server.id))
  calls.push(server.id)
  for (const line of input.split("\n")) if (line.startsWith("INSTALL ")) installs.push(server.id + "/" + line.split(" ")[1])
  const cwd = join(root, server.id)
  const p = Bun.spawn(["bash", "-c", script], { cwd,
    env: { PATH: process.env.PATH!, ...env, HOME: cwd, ...gitEnv },
    stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe" })
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()])
  if (phase === "interrupt" && env.SKILL_NAME && /^@pushed /m.test(out)) process.exit(42)
  return { ok: code === 0, out, err }
}
function git(...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd: root })
  assert.equal(r.exitCode, 0, r.stderr.toString())
  return r.stdout.toString()
}
const stop = new AbortController()
skills.skillsTiming.tickMs = 300_000
const loop = phase === "recover" ? skills.skillsLoop(stop.signal) : undefined
save("settings", { id: "main", home: repo, rent: { ...defaults, on: false } })
if (phase === "save") {
  if (hero) {
    const quest = await send("open", { source: questSource })
    const prior = await send("save", { source: questSource, revision: quest.revision, name: quest.name,
      text: quest.text + "- Repeat the check with longer content.\n" })
    writeFileSync(questFile, JSON.stringify(prior))
  }
  const first = await send("open")
  assert.deepEqual(first.source, source)
  if (hero) {
    assert.match(first.text, /## When to use[^]*## Steps[^]*## Verification/)
    await assert.rejects(send("open", { source: { ...source, id: "unproven" } }), /evidence|proof|verified/i)
  }
  assert.deepEqual(get("project", project.id)?.owners, ["manager"])
  const denied: Me[] = ["guest", "member", "manager"].map(id => ({ ...owner, owner: false, id }))
  denied.push({ ...owner, trying: true })
  for (const action of ["open", "save", "cancel", "accept"]) {
    const fields = action === "open" ? {} : { revision: first.revision,
      ...(action === "save" && { name: first.name, text: first.text }) }
    const request = { action, source, ticket, ...fields }
    for (const me of denied) {
      assert.throws(() => allow(me, "skills.draft", request), /Only the owner/)
      await assert.rejects(async () => order(request, me), /Only the owner/)
    }
    if (hero) {
      await assert.rejects(send(action, { ...fields, source: { ...source, id: "missing" } }), /leader|hero/i)
    } else {
      save("quest", { ...q, state: "working" })
      await assert.rejects(send(action, fields), /delivered/)
      save("quest", q)
    }
    const active = get("project", project.id)!
    save("project", { ...active, archived: 1 })
    await assert.rejects(send(action, fields), /active workspace|archived/i)
    save("project", active)
    await assert.rejects(send(action, { ...fields, source: { ...source, kind: "unknown" } }))
    await assert.rejects(send(action, { ...fields, source: { ...source, project: "wrong" } }))
  }
  assert.deepEqual(first, await send("open"))
  assert.doesNotMatch(first.text, /canary|example\.invalid|search/i)
  assert.match(first.text, hero ? /mobile|responsive layout|narrowest width/i : /narrowest width/)
  const { name, revision } = first
  const text = first.text + "- Compare the final result with the original example.\n"
  const edited = await send("save", { name, text, revision })
  assert.notEqual(edited.revision, revision)
  assert.equal(edited.text, text)
  await assert.rejects(send("save", { name, text, revision }), /revision/)
  await assert.rejects(send("accept", { revision }), /revision/)
  await assert.rejects(send("accept", { revision: edited.revision, text: first.text }))
  await assert.rejects(send("save", { name, text: text + "person@example.invalid", revision: edited.revision }))
  const second = { source: hero ? questSource : { ...source, id: other.id } }
  const separate = await send("open", second)
  await assert.rejects(send("accept", { revision: separate.revision }), /revision/)
  await assert.rejects(send("accept", { ...second, revision: edited.revision }), /revision/)
  assert.deepEqual(await send("cancel", { revision: edited.revision }), edited)
  assert.deepEqual(await send("open"), edited)
  if (hero) {
    const settings = get("settings", "main")!
    save("settings", { ...settings, home: "" })
    await assert.rejects(send("accept", { revision: edited.revision }), /turned off/)
    assert.equal(get("settings", "main")?.home, "")
    assert.deepEqual(await send("open"), edited)
    await unchanged()
  }
  assert.deepEqual(calls, [])
  for (const id of ["owned", "rental"]) assert.equal(existsSync(join(root, id, ".agents/skills")), false)
  assert.equal(existsSync(repo), false)
  assert.equal(accepted.all().length, 0)
  writeFileSync(snapshot, JSON.stringify(edited))
  git("init", "--bare", "-b", "main", repo)
  console.log("Owner only, delivered and active, private edits, stale requests, cancellation and zero transports")
  process.exit(0)
}

const saved: SkillDraft = JSON.parse(readFileSync(snapshot, "utf8"))
if (phase === "interrupt") {
  assert.deepEqual(await send("open"), saved)
  await unchanged()
  assert.deepEqual(calls, [])
  await send("accept", { revision: saved.revision })
  assert.fail("Expected interruption after push")
}
const history = () => git("--git-dir", repo, "log", "--format=%B")
// A valid receipt alone must never authorize a replacement file.
git("clone", repo, "writer")
function replace(text: string) {
  writeFileSync(join(root, "writer/skills", saved.name, "SKILL.md"), text)
  git("-C", "writer", "-c", "user.name=Fixture", "-c", "user.email=test@localhost", "commit", "-am", "Edit")
  git("-C", "writer", "push", "origin", "HEAD:main")
}
replace(saved.text + "- Repeat the test with another example.\n")
await assert.rejects(send("open"), /verify acceptance/)
assert.equal(accepted.all().length, 0)
assert.deepEqual(installs, [])
replace(saved.text)
const before = history()
assert.doesNotMatch(before, /canary|sample000000|workspace|example[.]invalid/i)
async function installed(draft: SkillDraft) {
  for (const id of ["owned", "rental"]) {
    const path = join(root, id, ".agents/skills", draft.name, "SKILL.md")
    const deadline = Date.now() + 15000
    while (!existsSync(path) && Date.now() < deadline) await Bun.sleep(20)
    assert.deepEqual(readFileSync(path), Buffer.from(draft.text))
  }
}
const recovered = await send("open")
assert.deepEqual(recovered, { ...saved, status: "accepted" })
assert.equal(history(), before)
await installed(saved)
if (hero) {
  assert.deepEqual(await send("open"), recovered)
  assert.deepEqual(await send("accept", { revision: saved.revision }), recovered)
  await unchanged()
  stop.abort()
  await loop
  assert.equal(history(), before)
  assert.equal(before.match(/Ichor-Save:/g)?.length, 1)
  assert.equal(accepted.all().length, 1)
  assert.equal(git("--git-dir", repo, "show", "HEAD:skills/" + saved.name + "/SKILL.md"), saved.text)
  assert.deepEqual(installs.sort(), ["owned/" + saved.name, "rental/" + saved.name])
  console.log("Hero acceptance recovered once, quest draft and history unchanged, exact owned and rented installs", installs)
  process.exit(0)
}
const second = { source: { ...source, id: other.id } }
const original = await send("open", second)
assert.equal(original.name, saved.name)
await assert.rejects(send("accept", { ...second, revision: original.revision }), /taken/)
const name = "review-layout"
const revised = await send("save", { ...second, revision: original.revision, name, text: original.text.replace(original.name, name) })
const accept = () => send("accept", { ...second, revision: revised.revision })
for (const result of await Promise.all([accept(), accept()])) assert.equal(result.status, "accepted")
assert.equal(history().match(/Ichor-Save:/g)?.length, 2)
assert.equal(accepted.all().length, 2)
await installed(revised)
const expected: string[] = []
for (const draft of [saved, revised]) {
  assert.equal(git("--git-dir", repo, "show", "HEAD:skills/" + draft.name + "/SKILL.md"), draft.text)
  for (const id of ["owned", "rental"]) expected.push(id + "/" + draft.name)
}
stop.abort()
await loop
assert.deepEqual(installs.sort(), expected.sort())
console.log("Restart after Git push, collision, concurrent acceptance and exact owned and rented installs", installs)
