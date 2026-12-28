import assert from "node:assert/strict"
import type { KeptTask } from "../../src/engine/kept.ts"
import { branch, runId, terminal, thread, why, withRepairFixture } from "../failed-repair-fixture.ts"

await withRepairFixture(async ({ get, save, read, quest, owner, last, messages, step, retire, resume, inspect, git, url, base, saved }) => {
  const { captureFailedRepair } = await import("../../src/engine/failed-repair.ts")
  const { remove } = await import("../../src/store.ts")
  const project = get("project", quest().project)!
  const capture = () => captureFailedRepair(project, quest(), read(), { ...last, ended: Date.now() }, terminal, why)
  const final = messages.at(-1)!
  final.text = JSON.stringify({ done: false, summary: "Different failure" })
  assert.equal(await capture(), undefined)
  final.text = terminal
  final.runId = runId(2)
  assert.equal(await capture(), undefined)
  final.runId = runId(3)
  await step()
  await retire()
  const restore = <T>(value: T): T => JSON.parse(JSON.stringify(value))
  const reset = restore(resume()), q = restore(quest())
  save("task", restore(owner))
  save("task", reset)
  save("quest", q)
  const f = reset.failedRepair!
  assert.ok(f?.turns)
  assert.equal(f.author, owner.run!.started)
  assert.equal(f.authorEnd, owner.run!.ended)
  const verified = await inspect()
  assert.ok(verified.state === "verified", JSON.stringify(verified))
  assert.equal(verified.runId, runId(3))
  assert.equal(verified.saved, saved)
  assert.equal(verified.started, last.started)
  const refs = () => git("--git-dir", url, "show-ref")
  const before = refs()
  async function blocked(label: string) {
    const task = restore(read())
    const result = await inspect()
    assert.ok(result.state === "blocked", label)
    assert.ok(result.why && !result.why.includes(url) && !result.why.includes(why), label)
    assert.deepEqual(restore(read()), task, label)
  }
  for (const change of [
    { failedRepair: undefined }, { failedRepair: { ...f, turns: undefined } },
    { failedRepair: { ...f, turnsVersion: undefined } }, { failedRepair: { ...f, turns: [...f.turns].reverse() } },
    { run: { ...reset.run!, repairTurns: undefined } }, { run: { ...reset.run!, repairTurns: f.turns.slice(1) } },
    { run: { ...reset.run!, repairTurns: [...f.turns].reverse() } },
    { failedRepair: { ...f, turns: [] } }, { failedRepair: { ...f, answer: "0".repeat(64) } },
    { failedRepair: { ...f, runId: runId(2) } }, { failedRepair: { ...f, resume: undefined } },
    { run: { ...reset.run!, seenCount: 1 } }, { run: { ...reset.run!, seen: "other" } },
  ]) {
    save("task", restore({ ...reset, ...change }) as KeptTask)
    await blocked("Missing or altered terminal evidence")
  }
  save("task", reset)
  const events = q.events!, begun = events.find(e => e.n === reset.n && e.what === "begun")!
  const added = events.find(e => e.what === "added")!, fault = events.find(e => e.what === "again")!
  for (const altered of [
    events.filter(e => e !== added), [...events, begun],
    events.map(e => e === begun ? added : e === added ? begun : e),
    events.map(e => e === fault ? { ...e, why: "Different fault" } : e),
    events.map(e => e === fault ? { ...e, at: reset.run!.ended! - 1 } : e),
  ]) {
    save("quest", { ...q, events: altered })
    await blocked("Conflicting repair history")
  }
  save("quest", { ...q, agents: [{ ...q.agents![0]!, started: last.started }] })
  await blocked("The last send cannot own the original checkout")
  save("quest", q)
  save("task", { ...owner, run: { ...owner.run!, started: owner.run!.started + 1 } })
  await blocked("Changed builder")
  save("task", owner)
  const claim = { attempts: 1, phase: "waiting", token: "claim", why: "", server: last.server, thread, branch,
    started: last.started, saved, runId: verified.runId, failedRepair: verified.fingerprint } as const
  save("task", { ...reset, providerRecovery: claim } as KeptTask)
  assert.deepEqual(await inspect(), verified)
  save("task", { ...reset, id: "duplicate", n: 90, run: undefined, parked: undefined, failedRepair: undefined,
    providerRecovery: claim } as KeptTask)
  await blocked("Competing recovery claim")
  remove("task", "duplicate")
  save("task", reset)
  const racing = inspect()
  save("task", { ...owner, proved: undefined } as KeptTask)
  assert.equal((await racing).state, "blocked", "Builder changed during the Git read")
  save("task", owner)
  assert.equal(refs(), before)
  const ref = "refs/heads/" + branch
  git("--git-dir", url, "update-ref", ref, base)
  await blocked("Changed remote revision")
  assert.equal(git("--git-dir", url, "rev-parse", ref), base)
  git("--git-dir", url, "update-ref", ref, saved)
  assert.deepEqual(await inspect(), verified)
  assert.equal(refs(), before)
  console.log("Verified serialized repair and rejected altered history, owner, response, claims and refs.")
})
