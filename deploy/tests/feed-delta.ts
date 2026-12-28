/**
 * Proof test for Workstream 4:
 * 1. Persistent feed-log.json keeps epoch/seq/changed/gone across simulated restarts so `missed()` returns a delta.
 * 2. Owner-only and unrelated-workspace deletions never leak IDs and never force a full resync for a member.
 * 3. `server` docs are no longer unconditionally resent on member reconnect when unchanged.
 * 4. `forOwner()` strips `Run.told` from `project.god` and `project.memberGod` without mutating the stored doc.
 * 5. `watch.servers` gates `{ own }` updates (0 ticks when unsubscribed, immediate snapshot + updates when subscribed,
 *    stops on unsubscribe), and guests cannot subscribe.
 * 6. Pure server telemetry ticks with deadband are gated to `watch.servers` subscribers; status transitions broadcast to all.
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

function makeCgroup(dir: string, usageUsec: number, memCurrent = 512 * 1024 * 1024) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "memory.max"), String(2 * 1024 * 1024 * 1024))
  writeFileSync(join(dir, "memory.current"), String(memCurrent))
  writeFileSync(join(dir, "memory.stat"), "active_file 10485760\ninactive_file 5242880\nslab_reclaimable 1048576\n")
  writeFileSync(join(dir, "cpu.max"), "400000 100000")
  writeFileSync(join(dir, "cpu.stat"), `usage_usec ${usageUsec}\n`)
}

if (!process.env.FEED_DELTA_CHILD) {
  const home = mkdtempSync("/tmp/ichor-feed-delta-")
  const cgroup = mkdtempSync("/tmp/ichor-feed-cgroup-")
  try {
    makeCgroup(cgroup, 10_000_000)
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        HOME: home,
        PATH: process.env.PATH!,
        ICHOR_HOME: home,
        ICHOR_CGROUP: cgroup,
        ICHOR_OWN_EVERY_MS: "200",
        ICHOR_TEST: "1",
        ICHOR_EMPTY: "1",
        FEED_DELTA_CHILD: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
      timeout: 20_000,
    })
    assert.equal(child.exitCode, 0, "feed-delta child failed")
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(cgroup, { recursive: true, force: true })
  }
  process.exit(0)
}

const home = process.env.ICHOR_HOME!
const cgroup = process.env.ICHOR_CGROUP!
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

const { save, remove, show } = await import("../../src/store.ts")
const { flushFeedLog, mark, missed, reloadFeedLog } = await import("../../src/feed.ts")
const { emptyFeedLog, loadFeedLog, writeFeedLog, GONE_CAP } = await import("../../src/feed-log.ts")
const { forOwner } = await import("../../src/owner-view.ts")
const { allow } = await import("../../src/allow.ts")
const { ORDERS } = await import("../../src/rights.ts")
const { connect, setWatchServers, unwatchServers, watchingServers } = await import("../../src/shared.ts")
const { orders: watchOrders } = await import("../../src/orders/watch.ts")
const { kinds } = await import("../../src/schema.ts")
const { all } = await import("../../src/store.ts")

const models = { god: "claudeAgent/a:b", leader: "claudeAgent/a:b", party: "claudeAgent/a:b", judge: "claudeAgent/a:b", helper: "claudeAgent/a:b" }
const docsSnapshot = () => Object.fromEntries(kinds.map(k => [k, all(k)])) as unknown as Record<(typeof kinds)[number], { id: string }[]>

// --- 1. Seed world ---
const now = Date.now()
save("user", { id: "owner", name: "Owner", email: "o@example.invalid", role: "owner", at: 1 } as never)
save("user", { id: "mem", name: "Mem", email: "m@example.invalid", role: "guest", at: 1 } as never)
save("user", { id: "guest", name: "Guest", email: "g@example.invalid", role: "guest", at: 1 } as never)
const harbor = save("project", {
  id: "harbor", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main",
  rule: "any", servers: [], push: "ask", models, members: ["mem"],
  god: { server: "beta-gods", thread: "t-god", link: "https://secret", model: "a/b", started: now, told: { rules: "abc", abilities: ["folder"] } },
  memberGod: { server: "beta-gods", thread: "t-mgod", link: "https://secret2", model: "a/b", started: now, told: { rules: "xyz", abilities: [] } },
} as never)
save("project", {
  id: "quarry", name: "Quarry", url: "https://example.invalid/quarry.git", branch: "main",
  rule: "any", servers: [], push: "ask", models,
} as never)
save("server", { id: "gamma", ssh: "ops@gamma", on: true, load: { at: now, online: true, cores: 8, load1: 1.0, freeGb: 16, totalGb: 32, diskGb: 100 } } as never)
save("quest", { id: "qh1", n: 1, project: "harbor", title: "Harbor Q1", goal: "g", state: "asking", by: "owner", round: 1, at: now } as never)
save("quest", { id: "qq1", n: 1, project: "quarry", title: "Quarry Q1", goal: "g", state: "asking", by: "owner", round: 1, at: now } as never)
save("todo", { id: "td1", text: "secret owner todo", done: false, at: now } as never)

// --- 2. forOwner strips Run.told without mutating stored project ---
const projectedHarbor = forOwner("project", harbor)
assert.equal("told" in (projectedHarbor.god ?? {}), false, "forOwner must strip project.god.told")
assert.equal("told" in (projectedHarbor.memberGod ?? {}), false, "forOwner must strip project.memberGod.told")
assert.equal("link" in (projectedHarbor.god ?? {}), false, "forOwner must still strip project.god.link")
assert.ok(harbor.god?.told && harbor.memberGod?.told, "forOwner must not mutate stored project.god.told")
console.log("ok  forOwner strips Run.told without mutating stored project")

// --- 3. Persistence across simulated restart ---
const beforeRestartMark = mark("owner-sees")
const [epochBefore] = beforeRestartMark.split(".")
save("quest", { id: "qh2", n: 2, project: "harbor", title: "Harbor Q2", goal: "g", state: "asking", by: "owner", round: 1, at: now } as never)
assert.equal(flushFeedLog(), true, "flushFeedLog must write feed-log.json when ICHOR_HOME is set")
assert.equal(existsSync(join(home, "feed-log.json")), true, "feed-log.json must exist")
const rawLog = JSON.parse(readFileSync(join(home, "feed-log.json"), "utf8"))
assert.equal(rawLog.epoch, epochBefore)

reloadFeedLog(home)
const afterRestartDelta = missed(beforeRestartMark, "owner-sees", docsSnapshot(), true)
assert.ok(afterRestartDelta !== undefined, "missed() after restart must return delta, not undefined")
assert.deepEqual((afterRestartDelta.docs.quest ?? []).map(q => q.id), ["qh2"])
assert.equal(mark("owner-sees").split(".")[0], epochBefore, "epoch must stay stable across restart")
console.log("ok  feed-log.json persists epoch/seq/changed/gone across simulated restart")

// Corrupted feed-log.json falls back cleanly; GONE_CAP is enforced
const corruptDir = mkdtempSync("/tmp/ichor-feed-corrupt-")
try {
  writeFileSync(join(corruptDir, "feed-log.json"), "{bad json")
  const fresh = loadFeedLog(corruptDir)
  assert.equal(fresh.seq, 0)
  assert.equal(fresh.gone.length, 0)

  const big = emptyFeedLog("epoch123456")
  for (let i = 1; i <= GONE_CAP + 25; i++) {
    big.seq = i
    big.gone.push({ seq: i, kind: "quest", id: `q-${i}`, project: "p1" })
  }
  assert.equal(writeFeedLog(big, corruptDir), true)
  const reloaded = loadFeedLog(corruptDir)
  assert.equal(reloaded.gone.length, GONE_CAP, "gone must be capped at 2,000")
  assert.equal(reloaded.forgotten, 25, "forgotten must advance when capping gone")
} finally {
  rmSync(corruptDir, { recursive: true, force: true })
}
console.log("ok  corrupted feed-log.json falls back safely and gone is capped at 2,000")

// --- 4. Deletion filtering & no unconditional server resend for members ---
const memberScope = new Set(["harbor"])
const memberMark = mark("mem-sees")

// Delete owner-only todo and unrelated quarry quest
remove("todo", "td1")
remove("quest", "qq1")
const memberDelta = missed(memberMark, "mem-sees", docsSnapshot(), false, memberScope)
assert.ok(memberDelta !== undefined, "owner-only and unrelated-workspace deletions must NOT force full resync for member")
assert.deepEqual(memberDelta.gone, [], "hidden deletions must NEVER leak into member delta.gone")
assert.equal(memberDelta.docs.server, undefined, "unchanged server doc must NOT be resent on member reconnect")
console.log("ok  unrelated & owner-only deletions do not leak or force member resync; unchanged server not resent")

// Delete a quest inside the member's own workspace
const memberMark2 = mark("mem-sees")
remove("quest", "qh2")
const memberDelta2 = missed(memberMark2, "mem-sees", docsSnapshot(), false, memberScope)
assert.ok(memberDelta2 !== undefined, "quest deletion in allowed workspace returns safe delta")
assert.deepEqual(memberDelta2.gone, [{ kind: "quest", id: "qh2" }])

// Deleting a message/media inside the member's own workspace falls back safely to full resync (no ID leak)
save("message", { id: "m-priv", project: "harbor", from: "you", by: "owner", text: "secret", at: now } as never)
const memberMark3 = mark("mem-sees")
remove("message", "m-priv")
assert.equal(missed(memberMark3, "mem-sees", docsSnapshot(), false, memberScope), undefined, "message deletion in allowed workspace must not risk leaking private message ID")
console.log("ok  allowed-workspace quest deletion is safe tombstone; message deletion never leaks ID")

// --- 5. Rights & watch.servers subscription gating for { own } ---
assert.equal("watch.servers" in ORDERS, true, "watch.servers must be registered in ORDERS")
const ownerMe = { id: "owner", owner: true, session: "s-owner" }
const memMe = { id: "mem", owner: false, session: "s-mem" }
const guestMe = { id: "guest", owner: false, session: "s-guest" }
allow(memMe, "watch.servers", { on: true })

const ownerMsgs: Record<string, unknown>[] = []
const memMsgs: Record<string, unknown>[] = []
const guestMsgs: Record<string, unknown>[] = []
const ownerSock = { send: (t: string) => ownerMsgs.push(JSON.parse(t)) }
const memSock = { send: (t: string) => memMsgs.push(JSON.parse(t)) }
const guestSock = { send: (t: string) => guestMsgs.push(JSON.parse(t)) }

const cOwner = connect(ownerMe, t => ownerMsgs.push(JSON.parse(t)), () => {}, "", ownerSock)
const cMem = connect(memMe, t => memMsgs.push(JSON.parse(t)), () => {}, "", memSock)
const cGuest = connect(guestMe, t => guestMsgs.push(JSON.parse(t)), () => {}, "", guestSock)

// Guest cannot invoke watch.servers
assert.throws(() => watchOrders["watch.servers"]({ on: true }, guestMe, guestSock), /Only the owner can do that\./)
assert.equal(setWatchServers(guestSock, true, guestMe), false)
assert.equal(watchingServers(guestSock), false)

// Unsubscribed sockets get 0 { own } ticks
await Bun.sleep(500)
assert.equal(ownerMsgs.filter(m => "own" in m).length, 0, "unsubscribed owner must get 0 { own } ticks")
assert.equal(memMsgs.filter(m => "own" in m).length, 0, "unsubscribed member must get 0 { own } ticks")
assert.equal(guestMsgs.filter(m => "own" in m).length, 0, "guest must get 0 { own } ticks")
console.log("ok  unsubscribed sockets receive 0 { own } ticks and guests cannot invoke watch.servers")

// Subscribing owner gives immediate { own } snapshot + server snapshot, and subsequent ticks
watchOrders["watch.servers"]({ on: true }, ownerMe, ownerSock)
assert.equal(watchingServers(ownerSock), true)
assert.equal(ownerMsgs.filter(m => "own" in m).length, 1, "subscribing owner must get immediate { own } snapshot")
assert.equal(ownerMsgs.some(m => m.kind === "server" && (m.doc as { id?: string })?.id === "gamma"), true, "subscribing owner must get server snapshot")
assert.equal(memMsgs.filter(m => "own" in m).length, 0, "unsubscribed member must still get 0 { own } ticks")

makeCgroup(cgroup, 10_400_000, 520 * 1024 * 1024)
await Bun.sleep(350)
assert.ok(ownerMsgs.filter(m => "own" in m).length >= 2, "subscribed owner must receive live { own } updates")
assert.equal(memMsgs.filter(m => "own" in m).length, 0, "unsubscribed member must still receive 0 { own } ticks")
assert.equal(guestMsgs.filter(m => "own" in m).length, 0, "guest must receive 0 { own } ticks")

// --- 6. Pure server telemetry gated to watch.servers subscribers; status transition broadcasts to all ---
ownerMsgs.length = 0
memMsgs.length = 0
const baseSrv = { id: "gamma", ssh: "ops@gamma", on: true, load: { at: now, online: true, cores: 8, load1: 1.0, freeGb: 16, totalGb: 32, diskGb: 100 } }
show("server", baseSrv as never)
ownerMsgs.length = 0
memMsgs.length = 0

// Sub-deadband jitter -> neither receives
show("server", { ...baseSrv, load: { ...baseSrv.load, at: now + 2_000, load1: 1.02, freeGb: 15.95, diskGb: 99.8 } } as never)
assert.equal(ownerMsgs.filter(m => m.kind === "server").length, 0, "sub-deadband jitter must be suppressed")
assert.equal(memMsgs.filter(m => m.kind === "server").length, 0, "sub-deadband jitter must be suppressed")

// Real pure-telemetry change -> ONLY subscribed owner receives
show("server", { ...baseSrv, load: { ...baseSrv.load, at: now + 4_000, load1: 2.5, freeGb: 14.0, diskGb: 98 } } as never)
assert.equal(ownerMsgs.filter(m => m.kind === "server").length, 1, "subscribed owner must receive pure telemetry update")
assert.equal(memMsgs.filter(m => m.kind === "server").length, 0, "unsubscribed member must NOT receive pure telemetry update")

// Status transition (online -> offline) -> BOTH receive immediately
show("server", { ...baseSrv, load: { ...baseSrv.load, at: now + 6_000, online: false, error: "down" } } as never)
assert.equal(ownerMsgs.filter(m => m.kind === "server").length, 2, "owner must receive offline transition")
assert.equal(memMsgs.filter(m => m.kind === "server").length, 1, "unsubscribed member must receive offline transition immediately")
console.log("ok  pure server telemetry is deadband-filtered and gated; status transitions broadcast to all")

// Unsubscribing stops { own } updates
watchOrders["watch.servers"]({ on: false }, ownerMe, ownerSock)
assert.equal(watchingServers(ownerSock), false)
const countAfterOff = ownerMsgs.filter(m => "own" in m).length
await Bun.sleep(450)
assert.equal(ownerMsgs.filter(m => "own" in m).length, countAfterOff, "unsubscribed owner must stop receiving { own } updates")
console.log("ok  unsubscribing stops { own } updates")

unwatchServers(ownerSock)
cOwner.off()
cMem.off()
cGuest.off()
console.log("ALL feed-delta checks passed.")
