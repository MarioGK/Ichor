/** Real God steps with a private store, a controlled clock and a local stand-in for a successful start. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const phase = process.env.ICHOR_GOD_WAIT_PHASE
if (!phase) {
  const dir = mkdtempSync(join(tmpdir(), "ichor-god-waits-"))
  try {
    for (const step of ["seed", "cut", "resume", "repair"]) {
      const child = Bun.spawn([process.execPath, import.meta.path], {
        stdout: "inherit", stderr: "inherit",
        env: {
          HOME: dir, PATH: `${dir}/bin:${process.env.PATH}`, ICHOR_HOME: join(dir, "data"),
          T3CODE_HOME: join(dir, "none"), GIT_CONFIG_NOSYSTEM: "1",
          ICHOR_TEST: "1", ICHOR_EMPTY: "1", ICHOR_GOD_WAIT_PHASE: step,
        },
      })
      assert.equal(await child.exited, 0, step)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  process.exit(0)
}

const dir = process.env.HOME!
const epoch = Date.UTC(2026, 11, 26)
let now = epoch
Date.now = () => now
const { all, get, save, listen, openStore } = await import("../../src/store.ts")
const { godStep, wish } = await import("../../src/god.ts")
const { openNeeds } = await import("../../src/needs.ts")
const { waitTiming } = await import("../../src/waits.ts")
await openStore()
waitTiming.delayMs = 1234
const model = "claudeAgent/x"
const project = () => get("project", "p")!
const tick = () => godStep(project())
const note = (id: string) => get("message", id)!
const notices = () => all("message").filter(m => m.id.startsWith("waits-"))
const needs = () => openNeeds({ quests: [], messages: all("message"), projects: all("project"), users: [] })
function server(on: boolean, freeGb = 0) {
  save("server", { id: "local", ssh: null, on,
    load: { at: now, online: true, cores: 16, load1: 1, totalGb: 40, freeGb, diskGb: 100 } })
}
function choose(god: string) {
  save("project", { ...project(), models: { ...project().models, god } })
}

if (phase === "seed") {
  save("project", { id: "p", name: "private-name", url: join(dir, "repo"), branch: "main",
    rule: "only", servers: ["local"], push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model } })
  server(true)
  wish(project(), { id: "first", text: "private-text", by: "owner" })
  await tick()
  assert.equal(project().godWait?.since, epoch)
  assert.deepEqual(notices(), [])
  process.exit(0)
}

now += waitTiming.delayMs
if (phase === "cut") {
  now--
  const next = wish(project(), { id: "second", text: "private-text", by: "owner" })
  save("message", { ...next, ownerOnly: true })
  await tick()
  assert.deepEqual(project().godWait?.notes, ["first", "second"])
  assert.equal(project().godWait?.since, epoch)
  assert.deepEqual(notices(), [])
  now++
  listen(c => {
    if (c.kind === "project" && "doc" in c && c.doc.godWait?.notice) process.exit(0)
  })
  await tick()
  assert.fail("The notice ID must be durable before telling")
}

if (phase === "resume") {
  assert.equal(project().godWait?.notice, "waits-first-1")
  assert.deepEqual(notices(), [])
  await tick()
  await tick()
  assert.deepEqual(notices().map(m => m.id), ["waits-first-1"])
  assert.equal(notices()[0]!.ownerOnly, true)
  assert.ok(!notices()[0]!.asks)
  assert.deepEqual(needs(), [])

  server(false)
  await tick()
  assert.match(note("waits-first-2").text, /server/i)
  assert.equal(note("waits-first-2").asks, true)
  assert.equal(note("waits-first-2").about, "first")
  assert.equal(needs().length, 1)
  choose("")
  await tick()
  assert.match(note("waits-first-3").text, /model/i)
  assert.ok(!note("waits-first-2").asks)
  assert.equal(needs().length, 1)
  choose(model)
  await tick()
  assert.equal(note("waits-first-4").text, note("waits-first-2").text)
  assert.ok(!note("waits-first-3").asks)
  assert.equal(needs()[0]?.message, "waits-first-4")
  process.exit(0)
}

await tick()
assert.equal(notices().length, 4)
const before = needs()
assert.equal(before.length, 1)
now++
wish(project(), { id: "third", text: "private-text", by: "owner" })
await tick()
assert.deepEqual(project().godWait?.notes, ["first", "second", "third"])
save("message", { ...note("first"), note: "done" })
assert.deepEqual(needs(), before)
await tick()
assert.equal(note("waits-first-4").about, "second")
assert.deepEqual(needs(), before)
assert.equal(notices().length, 4)

server(true)
await tick()
assert.deepEqual(needs(), [])
assert.ok(!note("waits-first-4").asks)
assert.equal(notices().length, 4)
server(false)
await tick()
assert.equal(needs().length, 1)
assert.equal(project().godWait?.notice, "waits-second-6")
for (const m of notices()) assert.doesNotMatch(m.text, /private-|claudeAgent/)

mkdirSync(join(dir, "bin"))
writeFileSync(join(dir, ".bash_profile"), 'export PATH="$HOME/bin:$PATH"\n')
writeFileSync(join(dir, "bin/t3"), `#!/usr/bin/env bash
case "$1 $2" in
  "thread list") echo '[]' ;;
  "thread start") cat >/dev/null; echo '{"threadId":"fresh"}' ;;
  "thread show") echo '{"thread":{"status":"running","branch":"b","runCount":1},"messages":[]}' ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 })
for (const args of [["init", "-q", "-b", "main", "repo"],
  ["-C", "repo", "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"]]) {
  const git = Bun.spawnSync(["git", ...args], { cwd: dir })
  assert.equal(git.exitCode, 0, git.stderr.toString())
}
server(true, 30)
await tick()
assert.ok(project().reading?.length)
assert.equal(note("second").note, "open")
assert.equal(project().godWait, undefined)
assert.equal(project().godWaitSeq, 6)
assert.ok(!note("waits-second-6").asks)
assert.deepEqual(needs(), [])
// Failed notes keep their independent retry need when the last eligible note closes.
const lone = save("project", { id: "lone", name: "Lone", url: "", branch: "main",
  rule: "only", servers: [], push: "ask", models: { ...project().models, god: "" } })
const failed = wish(lone, { id: "failed", text: "Try this later" })
save("message", { ...failed, state: "failed", missed: 3 })
const last = wish(lone, { id: "last", text: "Read this now" })
await godStep(lone)
assert.deepEqual(get("project", lone.id)?.godWait?.notes, ["last"])
assert.deepEqual(needs().map(n => n.key).sort(), ["note:failed", "note:last"])
save("message", { ...last, note: "done" })
await godStep(lone)
assert.equal(get("project", lone.id)?.godWait, undefined)
assert.ok(!note("waits-last-1").asks)
assert.deepEqual(needs().map(n => n.key), ["note:failed"])
console.log("God waits survive restart and interrupted delivery, follow pending messages and settle on recovery.")
