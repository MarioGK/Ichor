/** No real SSH, repository, T3 session or provider. Count launches at the command boundary. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-worker-start-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { byAgent, crowd } = await import("../../src/servers.ts")
  const { BranchTaken, WorkerStartRefused, WorkerStartUnknown, SendCancelled, start, findWorkerStart } = await import("../../src/t3.ts")
  const s: Server = { id: "fake", ssh: "fake.invalid", on: true }
  const model = "codex/gpt-6.3-astra:medium"
  const p: Project = {
    id: "isolated", name: "Isolated", url: "https://example.invalid/repo", branch: "main", push: "ask",
    rule: "any", servers: [], fallback: "auto",
    models: { god: model, leader: model, party: model, judge: model, helper: model },
  }
  const events: string[] = []
  const x = { title: "[Q19][T2][BUILDER] Launch", branch: "work-19", base: "origin/main", message: "Work", model,
    beforeSubmit: async () => { events.push("persist") } }
  const row = { title: x.title, threadId: "accepted", projectId: "t3-uuid", status: "running" }
  const detail = { ...row, branch: x.branch, link: "fake-link" }
  const identity = { instanceId: "codex", model: "gpt-6.3-astra", options: [{ id: "reasoningEffort", value: "medium" }] }
  const second = { ...row, threadId: "second" }
  let otherBranch = x.branch, otherStatus = "running"
  let blockList: Promise<void> | undefined
  const ok = (value: unknown) => ({ ok: true, out: JSON.stringify(value), err: "" })
  const fail = (err: string, out = "") => ({ ok: false, out, err })
  let prepare = false, visible = Infinity
  let listing: unknown = [], shown: unknown = detail, config: unknown = identity
  let reply: ReturnType<typeof fail> & { lost?: boolean; notStarted?: true } = fail("connection reset")
  const unexpected: string[] = []
  byAgent.run = async (_, script, env, input) => {
    if (script.includes("git clone")) {
      events.push("ready")
      return prepare ? ok({}) : fail("connection refused")
    }
    if (script.includes("thread list") && script.includes('--project "$d"') && env.ID === p.id) {
      events.push("list")
      const rows = --visible <= 0 ? [row] : listing
      await blockList
      return ok(rows)
    }
    if (script.includes("thread show") && env.ID === second.threadId)
      return otherBranch ? ok({ thread: { ...detail, ...second, branch: otherBranch, status: otherStatus } }) : fail("unreadable")
    if (script.includes("thread show") && env.ID === row.threadId) return ok({ thread: shown })
    if (script.includes("thread configure") && !script.includes("--model") && env.ID === row.threadId) return ok(config)
    if (script.includes("thread start") && env.BRANCH === x.branch) {
      events.push("cli")
      return reply
    }
    if (script.includes("@ichor-mcp-ok") && JSON.parse(input).mode === "launch") {
      events.push("sound")
      return reply
    }
    unexpected.push(script)
    return fail("unexpected command")
  }
  const launches = () => events.filter(e => ["persist", "cli", "sound"].includes(e))
  const pending = start(s, p, x)
  assert.equal(crowd(s.id).agents, 1)
  await assert.rejects(pending, WorkerStartRefused)
  assert.deepEqual(events, ["ready"])
  prepare = true
  // Cancel at each side effect boundary, regardless of how often the guard is rechecked.
  const stages = ["lookup", "ready", "list", "persist"]
  for (let stop = 0; stop <= stages.length; stop++) {
    events.length = 0
    await assert.rejects(start(s, p, { ...x, beforeLookup: () => { events.push("lookup") },
      guard: () => events.length < stop }), SendCancelled)
    assert.deepEqual(events, stages.slice(0, stop))
    assert.deepEqual(launches(), stop === stages.length ? ["persist"] : [])
  }
  events.length = 0
  await assert.rejects(start(s, p, { ...x, beforeSubmit: async () => { throw Error("storage failed") } }), /storage failed/)
  assert.deepEqual(launches(), [])
  console.log("Preparation refusal, guard cancellation and failed persistence sent zero launches")

  const sound = { attachments: [{ name: "test.wav", path: "/fake", sizeBytes: 1, mimeType: "audio/wav" }],
    buildFallback: async () => { events.push("words"); return "Words" } }
  for (const mode of ["cli", "sound"]) {
    events.length = 0
    visible = 3 // empty before launch and again immediately after the lost reply
    const run = await start(s, p, { ...x, sound: mode === "sound" ? sound : undefined })
    assert.equal(run.thread, row.threadId)
    assert.equal(run.model, model)
    assert.deepEqual(launches(), ["persist", mode])
    assert.ok(!events.includes("words"))
    console.log(mode, "delayed visibility recovered", run.thread, launches())
  }
  visible = Infinity
  events.length = 0
  await assert.rejects(start(s, p, x), WorkerStartUnknown)
  assert.deepEqual(launches(), ["persist", "cli"])
  reply = fail("No thread was created.")
  await assert.rejects(start(s, p, x), WorkerStartRefused)
  reply = fail(`Branch "${x.branch}" already exists in project "Ichor". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.`)
  await assert.rejects(start(s, p, x), BranchTaken)
  reply = fail("Codex usage limit reached")
  await assert.rejects(start(s, p, x), /usage limit reached/)
  assert.equal(events.filter(e => e === "cli").length, 4)

  for (const audio of [undefined, sound]) {
    events.length = 0
    reply = { ...fail("Connection closed before the agent started the command."), notStarted: true }
    await assert.rejects(start(s, p, { ...x, sound: audio }), WorkerStartRefused)
    assert.deepEqual(launches(), ["persist", audio ? "sound" : "cli"])
    reply = { ...reply, lost: true }
    await assert.rejects(start(s, p, { ...x, sound: audio }), WorkerStartUnknown)
  }
  console.log("CLI and audio launches distinguish incomplete transfers from lost replies.")

  const scout = { ...x, title: "[Q89][T3][SCOUT] Research", model: "antigravity/gemini-4-neon" }
  const uncertain = (e: unknown) => e instanceof Error && !(e instanceof WorkerStartRefused)
  for (const diagnostic of ['provider instance "antigravity" is disabled for project isolated.',
    "Antigravity usage limit reached.", "Model is at capacity."]) {
    events.length = 0
    const reason = diagnostic + " No thread was created."
    reply = fail(reason)
    await assert.rejects(start(s, p, scout), WorkerStartRefused)
    reply = { ...reply, lost: true }
    await assert.rejects(start(s, p, scout), WorkerStartUnknown)
    for (reply of [fail(diagnostic), fail(reason + " Pending confirmation."),
      fail(diagnostic, "No thread was created."), { ...fail(reason), ok: true }]) {
      await assert.rejects(start(s, p, scout), uncertain)
    }
    assert.deepEqual(launches(), Array(6).fill(["persist", "cli"]).flat())
  }
  console.log("An explicit no-thread refusal survives model diagnostics. A model error alone or a lost reply stays protected.")

  events.length = 0
  reply = fail("", "@err upload")
  visible = 3
  const fallback = await start(s, p, { ...x, sound })
  assert.equal(fallback.thread, row.threadId)
  assert.deepEqual(events.filter(e => e !== "list" && e !== "ready"), ["persist", "sound", "words", "cli"])
  visible = Infinity
  events.length = 0
  assert.equal(await findWorkerStart(s, p, x), null)
  for (listing of [{}, [{}], [row, second], [row, row], [row, { ...second, status: "preparing" }],
    [{ ...row, projectId: undefined }], [{ ...row, status: undefined }], [{ ...row, settled: "false" }],
    [row, { ...second, projectId: "foreign" }], [{ ...row, branch: "conflict" }]]) {
    assert.equal(await findWorkerStart(s, p, x), undefined)
    await assert.rejects(start(s, p, x), WorkerStartUnknown)
  }
  const q44 = { ...x, title: "[Q44][T6][BUILDER] Write", branch: "ichor/q44-6-12q4a" }
  const prior = { ...row, title: q44.title }
  listing = [prior]
  shown = { ...prior, branch: "ichor/q44-6-36gpu" }
  assert.equal(await findWorkerStart(s, p, q44), undefined)
  await assert.rejects(start(s, p, q44), WorkerStartUnknown)
  const q43 = { ...x, title: "[Q43][LEADER] Plan", branch: "ichor/q43-plan-2" }
  const completed = { ...row, title: q43.title, status: "completed" }
  listing = [completed]
  shown = { ...completed, branch: "ichor/q43-plan-1" }
  assert.equal(await findWorkerStart(s, p, q43), null)
  await assert.rejects(start(s, p, { ...q43, beforeSubmit: async () => {
    throw new SendCancelled("Q43 reached the durable barrier")
  } }), /Q43 reached the durable barrier/)
  for (const pending of [{ status: "running" }, { pendingBackgroundTasks: 1 }, { waitingForInput: true },
    { pendingRequestCount: 1 }, { blockedOnThreadWait: true }, { status: "unknown" }]) {
    shown = { ...completed, branch: "ichor/q43-plan-1", ...pending }
    assert.equal(await findWorkerStart(s, p, q43), undefined)
    await assert.rejects(start(s, p, q43), WorkerStartUnknown)
  }
  shown = detail
  otherBranch = "previous-try"
  listing = [row, second]
  await assert.rejects(start(s, p, x), WorkerStartUnknown)
  otherStatus = "completed"
  const historical = { ...second, status: otherStatus }
  for (listing of [[row, historical], [historical, row]]) {
    assert.equal((await findWorkerStart(s, p, x))?.thread, row.threadId)
    assert.equal((await start(s, p, x)).thread, row.threadId)
  }
  otherBranch = ""
  await assert.rejects(start(s, p, x), WorkerStartUnknown)
  listing = [row]
  for (shown of [{ ...detail, threadId: undefined }, { ...detail, projectId: undefined }, { ...detail, status: undefined },
    { ...detail, branch: "" }, { ...detail, branch: "elsewhere" }, { ...detail, projectId: "other" },
    { ...detail, title: "other" }, { ...detail, status: "preparing" }]) {
    assert.equal(await findWorkerStart(s, p, x), undefined)
  }
  shown = detail
  for (config of [{ ...identity, options: undefined }, { ...identity, options: [] },
    { ...identity, options: [{ id: "reasoningEffort", value: "high" }] }, { ...identity, threadId: "foreign" },
    { ...identity, model: "other" }, { ...identity, instanceId: "other" }]) {
    assert.equal(await findWorkerStart(s, p, x), undefined)
  }
  config = { instanceId: "opencode", model: "cliproxy/gemini-4-neon-high" }
  const rented = { ...s, rented: { instance: "fake", state: "awake" as const, project: p.id, made: 1 } }
  const alias = "antigravity/gemini-4-neon:high"
  assert.equal((await findWorkerStart(rented, p, { ...x, model: alias }))?.model, alias)
  assert.deepEqual(launches(), [])
  config = identity
  listing = []
  events.length = 0
  const release = Promise.withResolvers<void>()
  const stale: ReturnType<typeof findWorkerStart>[] = []
  reply = fail("connection reset")
  const recovered = await start(s, p, { ...x, beforeSubmit: async () => {
    blockList = release.promise
    stale.push(findWorkerStart(s, p, x))
    // Another caller shares the outstanding read while persistence completes.
    stale.push(findWorkerStart(s, p, x))
    await Promise.resolve()
    blockList = undefined
    listing = [row]
  } })
  release.resolve()
  assert.deepEqual(await Promise.all(stale), [null, null])
  assert.equal(recovered.thread, row.threadId)
  assert.equal(events.filter(e => e === "list").length, 3)
  assert.deepEqual(launches(), ["cli"])
  assert.deepEqual(unexpected, [])
  assert.equal(crowd(s.id).agents, 0)
  console.log("Lost reply stayed unknown, branch collision preserved, conflicting evidence rejected, rental alias verified")
} finally {
  rmSync(home, { recursive: true, force: true })
}
