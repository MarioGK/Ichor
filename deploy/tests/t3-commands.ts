/** Real Ichor entry points against isolated worker replies. No SSH, providers or live T3 sessions. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Ran } from "../../src/servers.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-t3-commands-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { byAgent, captureWindow } = await import("../../src/servers.ts")
  const { save } = await import("../../src/store.ts")
  const t3 = await import("../../src/t3.ts")
  const server = save("server", { id: "commands", on: true, ssh: "commands.invalid" })
  const run = { server: server.id, thread: "ours", link: "local", model: "codex/test", started: Date.now() }
  const row = { threadId: run.thread, title: "Task", status: "completed", runCount: 1, link: run.link, updatedAt: "2026-12-28T00:00:00Z" }
  const reply = (value: unknown): Ran => ({ ok: true, out: JSON.stringify(value), err: "" })
  let details = reply({ thread: { ...row, threadId: "someone-else" }, messages: [{ role: "assistant", text: "private" }] })
  let action = reply({ threadId: "someone-else", settled: true })
  const calls: string[] = []
  byAgent.run = async (_, script) => {
    const command = script.match(/thread (\w+)/)?.[1]
    calls.push(command ?? "other")
    return command === "show" ? details : action
  }

  const foreign = await t3.fetchMessages(server, run.thread)
  const look = await t3.look(run, true)
  await t3.send(run, "keep this private").catch(() => {})
  const sends = calls.filter(c => c === "send").length
  const settlement = await t3.settle(run)
  details = { ...reply({ thread: row, messages: [] }), lost: true }
  const lost = await t3.fetchMessages(server, run.thread)
  details = reply({ thread: row, messages: [] })
  calls.length = 0
  const states = await Promise.all([t3.look(run), t3.look(run), t3.look(run)])
  const polls = calls.length
  calls.length = 0
  await Promise.all([t3.look(run, true), t3.look(run, true)])
  const observed = { foreignMessages: foreign.ok, foreignState: look.state, sends, settlement: settlement.ok,
    lostMessages: lost.ok, polls, fresh: calls.length }
  console.log(JSON.stringify(observed))
  assert.deepEqual(observed, { foreignMessages: false, foreignState: "unknown", sends: 0, settlement: false,
    lostMessages: false, polls: 1, fresh: 2 })
  assert.deepEqual(states.map(x => x.state), ["done", "done", "done"])
  await t3.look(run)
  assert.equal(calls.length, 3, "later polls must go back to the worker")
  calls.length = 0
  await Promise.all([t3.look(run), t3.look({ ...run, started: run.started + 1 })])
  await captureWindow.run({ server: server.id, until: Date.now() + 30_000, guard() {} },
    () => Promise.all([t3.look(run), t3.look(run)]))
  assert.equal(calls.length, 4, "distinct runs and protected captures do not share a read")

  for (details of [
    reply({ thread: { ...row, movedTo: { threadId: "imported", environmentId: "other" } } }),
    reply({ thread: { ...row, pendingRequestCount: -1 } }),
    reply({ thread: row, messages: "not an array" }),
    { ...reply({ thread: row, messages: [] }), ok: false },
    { ...reply({ thread: row, messages: [] }), notStarted: true as const },
  ]) {
    const result = await t3.fetchMessages(server, run.thread)
    assert.ok(!result.ok && !result.gone && !result.tooBig)
    await assert.rejects(t3.send(run, "guarded"), t3.AgentFailure)
    assert.equal((await t3.look(run, true)).state, "unknown")
  }
  details = reply({ thread: { ...row, readOnly: true } })
  await assert.rejects(t3.send(run, "guarded"), t3.SendCancelled)
  details = reply({ thread: { ...row, pendingRequestCount: 1, pendingQuestionRequestIds: ["q"] } })
  await assert.rejects(t3.send(run, "guarded"), t3.Asking)
  details = reply({ thread: row })
  await assert.rejects(t3.send(run, "guarded", { guard: () => false }), t3.SendCancelled)
  assert.ok(!calls.includes("send"))
  for (const delivery of ["started", "queued", "answered"]) {
    action = reply({ threadId: run.thread, delivery, ...(delivery === "answered" ? { requestId: "q" } : { runId: "run" }) })
    let count = 0
    await t3.send(run, "reply", { answers: delivery === "answered", onSent: () => count++ })
    assert.equal(count, 1)
  }
  action = reply({ threadId: "elsewhere", delivery: "queued", runId: "other" })
  await assert.rejects(t3.send(run, "guarded"), t3.AgentFailure)
  assert.equal(calls.filter(c => c === "send").length, 4, "an invalid acknowledgement must not retry")
  console.log("Moved, read-only, malformed, pending and cancelled sends blocked. Queued and answered receipts accepted once.")

  const sizes: string[] = []
  byAgent.run = async (_, script, env) => {
    assert.match(script, /thread show/)
    sizes.push(env.N!)
    if (env.N === "500") return { ok: true, out: '{"thread":{"status":"running"', err: "" }
    return { ok: true, out: 'welcome\n{"thread":{"status":"running"},"messages":[]}\nbye', err: "" }
  }
  const reduced = await t3.fetchMessages(server, run.thread)
  assert.ok(reduced.ok && reduced.reduced)
  assert.deepEqual(sizes, ["500", "200"])

  const help = "USAGE\n  t3 thread <subcommand> [flags]\nSUBCOMMANDS\n  list    List threads.\n  show    Show one.\n  send    Send a message.\n"
  let probes = 0
  byAgent.run = async (_, script) => {
    assert.match(script, /thread --help$/)
    probes++
    return { ok: true, out: help, err: "" }
  }
  const old = { list: true, start: false, configure: false, show: true, send: true, settle: false, unsettle: false }
  assert.deepEqual(await Promise.all([t3.threadCapabilities(server), t3.threadCapabilities(server)]), [old, old])
  assert.equal(probes, 1)
  await t3.threadCapabilities(server)
  assert.equal(probes, 2, "do not cache results after a probe")
  const sleeping = { ...server, id: "sleeping", rented: { made: 1, state: "asleep" as const, instance: "old" } }
  assert.equal(await t3.threadCapabilities(sleeping), undefined)
  assert.equal(probes, 2)
  console.log("Reduced a truncated message window from 500 to 200. Two concurrent support checks used one probe. No rental wake.")

  const { createThreadCommands } = await import("../../src/t3-commands.ts")
  const commands = createThreadCommands(async () => action, t3.read)
  for (const [response, kind] of [
    [{ ok: false, out: "", err: "This T3 Code server has no t3_thread_organize tool. Update T3 Code, then retry." }, "unsupported"],
    [{ ok: false, out: "", err: "Unknown subcommand: settle" }, "unsupported"],
    [{ ok: false, out: "", err: "Permission denied" }, "failed"],
    [{ ...reply({ threadId: run.thread, settled: true }), lost: true }, "lost"],
    [{ ok: false, err: "Offline", out: "", notStarted: true }, "not-started"],
    [reply({ threadId: run.thread, settled: false }), "invalid"],
    [reply({ threadId: run.thread, error: "failed", settled: true }), "invalid"],
  ] as const) {
    action = response
    const result = await commands.settle(server, run.thread, true)
    assert.equal(result.ok ? "accepted" : result.kind, kind)
  }
  for (const settled of [true, false]) {
    for (action of [reply({ threadId: run.thread, settled }), reply({}), reply({ ok: true }),
      { ok: true, out: settled ? "Settled." : "Unsettled.", err: "" }, { ok: true, out: "", err: "" }]) {
      const result = await commands.settle(server, run.thread, settled)
      assert.ok(result.ok && result.value === settled)
    }
  }
  action = reply([row])
  assert.ok((await commands.list(server, { project: "p" })).ok)
  for (const bad of [{ threadId: 23 }, { title: null }, { runCount: -1 }]) {
    action = reply([row, { ...row, ...bad }])
    assert.equal((await commands.list(server, { project: "p" })).ok, false)
  }
  action = reply({ threadId: "other", instanceId: "p", model: "m" })
  assert.equal((await commands.configure(server, run.thread)).ok, false)
  console.log("Unsupported, refused, lost and invalid outcomes distinguished. Structured and legacy settlement replies checked.")

  // Execute the actual shell fragments against a local stub with no server or user credentials.
  const hostile = `a b'"$HOME;$(echo injected) *`
  const body = "first line\n" + hostile + "\n"
  const args: string[][] = []
  const shell = createThreadCommands(async (_, script, env, input, ms) => {
    assert.ok(!script.includes(hostile))
    assert.equal(input, body)
    const proc = Bun.spawnSync(["bash", "--noprofile", "--norc", "-c",
      't3() { printf "%s\\0" "$@"; cat; }; T3=t3; ' + script],
      { env: { PATH: "/usr/bin:/bin", HOME: home, ...env }, stdin: Buffer.from(input) })
    assert.equal(proc.exitCode, 0, proc.stderr.toString())
    const argv = proc.stdout.toString().split("\0")
    assert.equal(argv.pop(), body)
    args.push(argv)
    assert.equal(ms, argv[1] === "start" ? 120_000 : 60_000)
    return reply({ threadId: hostile, runId: "run" })
  }, t3.read)
  assert.ok((await shell.send(server, hostile, body)).ok)
  assert.ok((await shell.start(server, { checkout: "checkout", title: hostile, message: body, provider: "p",
    model: hostile, optionId: "level", optionValue: hostile, base: "origin/main", branch: hostile })).ok)
  assert.deepEqual(args, [
    ["thread", "send", hostile, "-", "--json"],
    ["thread", "start", home + "/ichor/projects/checkout", "-", "--title", hostile, "--provider", "p",
      "--model", hostile, "--option", "level=" + hostile, "--worktree", "origin/main", "--branch", hostile, "--json"],
  ])
  assert.equal((await shell.send(server, "--help", body)).ok, false)
  assert.equal((await shell.send(server, "bad\0id", body)).ok, false)
  assert.equal((await shell.configure(server, "id", { provider: "p", model: "--help", optionId: "", optionValue: "" })).notStarted, true)
  assert.equal((await shell.list(server, { checkout: "../other", missing: "fail" })).notStarted, true)
  assert.equal(args.length, 2)
  console.log("Bash preserved each argument and multiline stdin. Flag-like and NUL thread ids ran no command.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
