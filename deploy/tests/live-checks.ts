import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { running, probe, type Guarded } from "../../src/going.ts"
import { deliveryLabel } from "../../src/web/game/delivery.ts"
import type { Quest } from "../../src/types.ts"

const target = "https://store.example.invalid/health/ready"
const first = "a".repeat(40), second = "b".repeat(40)
const healthy = (node: string, commit = first) => ({
  url: target, status: 200, type: "text/plain", body: "Healthy", readiness: { node, commit },
})
const read = (response: (n: number) => Guarded, address = target) => {
  let requests = 0
  return {
    count: () => requests,
    check: () => running(address, async (url, opts) => {
      assert.equal(url, address)
      assert.equal(opts?.version, true)
      assert.ok(opts.timeoutMs! > 0 && opts.timeoutMs! <= 10_000)
      return response(requests++)
    }),
  }
}
const one = healthy("private-one"), two = healthy("private-two")
const stable = read(i => [one, one, two, two, one][i]!)
assert.deepEqual(await stable.check(), { commit: first })
assert.equal(stable.count(), 5)
const sticky = read(i => i % 2 ? healthy("PRIVATE-ONE") : one)
assert.ok("why" in await sticky.check())
assert.equal(sticky.count(), 16)
for (const bad of [
  { ...one, status: 503 }, { ...one, status: 204 }, { ...one, body: "Degraded" },
  { ...one, url: target + "/redirect" }, { ...one, body: second }, healthy("private-two", second),
  healthy("private-two", first.slice(0, 9)), healthy(""), healthy("private-one,private-two"),
  { ...two, readiness: undefined }, { why: "offline" },
]) {
  const result = await read(i => i === 3 ? bad : i % 2 ? two : one).check()
  assert.ok("why" in result)
  assert.doesNotMatch(result.why, /private-one|private-two/)
}
assert.ok("why" in await read(() => one, target.replace("ready", "live")).check())
assert.ok("why" in await read(() => one, "https://127.0.0.1/health/ready").check())
for (const body of [first, JSON.stringify({ version: first }), JSON.stringify({ sha: first, revision: first.slice(0, 12) })]) {
  const standard = read(() => ({ ...one, readiness: undefined, body }))
  assert.deepEqual(await standard.check(), { commit: first })
  assert.equal(standard.count(), 1)
}
assert.ok("why" in await read(() => ({ ...one, readiness: undefined })).check())
console.log("Health checks passed. Two matching replicas twice, 16-request bound, mixed releases, malformed headers, redirects and ordinary versions.")

const home = mkdtempSync(join(tmpdir(), "ichor-live-checks-"))
try {
  process.env.ICHOR_HOME = home
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  await import("../../src/quests.ts")
  const { save, get, listen } = await import("../../src/store.ts")
  const { going } = await import("../../src/engine/live.ts")
  const { releaseVersion } = await import("../../src/engine/release-version.ts")
  const { trying } = await import("../../src/tryout.ts")
  const { publicQuest } = await import("../../src/member.ts")
  const { buildLiveItem } = await import("../../src/push.ts")
  const { liveTryTarget } = await import("../../src/web/game/try.ts")
  const { say } = await import("../../src/status.ts")
  const p = save("project", { id: "test", name: "Store", branch: "main", url: "", live: target,
    rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const quest = (n: number, fields: Partial<Quest> = {}) => save("quest", { id: "q" + n, project: p.id, n,
    title: "Check delivery", goal: "Check", at: 1, state: "going", round: 1, commit: first, pushed: Date.now(), ...fields })
  const git = (out: string, lost = false) => async () => ({ ready: true, ok: true, err: "", out, lost })
  probe.running = async () => ({ commit: first })
  for (const out of ["", "@live " + second, "@live " + first + "f", "@live " + first + "\n@older"]) {
    assert.equal((await releaseVersion(p, first, git(out))).included, false)
  }
  assert.equal((await releaseVersion(p, first, git("@live " + first, true))).included, false)
  const moved = await releaseVersion(p, first, async () => {
    save("project", { ...p, live: target + "?new" })
    return git("@live " + first)()
  })
  assert.equal(moved.included, false)
  save("project", p)
  const initial: string[] = []
  const stop = listen(change => {
    if (change.kind === "quest" && "doc" in change && change.doc.state === "delivered")
      initial.push(deliveryLabel(change.doc, target))
  })
  let pages = 0
  trying.own = () => false
  trying.page = async () => {
    pages++
    return { at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "Opened" }] }
  }
  const group = [quest(1), quest(2)]
  await going(p, group[0]!, git("@live " + first))
  stop()
  assert.equal(initial[0], "Live")
  assert.equal(pages, 1)
  const q = get("quest", "q1")!
  assert.equal(liveTryTarget(q, p).url, "https://store.example.invalid")
  assert.ok(buildLiveItem(q)?.title.endsWith("is live"))
  for (const done of [q, publicQuest(q), get("quest", "q2")!]) {
    assert.equal(deliveryLabel(done, target), "Live")
    assert.doesNotMatch(JSON.stringify(done.liveProof), /https|store|private|ready/)
    assert.equal(deliveryLabel(done, target + "?new"), "Delivered")
    assert.equal(deliveryLabel(done, undefined), "Delivered")
    assert.equal(deliveryLabel({ ...done, commit: second }, target), "Delivered")
    assert.equal(deliveryLabel({ ...done, ended: done.ended! + 1 }, target), "Delivered")
    assert.equal(deliveryLabel({ ...done, undo: { state: "taken", at: 1 } }, target), "Delivered")
    assert.equal(deliveryLabel({ ...done, broke: { saw: [], at: 1 } }, target), "Delivered")
    assert.equal(deliveryLabel({ ...done, report: { text: "A", short: "A", suggests: [] } }, target), "Answered")
  }
  trying.page = async () => ({ at: Date.now(), how: "browser", checks: [] })
  await going(p, quest(3, { liveProof: q.liveProof }), git("@live " + first))
  const uncertain = get("quest", "q3")!
  assert.equal(uncertain.state, "delivered")
  assert.equal(uncertain.liveProof, undefined)
  assert.equal(deliveryLabel(uncertain, target), "Delivered")
  const repo = save("project", { ...p, live: undefined })
  await going(repo, quest(4), git("@live " + first))
  const pushed = get("quest", "q4")!
  assert.equal(pushed.state, "delivered")
  save("project", p)
  assert.equal(deliveryLabel(pushed, target), "Delivered")
  assert.ok(buildLiveItem(pushed)?.title.endsWith("was delivered"))
  const { short } = await import("../../src/engine/say.ts")
  const { directStatus } = await import("../../src/direct-status.ts")
  const changed = { ...p, live: target + "?new" }
  assert.match(short(q, p), /This quest is live/)
  assert.match(short(q, changed), /The changes are in the repository/)
  directStatus(changed, { id: "m", project: p.id, at: 1, from: "you", text: "status #1" })
  assert.match(get("message", "status-m")!.text, /The changes are in the repository/)
  for (const guest of [false, true]) {
    assert.equal(say(q, [], { guest, live: target }).now, "This quest is live.")
    assert.equal(say(q, [], { guest, live: changed.live }).now, "The changes are in the repository.")
    assert.equal(say(q, [], { guest, live: true }).now, "The changes are in the repository.")
    assert.equal(say(pushed, [], { guest, live: target }).now, "The changes are in the repository.")
  }
  console.log("Release checks passed. Stale target, conflicting or lost Git result, shared page check, first event, member, undo, failed probe and repository-only finish.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
