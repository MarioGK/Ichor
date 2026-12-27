/** Real God steps, with a local repository, a fake T3 CLI and a restart between attempts. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { fakeTs } from "../fake-ts.ts"

if (!process.env.ICHOR_WAKE_PHASE) {
  const dir = mkdtempSync(join(tmpdir(), "ichor-wake-"))
  const ts = fakeTs()
  try {
    for (const phase of ["seed", "resume"]) {
      const child = Bun.spawn([process.execPath, import.meta.path], {
        stdout: "inherit", stderr: "inherit",
        env: {
          HOME: dir, PATH: `${dir}/bin:${process.env.PATH}`, ICHOR_HOME: join(dir, "data"),
          T3CODE_HOME: join(dir, "none"), GIT_CONFIG_NOSYSTEM: "1",
          ICHOR_TEST: "1", ICHOR_EMPTY: "1", ICHOR_WAKE_PHASE: phase,
          ...ts.env,
        },
      })
      assert.equal(await child.exited, 0, phase)
    }
  } finally {
    await ts.close()
    rmSync(dir, { recursive: true, force: true })
  }
  process.exit(0)
}

const dir = process.env.HOME!
const epoch = Date.UTC(2026, 11, 26)
let now = epoch
Date.now = () => now
const { all, get, save, openStore, settled } = await import("../../src/store.ts")
const { godStep, godFailed } = await import("../../src/god.ts")
const { stuckTick, fixChatId, wakeNoteId } = await import("../../src/stuck.ts")
const { say, needsYou } = await import("../../src/status.ts")
const { spent, limited } = await import("../../src/models.ts")
await openStore()

const readyHomes = (await import("../../src/private-store.ts")).privateTable("gods_home_ready")
const model = "claudeAgent/x"
const models = { god: model, leader: model, judge: model, party: model, helper: model }
function server(freeGb: number, on = true) {
  save("server", { id: "beta-gods", only: "gods", ssh: null, on,
    load: { at: now, online: true, cores: 16, load1: 1, totalGb: 40, freeGb, diskGb: 100 } })
}
function fixture(id: string, god = model) {
  readyHomes.set(`beta-gods ${id}`, { at: now })
  save("project", { id, name: id, url: join(dir, "repo"), branch: "main",
    rule: "only", servers: ["local"], models: { ...models, god }, push: "ask" })
  stuckTick(save("quest", { id, project: id, n: all("quest").length + 1, state: "stuck",
    title: "Repair door", goal: "Open it", round: 1, at: now }))
}
const project = (id: string) => get("project", id)!
const quest = (id: string) => get("quest", id)!
const note = (id: string) => get("message", wakeNoteId(id, quest(id).help!.n))!
const replies = (id: string) => all("message").filter(m => m.project === id && m.from === "god")
async function ticks(id: string, count = 1) {
  for (let i = 0; i < count; i++) {
    stuckTick(quest(id))
    await godStep(project(id))
  }
}
function waiting(id: string, reason: RegExp, ticks: number, since: number) {
  const q = quest(id), b = q.help?.blocked
  assert.equal(q.help?.state, "looking")
  assert.equal(note(id).note, "open")
  assert.equal(note(id).missed, 0)
  assert.equal(needsYou(q), false)
  assert.deepEqual(replies(id), [])
  const status = say(q)
  const visible = [status.now, status.next, status.you].join(" ")
  assert.match(visible, reason)
  assert.ok(b && visible.includes(b.why), visible)
  assert.equal(b.n, q.help!.n)
  assert.equal(b.since, since)
  assert.equal(b.ticks, ticks)
  assert.doesNotMatch(visible, /private-detail/)
}
function asked(id: string) {
  const q = quest(id)
  assert.equal(q.help?.state, "asked")
  assert.equal(needsYou(q), true)
  assert.equal(note(id).note, "done")
  const messages = replies(id)
  assert.equal(messages.length, 1, JSON.stringify(messages))
  assert.equal(messages[0]!.id, fixChatId(id, q.help!.n))
  assert.equal(messages[0]!.asks, true)
  assert.equal(messages[0]!.text, q.help?.question)
  assert.match(messages[0]!.text, /\?.*yes or no/i)
}

if (process.env.ICHOR_WAKE_PHASE === "seed") {
  server(0)
  fixture("restart")
  await ticks("restart", 2)
  waiting("restart", /server.*room/i, 2, epoch)
  // The write queue and its flush deadline both need a ticking clock. Resume
  // from the simulated epoch here, then restart with the same frozen fixture.
  const flushStart = performance.now()
  Date.now = () => now + Math.floor(performance.now() - flushStart)
  await settled()
  process.exit(0)
}

waiting("restart", /server.*room/i, 2, epoch)
now += 299_999
spent(model)
await ticks("restart")
waiting("restart", /model.*limit/i, 3, epoch)
now++
await ticks("restart", 4)
asked("restart")
console.log("Reload and changed reason kept the original five-minute deadline.")

fixture("limit")
await ticks("limit", 29)
waiting("limit", /model.*limit/i, 29, now)
await ticks("limit")
asked("limit")
await ticks("limit", 10)
asked("limit")
console.log("Only model limited for 40 ticks, one question on attempt 30.")

for (const id of ["queued-limit", "queued-room", "queued-start"]) {
  if (id === "queued-room") {
    limited.clear()
    server(0)
  }
  fixture(id)
  const chat = `chat-${id}`, other = `other-${id}`
  save("message", { id: chat, project: id, from: "you", note: "open", text: "Hello", at: now - 1 })
  stuckTick(save("quest", { ...quest(id), id: other, n: all("quest").length + 1, help: undefined }))
  const stale = note(other)
  const q = quest(other)
  stuckTick(save("quest", { ...q, help: { ...q.help!, n: q.help!.n + 1 } }))

  const attempts = async (count: number) => {
    if (id !== "queued-start") return ticks(id, count)
    for (let i = 0; i < count; i++) godFailed(project(id), "T3 Code failed to start")
  }
  await attempts(29)
  // Temporary God wait stays silent until waitTiming.delayMs (10 minutes) without a break.
  assert.equal(replies(id).length, 0)
  for (const key of [id, other]) {
    assert.equal(quest(key).help?.blocked?.ticks, 29)
    assert.match(say(quest(key)).now, id === "queued-limit" ? /model.*limit/i : id === "queued-room" ? /server.*room/i : /T3 Code/i)
    assert.equal(needsYou(quest(key)), false)
  }
  await attempts(11)
  assert.equal(get("message", chat)?.note, "open")
  if (id === "queued-room") {
    for (const key of [id, other]) {
      assert.equal(quest(key).help?.state, "looking")
      assert.equal(note(key).note, "open")
      assert.equal(needsYou(quest(key)), false)
    }
    assert.deepEqual(replies(id), [])
    console.log("Both capacity waits remained queued without a question after 40 ticks")
    continue
  }
  assert.equal(replies(id).length, 2)
  assert.equal(get("message", fixChatId(other, stale.wake!.n)), undefined)
  for (const key of [id, other]) {
    const fix = get("message", fixChatId(key, quest(key).help!.n))
    assert.ok(fix?.asks)
    assert.match(fix.text, /\?.*yes or no/i)
    assert.equal(needsYou(quest(key)), true)
  }
  // Once 10 minutes elapse without recovery, the queued chat note receives one durable waits- notice.
  now += 10 * 60_000
  if (id === "queued-limit") spent(model)
  await attempts(1)
  assert.equal(replies(id).length, 3)
  assert.ok(replies(id).some(m => m.id.startsWith(`waits-${chat}-`)))
}
console.log("Older chat kept its notice and both current wakes asked once under model and T3 blocks.")

fixture("missing", "")
await ticks("missing")
asked("missing")
server(30, false)
fixture("disabled")
await ticks("disabled")
asked("disabled")
await ticks("disabled", 3)
asked("disabled")
console.log("No chosen model or enabled server asks immediately.")

fixture("slow")
const slow = quest("slow")
save("quest", { ...slow, state: "planning",
  leader: { thread: "plan", server: "local", model, link: "l", started: now - 10 },
  help: { ...slow.help!, case: { what: "slow", step: "plan", thread: "plan", key: "slow", since: now, line: "Slow plan" } } })
await ticks("slow", 2)
assert.equal(quest("slow").state, "planning")
assert.equal(quest("slow").help?.case, undefined)
assert.equal(replies("slow").length, 1)
assert.equal(replies("slow")[0]!.asks, false)
assert.equal(needsYou(quest("slow")), false)
console.log("A slow step goes on without an owner question.")

mkdirSync(join(dir, "bin"))
writeFileSync(join(dir, ".bash_profile"), 'export PATH="$HOME/bin:$PATH"\n')
writeFileSync(join(dir, "bin/t3"), `#!/usr/bin/env bash
case "$1 $2" in
  "thread list") echo '[]' ;;
  "thread start")
    cat >/dev/null
    if [ -e "$HOME/hold" ]; then
      touch "$HOME/entered"
      for i in {1..500}; do [ -e "$HOME/hold" ] || break; sleep .02; done
    fi
    if [ -e "$HOME/fail" ]; then echo private-detail >&2; exit 1; fi
    echo '{"threadId":"fresh"}' ;;
  "thread send") cat >"$HOME/sent"; echo '{}' ;;
  "thread show")
    if [ -e "$HOME/answer" ]; then cat "$HOME/answer"; exit 0; fi
    echo '{"thread":{"status":"running","link":"http://t3/x","branch":"b","runCount":1},"messages":[]}' ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 })
for (const args of [["init", "-q", "-b", "main", "repo"],
  ["-C", "repo", "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"]]) {
  const git = Bun.spawnSync(["git", ...args], { cwd: dir })
  assert.equal(git.exitCode, 0, git.stderr.toString())
}

async function start(id: string, fail: boolean, during?: () => void) {
  const p = project(id)
  if (fail) writeFileSync(join(dir, "fail"), "")
  if (during) writeFileSync(join(dir, "hold"), "")
  const turn = godStep(p).then(() => undefined, (e: unknown) => e)
  if (during) {
    for (let i = 0; i < 500 && !existsSync(join(dir, "entered")); i++) await Bun.sleep(20)
    assert.ok(existsSync(join(dir, "entered")), "T3 did not receive the start")
    during()
    rmSync(join(dir, "entered"))
    rmSync(join(dir, "hold"))
  }
  const error = await turn
  if (!fail) return assert.equal(error, undefined)
  assert.ok(error instanceof Error && /private-detail/.test(error.message), String(error))
  godFailed(p, error.message)
  rmSync(join(dir, "fail"))
}

server(30)
fixture("failed")
await start("failed", true, () => {
  save("message", { id: "ahead", from: "you", project: "failed", note: "open", text: "Hello", at: now - 1 })
})
waiting("failed", /T3 Code/i, 1, now)
save("message", { ...get("message", "ahead")!, note: "done" })
now += 300_000
server(30)
await start("failed", true)
asked("failed")
await ticks("failed", 3)
asked("failed")
console.log("Thrown T3 failure counted once against the attempted wake despite a new first note.")

const queued = "behind-chat"
fixture(queued)
save("message", { id: "older", project: queued, from: "you", note: "open", text: "Hello", at: now - 1 })
await start(queued, true, () => {
  const q = quest(queued)
  stuckTick(save("quest", { ...q, help: { ...q.help!, n: q.help!.n + 1 } }))
})
assert.equal(quest(queued).help?.blocked, undefined, "A replacement wake inherited a late chat failure")
await start(queued, true)
assert.equal(quest(queued).help?.blocked?.ticks, 1)
assert.match(say(quest(queued)).now, /T3 Code/i)
assert.equal(needsYou(quest(queued)), false)
// Temporary God wait stays silent until 10 minutes elapse; wakes still escalate at 5 min.
assert.equal(replies(queued).length, 0)
now += 310_000
server(30)
await start(queued, true)
await start(queued, true)
assert.equal(replies(queued).length, 1)
assert.equal(get("message", "older")?.note, "open")
assert.equal(get("message", fixChatId(queued, quest(queued).help!.n))?.asks, true)
assert.equal(needsYou(quest(queued)), true)
now += 300_000
server(30)
await start(queued, true)
assert.equal(replies(queued).length, 2)
assert.ok(replies(queued).some(m => m.id.startsWith("waits-older-")))
console.log("A failed chat start reached the queued wake and asked once after 310 seconds.")

for (const id of ["fresh", "reused"]) {
  fixture(id)
  if (id === "fresh") {
    server(0)
    await ticks(id)
    waiting(id, /server.*room/i, 1, now)
  } else {
    save("project", { ...project(id), god: { server: "beta-gods", model, thread: id, link: "l", started: now - 10, ended: now, told: { abilities: [], quests: {}, memory: {}, routines: {}, leaders: {}, gods: {}, routing: "", folder: "" } } })
    spent(model)
    await ticks(id)
    waiting(id, /model.*limit/i, 1, now)
    limited.clear()
  }
  server(30)
  await ticks(id)
  assert.equal(project(id).god?.thread, id)
  if (id === "reused") assert.ok(existsSync(join(dir, "sent")))
  assert.deepEqual(project(id).reading, [note(id).id])
  assert.equal(quest(id).help?.blocked, undefined)
  assert.doesNotMatch(JSON.stringify(say(quest(id))), /no server has room|model has reached its limit/i)
  now += 301_000
  await ticks(id, 2)
  assert.equal(needsYou(quest(id)), false)
  assert.deepEqual(replies(id), [])
}
console.log("Fresh and reused starts cleared the delay without a later question.")

for (const id of ["chat-fresh", "chat-reused"]) {
  server(30)
  fixture(id)
  const chat = `older-${id}`
  save("message", { id: chat, project: id, from: "you", note: "open", text: "Hello", at: now - 1 })
  if (id === "chat-fresh") {
    const other = "replaced-during-chat"
    stuckTick(save("quest", { ...quest(id), id: other, n: all("quest").length + 1, help: undefined }))
    await start(id, true)
    assert.match(say(quest(id)).now, /T3 Code/i)
    await start(id, false, () => {
      const q = quest(other), n = q.help!.n + 1
      stuckTick(save("quest", { ...q, help: { ...q.help!, n, blocked: { n, ticks: 2, since: now, why: "New delay" } } }))
    })
    assert.equal(quest(other).help?.blocked?.why, "New delay")
  } else {
    save("project", { ...project(id), god: { server: "beta-gods", model, thread: id, link: "l", started: now - 10, ended: now } })
    spent(model)
    await ticks(id, 29)
    assert.equal(quest(id).help?.blocked?.ticks, 29)
    limited.clear()
    await ticks(id)
    assert.equal(project(id).god?.thread, id)
  }
  assert.deepEqual(project(id).reading, [chat])
  assert.equal(note(id).note, "open")
  assert.equal(quest(id).help?.blocked, undefined)
  assert.doesNotMatch(say(quest(id)).now, /T3 Code|model.*limit/i)

  const answer = { reply: "Hello.", notes: [{ id: chat.slice(-6), became: "answer" }] }
  writeFileSync(join(dir, "answer"), JSON.stringify({
    thread: { status: "completed", link: "http://t3/x", runCount: 2 },
    messages: [{ role: "assistant", text: JSON.stringify(answer) }],
  }))
  await ticks(id)
  rmSync(join(dir, "answer"))
  assert.equal(get("message", chat)?.note, "done")
  now += 1_000
  spent(model)
  await ticks(id)
  limited.clear()
  assert.equal(quest(id).help?.blocked?.ticks, 1)
  assert.equal(quest(id).help?.blocked?.since, now)
  assert.equal(needsYou(quest(id)), false)
  assert.equal(replies(id).some(m => m.asks), false)
}
console.log("An older chat recovered on fresh and reused threads. A later outage began at attempt one.")

for (const id of ["superseded", "closed", "late-success"]) {
  server(30)
  fixture(id)
  const old = note(id)
  await start(id, id !== "late-success", () => {
    if (id === "closed") {
      save("message", { ...old, note: "done" })
    } else {
      const q = quest(id), n = q.help!.n + 1
      stuckTick(save("quest", { ...q, help: { ...q.help!, n, blocked: { n, ticks: 29, since: now, why: "New delay" } } }))
    }
  })
  assert.equal(project(id).reading, undefined)
  if (id === "closed") assert.equal(quest(id).help?.blocked, undefined)
  else {
    assert.equal(quest(id).help?.blocked?.ticks, 29)
    assert.equal(quest(id).help?.blocked?.why, "New delay")
    assert.equal(note(id).note, "open")
  }
  assert.deepEqual(replies(id), [])
}
console.log("Late starts and failures ignored closed and superseded wakes.")
// All awaited checks are complete. The test clock is frozen, so a background
// retry timer from the fake transport cannot expire on its own.
process.exit(0)
