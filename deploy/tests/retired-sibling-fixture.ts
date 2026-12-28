/** Exercise the durable boundary in separate Bun processes. Only Git and
 * the serialized documents cross it. Never use a live database or worker. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { WorkerStart } from "../../src/engine/worker-start.ts"
import type { Server } from "../../src/types.ts"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { JoinRow } from "../../src/agents/machine-state.ts"
import type { Used } from "../../src/rent-use.ts"

type Fixture = {
  home: string; rental: Server; destination: string; joined: string; injected: string; wrongBase: string
  tip: string; head: string; builderRef: string; savedRef: string; questRef: string; rightRef: string
}

async function tables() {
  const { privateTable } = await import("../../src/private-store.ts")
  return { joins: privateTable<JoinRow>("agent_joins"), usage: privateTable<Used>("rent_use") }
}

// Serialize the storage wire format separately from the live documents.
// Storage assigns revisions and keeps the id outside the document body.
type Version = {
  seq: number; collection: string; documentId: string; timestamp: string
  eventType: "update" | "delete"; document?: { data: Record<string, unknown> & { rev: number } }
}

function append(history: Version[], collection: string, documentId: string, value?: object, at = Date.now()) {
  const rev = Math.max(at * 1000, (history.at(-1)?.document?.data.rev ?? 0) + 1)
  const data = value && JSON.parse(JSON.stringify({ ...value, id: undefined, rev }))
  history.push({ seq: history.length + 1, collection, documentId, timestamp: new Date(at).toISOString(),
    eventType: value ? "update" : "delete", document: value ? { data } : undefined })
}

async function snapshot(f: Fixture, name: string, history: Version[]) {
  const { all } = await import("../../src/store.ts")
  const { joins, usage } = await tables()
  const data = { f, history, project: all("project")[0]!, quest: all("quest")[0]! as Kept,
    tasks: all("task") as KeptTask[], servers: all("server"), joins: joins.entries(), usage: usage.entries() }
  writeFileSync(join(f.home, name), JSON.stringify(data))
  return data
}

export async function retiredSibling(f: Fixture) {
  const { rental: s, home, tip } = f
  const { get, save, remove, confirmWrite, newId, all } = await import("../../src/store.ts")
  const { backupCandidates, recordCopies } = await import("../../src/worker-backup.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  const { joins, usage } = await tables()
  const { made, project, idle_since } = s.rented!
  const entry: JoinRow = { id: 1, server: s.id, at: s.agent!.joined, via: "rented", from_ip: "127.0.0.1", host: "fixture" }
  joins.set("1", entry)
  for (const last of [made + 1000, idle_since! + 1000]) {
    const day = new Date(last).toISOString().slice(0, 10)
    usage.set(s.id + "\0" + day, { server: s.id, day, project: project!, made, last, kind: "fixture",
      awake_ms: 100, work_ms: 50, tests: 0, test_ms: 0, usd: 0 })
  }
  const history: Version[] = []
  const asleep = idle_since!
  const p = get("project", project!)!, q = get("quest", "q") as Kept
  const version = (server: Server, at: number) => append(history, "servers", s.id, server, at)
  append(history, "projects", p.id, p, asleep - 181_000)
  version({ ...s, rented: { ...s.rented!, idle_since: asleep - 180_000 } }, asleep - 180_000)
  version({ ...s, on: true, rented: { ...s.rented!, state: "awake", idle_since: undefined } }, asleep - 120_000)
  append(history, "projects", p.id, p, asleep - 1)
  append(history, "quests", q.id, q, asleep - 1)
  for (const task of all("task")) append(history, "tasks", task.id, task, asleep - 1)
  version({ ...s, agent: { ...s.agent!, connected: true } }, asleep)
  const copies = backupCandidates(s)
  assert.equal(copies.length, 1)
  recordCopies(s, [{ ...copies[0]!, commit: tip, clean: true }])
  append(history, "tasks", "repair", get("task", "repair"), asleep + 1)
  version(s, asleep + 2)
  await taskStep("q", "repair")
  const t = get("task", "repair") as KeptTask
  assert.equal(t.parked?.siblingMerge?.tip, f.joined)
  assert.equal(t.parked?.siblingMerge?.owner, "source")
  assert.equal(t.run, undefined)
  assert.equal(t.sleepCopy, undefined)
  assert.equal(t.providerRecovery, undefined)
  assert.equal(t.together, undefined)
  const { originOf, lookupReceipt } = await import("../../src/engine/legacy-start.ts")
  const key = attemptKey(q, t)
  const at = Date.now() - 100
  append(history, "tasks", t.id, t, at)
  await snapshot(f, "detached", history)
  const revoked = { ...entry, revoked: at + 1 }
  joins.set("1", revoked)
  append(history, "private_kv", "agent_joins__k_1", { ns: "agent_joins", k: "1", v: revoked }, at + 1)
  const leaving: Server = { ...s, agent: undefined, rented: { ...s.rented!, state: "leaving" } }
  save("server", leaving)
  version(leaving, at + 2)
  remove("server", s.id)
  append(history, "servers", s.id, undefined, at + 3)
  // Keep both charges on this exact attempt. The third charge blocks pickup.
  for (const count of [1, 2]) {
    const workerStart: WorkerStart = { key, token: newId(), phase: "lookup", server: "delta",
      model: get("task", "source")!.run!.model, title: t.title, had: 0, branch: f.destination,
      base: "origin/" + f.destination + "-parked", origin: originOf(get("server", "delta")!, p) }
    workerStart.lookupReceipt = lookupReceipt(workerStart)
    append(history, "tasks", t.id, { ...get("task", t.id), workerStart })
    const charged = save("task", { ...t, workerRepairs: { key, count } } as KeptTask)
    append(history, "tasks", t.id, charged)
  }
  await confirmWrite("task", t.id)
  assert.equal(get("server", s.id), undefined)
  await snapshot(f, "retired", history)
  for (const stage of ["cancel", "dispatch", "gap", "capped", "crash", "pending", "uncertain", "reject"]) {
    execFileSync(process.execPath, [import.meta.path, "--retired", stage], {
      stdio: "inherit", env: { ...process.env, ICHOR_HOME: home, T3CODE_HOME: home, ICHOR_TEST: "1" },
    })
  }
}

async function restart(stage: string) {
  const home = process.env.ICHOR_HOME!
  assert.match(home, /^\/tmp\/ichor-borrowed-[\w-]+$/)
  assert.equal(process.env.ICHOR_TEST, "1")
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  type Data = Awaited<ReturnType<typeof snapshot>>
  const load = (name: string): Data => JSON.parse(readFileSync(join(home, name), "utf8"))
  const data = load(stage === "cancel" ? "retired" : stage === "pending" ? "intent"
    : stage === "capped" ? "exhausted" : "cancelled")
  const { f, project, quest, tasks, servers } = data
  const { rental, destination, tip, head, savedRef, builderRef, questRef, rightRef } = f
  assert.equal(home, f.home)
  const store = await import("../../src/store.ts")
  const { get, save, remove, listen } = store
  const { mock, spyOn } = await import("bun:test")
  const history = data.history.slice()
  let replays = 0
  // Replace external storage. The production verifier consumes the
  // bounded sequence, fresh reads and provider responses on every launch.
  const db = {
    get: async () => ({ ok: true, data: { id: "fixture", lastSeq: history.length, restoreEpoch: 0 } }),
    subscribe({ afterSeq }: { afterSeq: number }) {
      replays++
      return {
        close() {},
        async *[Symbol.asyncIterator]() {
          if (stage === "gap") {
            yield { eventType: "overflow", overflowReason: "catchup_unavailable" }
            return
          }
          yield* history.slice(afterSeq)
        },
      }
    },
    collection: (name: string) => ({
      async get(id: string) {
        const version = history.findLast(e => e.collection === name && e.documentId === id)
        return version?.document ? { ok: true, data: structuredClone(version.document) }
          : { ok: false, error: { status: 404, code: "document_not_found" } }
      },
    }),
  }
  // Installing db also enables the store's write queue, but this isolated
  // process has no TerraScale writer. The listener below persists every task
  // and quest transition synchronously. Confirm the exact serialized version.
  const confirmWrite: typeof store.confirmWrite = async (kind, id) => {
    assert.ok(kind === "task" || kind === "quest")
    const doc = get(kind, id)
    assert.ok(doc)
    const row = await db.collection(kind + "s").get(id)
    assert.ok(row.data)
    const { rev, ...body } = row.data.data
    assert.ok(Number.isSafeInteger(rev))
    assert.deepEqual(body, JSON.parse(JSON.stringify({ ...doc, id: undefined })))
  }
  mock.module("../../src/store.ts", () => ({ ...store, db, confirmWrite }))
  const provider = await import("../../src/agent37.ts")
  spyOn(provider, "usage").mockResolvedValue({ instances: [{ id: rental.rented!.instance, total_micros: 1 }] })
  spyOn(provider, "list").mockResolvedValue([])
  const { joins, usage } = await tables()
  const { taskStep } = await import("../../src/engine/part.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { wanted } = await import("../../src/agent37.ts")
  const { sending } = await import("../../src/thread-sending.ts")
  const { taskWaits } = await import("../../src/engine/waits.ts")
  const t3 = await import("../../src/t3.ts")
  const read = () => get("task", "repair") as KeptTask
  const current = () => get("quest", quest.id) as Kept
  const tick = () => taskStep(quest.id, "repair")
  const race = () => Promise.all(Array.from({ length: 4 }, tick))
  const begun = () => current().events?.filter(e => e.what === "begun" && e.n === 24).length ?? 0
  const target = "refs/heads/" + destination, pickup = target + "-parked"
  const env = { PATH: process.env.PATH!, HOME: home, GIT_CONFIG_NOSYSTEM: "1" }
  const remote = (...args: string[]) => execFileSync("git", ["--git-dir", join(home, "origin.git"), ...args],
    { env, encoding: "utf8" }).trim()
  const move = (ref: string, id: string) => remote("update-ref", ref, id)
  const restoreEvidence = () => {
    joins.clear()
    usage.clear()
    for (const [key, row] of data.joins) joins.set(key, row)
    for (const [key, row] of data.usage) usage.set(key, row)
  }
  let recording = false
  const { clearLaunchBackoff } = await import("../../src/engine/launch-backoff.ts")
  const restore = () => {
    clearLaunchBackoff()
    recording = false
    taskWaits.clear()
    sending.clear()
    remove("server", rental.id)
    remove("task", "duplicate")
    save("project", project)
    for (const s of servers) save("server", s)
    save("quest", quest)
    for (const t of tasks) save("task", t)
    restoreEvidence()
    history.splice(0, history.length, ...data.history)
    recording = true
    assert.equal(get("server", rental.id), undefined)
  }
  restore()
  const original = load("detached")
  const detached = original.tasks.find(t => t.id === "repair")!
  const repairs = load("retired").tasks.find(t => t.id === "repair")!.workerRepairs!
  const receipt = detached.parked!.siblingMerge!
  assert.deepEqual(read().parked, detached.parked)
  assert.equal(receipt.copy.commit, tip)
  assert.equal(original.servers.find(s => s.id === rental.id)?.rented?.state, "asleep")
  // Check the two private sources against the independently captured
  // pre-removal registry. Never put that snapshot back in the live registry.
  const historical = original.servers.find(s => s.id === rental.id)!
  assert.equal(data.joins.length, 1)
  const joinRow = data.joins[0]![1]
  assert.equal(joinRow.server, historical.id)
  assert.equal(joinRow.at, historical.agent!.joined)
  assert.ok(joinRow.revoked! > receipt.copy.asleep)
  assert.equal(data.usage.length, 2)
  for (const [, row] of data.usage) {
    assert.equal(row.server, historical.id)
    assert.equal(row.project, project.id)
    assert.equal(row.made, historical.rented!.made)
    assert.equal(row.made, receipt.copy.made)
  }
  const reasons: string[] = []
  let sends = 0, contacts = 0, checks = 0, intents = 0, probes = 0
  const launches: { server: string; branch: string; base: string; key?: string; phase?: string }[] = []
  let duringRead: (() => void) | undefined
  listen(change => {
    if (recording && (change.kind === "task" || change.kind === "quest") && "doc" in change)
      append(history, change.kind + "s", change.doc.id, change.doc)
    if (change.kind === "task" && "doc" in change && change.doc.id === "repair" &&
        (change.doc as KeptTask).workerStart?.phase === "submit") intents++
  })
  byAgent.run = async (server, script, vars) => {
    if (server.id === rental.id) contacts++
    assert.equal(server.id, "delta")
    assert.equal(vars.ID, project.id)
    assert.ok(script.includes("ichor/git"))
    const proc = Bun.spawn(["bash", "-c", script], { cwd: join(home, "ichor/git/demo"), env: { ...env, ...vars },
      stdout: "pipe", stderr: "pipe" })
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    if (duringRead && vars.COMMITS && script.includes("ls-remote") && read().workerStart?.phase === "submit") {
      assert.equal(code, 0, err)
      const change = duringRead
      duringRead = undefined
      change()
    }
    return { ok: code === 0, out, err }
  }
  spyOn(t3, "findWorkerStart").mockImplementation(async server => {
    if (server.id === rental.id) contacts++
    probes++
    return null
  })
  spyOn(t3, "look").mockImplementation(async r => {
    if (r.server === rental.id) contacts++
    return { state: "busy" as const, text: "", link: "" }
  })
  spyOn(t3, "start").mockImplementation(async (server, _, x) => {
    if (server.id === rental.id) contacts++
    // The third cancellation and the third charge are different events.
    // Lose the next preflight lookup before beforeSubmit, then let the
    // ordinary negative lookup recovery account for it on the next tick.
    if (stage === "gap" && reasons.length === 1) throw new t3.WorkerStartUnknown()
    checks++
    try { await x.beforeSubmit!() }
    catch (e) {
      if (e instanceof t3.SendCancelled) reasons.push(e.message)
      throw e
    }
    if (!x.guard!()) throw new t3.SendCancelled("Assignment changed")
    const intent = read().workerStart
    if (stage === "crash") {
      await snapshot(f, "intent", history)
      process.exit(0)
    }
    // Count every crossing, even if the engine catches a transport error.
    sends++
    launches.push({ server: server.id, branch: x.branch, base: x.base, key: intent?.key, phase: intent?.phase })
    if (stage === "uncertain") throw new t3.WorkerStartUnknown()
    return { server: server.id, thread: "replacement", model: x.model, branch: x.branch, started: Date.now(), link: "" }
  })

  const preserved = () => {
    assert.equal(current().commit, head)
    for (const t of original.tasks) if (t.id !== detached.id) assert.deepEqual(get("task", t.id), t)
    assert.equal(remote("rev-parse", questRef), f.joined)
    for (const ref of [builderRef, savedRef, pickup]) assert.equal(remote("rev-parse", ref), tip)
    assert.equal(remote("show", pickup + ":saved"), "original builder work")
    assert.equal(contacts, 0)
    assert.equal(wanted.has(rental.rented!.instance), false)
  }
  const unsent = (count = repairs.count) => {
    assert.equal(sends, 0)
    assert.equal(read().state, "waiting")
    assert.equal(read().tries, 0)
    assert.equal(read().run, undefined)
    assert.equal(begun(), 0)
    assert.deepEqual(read().workerRepairs, { ...repairs, count })
    assert.deepEqual(read().parked, detached.parked)
    preserved()
  }
  if (stage === "cancel") {
    // Both calls really persist a submit intent and hit beforeSubmit. Leave
    // private corroboration unavailable until both have been cancelled.
    joins.clear()
    usage.clear()
    for (let n = 1; n <= 2; n++) {
      await tick()
      assert.equal(checks, n)
      assert.equal(intents, n)
      assert.equal(reasons.length, n)
      assert.notEqual(reasons.at(-1), "Waiting for storage to confirm the worker start.")
      assert.equal(read().workerStart, undefined)
      unsent()
      console.log("Cancelled", n, reasons.at(-1), "tries", read().tries, "begun", begun(), "sends", sends)
    }
    restoreEvidence()
    await snapshot(f, "cancelled", history)
    return
  }
  const advertised = remote("show-ref")
  if (stage === "capped") {
    unsent(3)
    await race()
    await tick()
    const reason = taskWaits.get("repair")?.wait
    assert.equal(reason, "Q53 task 24 used all three attempts at automatic recovery (3/3). " +
      "The detached repair has zero tries, no recorded start and no pending launch. Keep the receipt and branches. " +
      "Review the launch and cancellation records before any further work.")
    assert.equal(current().state, "working")
    assert.equal(read().workerStart, undefined)
    assert.equal(checks + intents + probes + replays, 0)
    assert.equal(remote("show-ref"), advertised)
    unsent(3)
    console.log("After restart:", reason, "count", read().workerRepairs!.count, "tries", read().tries,
      "begun", begun(), "workerStart", !!read().workerStart, "sends", sends)
    return
  }
  unsent()
  if (stage === "gap") {
    await tick()
    assert.ok(replays > 0)
    assert.equal(checks, 1)
    assert.equal(intents, 1)
    assert.deepEqual(joins.entries(), data.joins)
    assert.deepEqual(usage.entries(), data.usage)
    assert.equal(read().workerStart, undefined)
    assert.deepEqual(reasons, ["Check retained database history for gaps, omitted documents or a restore."])
    unsent()
    const cancellations = new Set(history.filter(e => e.collection === "tasks" && e.documentId === "repair")
      .map(e => e.document?.data.siblingCancelled).filter(Boolean))
    assert.equal(cancellations.size, 3)
    console.log("Third cancellation, revoked join and usage retained, no history:", reasons[0], "sends", sends)
    await tick()
    assert.equal(read().workerStart?.phase, "lookup")
    assert.equal(read().workerStart?.key, repairs.key)
    unsent(2)
    await tick()
    assert.equal(probes, 1)
    assert.equal(read().workerStart, undefined)
    assert.equal(intents, 1)
    assert.equal(remote("show-ref"), advertised)
    unsent(3)
    await snapshot(f, "exhausted", history)
    return
  }
  if (stage === "uncertain") {
    await race()
    const intent = read().workerStart
    assert.equal(intent?.phase, "submit")
    await race()
    await tick()
    assert.ok(probes > 0)
    assert.equal(sends, 1)
    assert.equal(checks, 1)
    assert.deepEqual(read().workerStart, intent)
    assert.deepEqual(read().parked, detached.parked)
    assert.equal(read().tries, 0)
    assert.equal(begun(), 0)
    preserved()
    console.log("Lost reply: protected intent, repeat sends", sends - 1)
    return
  }
  if (stage === "dispatch" || stage === "crash") {
    console.log("Durable reload, rental absent, prior recoveries", read().workerRepairs!.count)
    await race()
    assert.equal(sends, 1, "Missing-server dispatch from the verified detached receipt: " + reasons.join(", "))
    assert.ok(replays >= 2, "The production history reader must run")
    // Check new cancellation evidence only after the old-code dispatch
    // assertion so the baseline fails at its missing-server guard.
    const prior = data.history.filter(e => e.collection === "tasks" && e.documentId === "repair")
      .map(e => e.document!.data as unknown as KeptTask & { siblingCancelled?: string })
    const cancelled = prior.flatMap((row, i) => {
      const start = row.workerStart
      if (start?.phase !== "submit") return []
      assert.equal(start.key, repairs.key)
      assert.equal(prior[i + 1]?.workerStart, undefined)
      assert.equal(prior[i + 1]?.siblingCancelled, start.token)
      return [start.token]
    })
    assert.equal(new Set(cancelled).size, 2)
    assert.equal(cancelled.length, 2)
    assert.equal(stage, "dispatch", "Expected process exit after confirmed intent")
    await race()
    assert.equal(checks, 1)
    assert.equal(intents, 1)
    assert.equal(sends, 1)
    assert.deepEqual(launches, [{ server: "delta", branch: destination, base: "origin/" + destination + "-parked",
      key: repairs.key, phase: "submit" }])
    assert.equal(begun(), 1)
    assert.equal(read().tries, 1)
    assert.equal(read().state, "running")
    assert.equal(read().run?.thread, "replacement")
    assert.equal(read().run?.branch, destination)
    assert.equal(read().workerStart, undefined)
    assert.equal(read().providerRecovery?.attempts, 2)
    assert.equal(read().brief, detached.brief)
    assert.equal(remote("show-ref"), advertised)
    preserved()
    console.log("Overlapping ticks and follow-up: sends", sends, "begun", begun(), destination, "proofs and refs unchanged, contacts", contacts)
    return
  }
  if (stage === "pending") {
    const intent = read().workerStart
    assert.equal(intent?.phase, "submit")
    await race()
    await tick()
    assert.ok(probes > 0)
    assert.equal(checks, 0)
    assert.deepEqual(read().workerStart, intent)
    unsent()
    console.log("Crash after confirmed intent: empty lookups", probes, "intent protected, sends", sends)
    return
  }
  assert.equal(stage, "reject")
  const owner = tasks.find(t => t.id === receipt.owner)!
  const peer = tasks.find(t => t.id === "original")!
  const change = (patch: Partial<KeptTask>) => save("task", { ...read(), ...patch } as KeptTask)
  const whileChecking = (action: () => void) => () => { duringRead = action }
  const cases: [string, () => void][] = [
    ["unmarked cleared submit", () => {
      const i = history.findIndex(e => e.document?.data.siblingCancelled)
      assert.ok(i >= 0)
      const row = structuredClone(history[i]!)
      delete row.document!.data.siblingCancelled
      history[i] = row
    }],
    ["unrevoked join", () => joins.set("1", { ...joins.get("1")!, revoked: undefined })],
    ["ambiguous join", () => joins.set("2", { ...joins.get("1")!, id: 2 })],
    ["lost revocation during validation", whileChecking(() => joins.clear())],
    ["wrong rental project", () => { for (const [k, v] of usage.entries()) usage.set(k, { ...v, project: "other" }) }],
    ["different rental creation", () => { for (const [k, v] of usage.entries()) usage.set(k, { ...v, made: v.made + 1 }) }],
    ["replacement rental", () => save("server", { ...rental, rented: { ...rental.rented!, instance: "another" } })],
    ["reappearing worker", whileChecking(() => save("server", { ...rental, on: true, rented: { ...rental.rented!, state: "awake" } }))],
    ["ambiguous owner", () => save("task", { ...owner, id: "duplicate", n: 21 })],
    ["ambiguous history", () => save("task", { ...peer, proved: head } as KeptTask)],
    ["active writer", () => save("task", { ...peer, state: "running", run: { ...peer.run!, ended: undefined } })],
    ["queued turn", () => sending.set(receipt.copy.thread, Promise.resolve())],
    ["already begun", () => save("quest", { ...quest, events: [...quest.events ?? [], { at: Date.now(), what: "begun", n: 24 }] } as Kept)],
    ["uncertain offer", () => change({ parked: { ...read().parked!, unsentRepair: undefined, why: "Send timed out" } })],
    ["exhausted retries", () => change({ workerRepairs: { key: repairs.key, count: 3 } })],
    ["changed stamp", () => change({ parked: { ...read().parked!, siblingMerge: { ...receipt, stamp: "0".repeat(64) } } })],
    ["injected tree", () => move(questRef, f.injected)],
    ["wrong ancestry", () => move(questRef, f.wrongBase)],
    ["extra writer", () => move(target + "-other", head)],
    ["stale task", whileChecking(() => change({ brief: "Edited during validation" }))],
    ["replaced intent", whileChecking(() => change({ workerStart: { ...read().workerStart!, token: "other" } }))],
    ...[builderRef, savedRef, pickup, rightRef, questRef].map((ref): [string, () => void] =>
      ["moved " + ref, whileChecking(() => move(ref, head))]),
  ]
  for (const [name, changeInput] of cases) {
    restore()
    changeInput()
    const prior = begun(), before = reasons.length, parked = read().parked
    await tick()
    assert.equal(duringRead, undefined, name)
    assert.equal(sends, 0, name)
    if (name === "unmarked cleared submit") assert.match(reasons[before] ?? "", /possible submission/i)
    assert.equal(read().tries, 0, name)
    assert.equal(read().run, undefined, name)
    assert.equal(begun(), prior, name)
    assert.deepEqual(read().parked, parked, name)
    if (name === "replaced intent") assert.equal(read().workerStart?.token, "other")
    assert.equal(contacts, 0, name)
    assert.equal(wanted.has(rental.rented!.instance), false, name)
    console.log("Blocked", name, reasons[before] ?? taskWaits.get("repair")?.wait ?? "before placement")
    if (name === "extra writer") remote("update-ref", "-d", target + "-other")
    if (name.startsWith("moved ") || name === "injected tree" || name === "wrong ancestry") {
      const ref = name.startsWith("moved ") ? name.slice(6) : questRef
      const previous = advertised.split("\n").find(line => line.endsWith(" " + ref))!
      move(ref, previous.split(" ")[0]!)
    }
    assert.equal(remote("show-ref"), advertised, name)
  }
  console.log("Unsafe cases", cases.length, "sends", sends, "retired worker contacts", contacts)
}

if (import.meta.main && process.argv[2] === "--retired") await restart(process.argv[3]!)
