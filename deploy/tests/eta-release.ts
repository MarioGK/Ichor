import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { FirstEta } from "../../src/first-eta.ts"
import type { EtaReceipt } from "../../src/eta-release.ts"
import type { Quest, Task } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const role = process.argv[2]
const release = "a".repeat(64)
const later = "b".repeat(64)
const beta = "https://ichor.mariogk.com"
const rollout = {
  version: "eta-2", at: Date.parse("2026-12-27T04:39:23.346Z"),
  ref: "7bee2a2ec4743239e11cb2014cf3d91d9c54d7b2ade4218b92f573d041d7ad5c",
}
const first: FirstEta = {
  quest: "q1", version: "eta-1:kept", at: rollout.at + 1, start: "shown",
  middleMin: 10, upperMin: 20, source: "page", target: "live",
}
const next = { version: "eta-3", ref: later, at: rollout.at + 1000 }

if (!role) {
  const home = mkdtempSync(join(tmpdir(), "eta-release-"))
  const ts = fakeTs()
  try {
    for (const step of ["write", "reload", "deleted"]) {
      const child = Bun.spawn([process.execPath, import.meta.path, step], {
        env: { ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", PATH: process.env.PATH },
        stdout: "inherit", stderr: "inherit",
      })
      const timeout = setTimeout(() => child.kill(), 40_000)
      try { assert.equal(await child.exited, 0, step) } finally { clearTimeout(timeout) }
      assert.equal(ts.privateRows("eta_boundaries").length, 2)
      assert.equal(ts.privateRows("eta_receipts").length, step === "write" ? 6 : 4)
    }
    console.log("ETA activation, grouped finishes, recovery, unchecked delivery, restart, reopening and deletion passed.")
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
} else {
  assert.match(process.env.TS_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/)
  delete process.env.TS_KEY_FILE
  const { openStore, settled, save, get } = await import("../../src/store.ts")
  const { deleteQuest } = await import("../../src/quests.ts")
  const { landed, deliver } = await import("../../src/engine/land.ts")
  const { going, goingState } = await import("../../src/engine/live.ts")
  const { trying } = await import("../../src/tryout.ts")
  const { probe } = await import("../../src/going.ts")
  const { firstEta, recordFirstEta } = await import("../../src/first-eta.ts")
  const { bodyRef } = await import("../../src/report-preview.ts")
  const { ETA_ESTIMATOR_VERSION } = await import("../../src/status/eta.ts")
  const { etaBoundaries, etaReceipts, verifyEtaRelease, recordEtaReceipt } = await import("../../src/eta-release.ts")
  await openStore()
  const check = (quest: string, kind: EtaReceipt["kind"], ref: string) => {
    const done = get("quest", quest)!
    assert.equal(done.state, "delivered")
    assert.ok(done.ended)
    assert.deepEqual(etaReceipts(quest), [{ quest, kind, ref, at: done.ended }])
    etaReceipts(quest)[0]!.ref = "changed"
    assert.equal(etaReceipts(quest)[0]?.ref, ref)
    return done
  }
  const healthy = async () => Response.json({ version: later })
  if (role === "write") {
    assert.equal(ETA_ESTIMATOR_VERSION, "eta-2")
    await verifyEtaRelease("", release, healthy)
    await verifyEtaRelease("", release, async () => new Response(null, { status: 503 }))
    assert.deepEqual(etaBoundaries(), [])
    await verifyEtaRelease(beta, release, healthy)
    assert.deepEqual(etaBoundaries(), [rollout])
    const clock = Date.now
    Date.now = () => next.at
    try {
      await Promise.all([1, 2].map(() => verifyEtaRelease(beta, later, healthy, next.version)))
    } finally { Date.now = clock }
    assert.deepEqual(etaBoundaries(), [rollout, next])
    save("user", { id: "owner", role: "owner", name: "Owner", email: "owner@example.test", at: 1 })
    const p = save("project", { id: "p", name: "P", branch: "main", url: "", push: "ask",
      live: "https://example.invalid/version", rule: "any", servers: [],
      models: { god: "", leader: "", party: "", judge: "", helper: "" } })
    const quest = (n: number, fields: Partial<Quest> = {}) => save("quest", {
      id: "q" + n, n, project: p.id, title: "Delivery", goal: "Deliver", state: "going",
      at: 1, round: 1, commit: release, pushed: 2, ...fields,
    } as Quest)
    const q = quest(1)
    quest(2)
    quest(3, { state: "stuck", why: "Timeout", events: [{ what: "stuck", cause: "live", at: 3,
      why: "It is on main, but the host does not answer after 30 minutes." }] })
    await recordFirstEta(first)
    probe.running = async () => ({ commit: later })
    trying.page = async () => ({ how: "browser", at: Date.now(), checks: [{ what: "page", ok: true, saw: "Opened" }] })
    const git = async () => ({ ready: true, ok: true, out: "@live " + later, err: "" })
    assert.deepEqual(etaReceipts(q.id), [])
    await going(p, q, git)
    await settled()
    const done = check("q1", "live", release)
    check("q2", "live", release)
    check("q3", "live", release)
    await recordEtaReceipt(done, "live")
    assert.equal(deliver(p, q), undefined)
    const unchecked = quest(4, { pushed: Date.now() })
    await going(p, unchecked, async () => ({ ready: true, ok: true, out: "", err: "" }))
    assert.deepEqual(etaReceipts("q4"), [])
    assert.equal(get("quest", "q4")?.state, "going")
    goingState.delete(unchecked.id)
    trying.page = async () => ({ how: "plain", at: Date.now(), checks: [] })
    await going(p, get("quest", "q4")!, git)
    assert.equal(get("quest", "q4")?.state, "delivered")
    assert.deepEqual(etaReceipts("q4"), [])

    const repo = save("project", { ...p, live: undefined })
    landed(repo, [quest(5, { state: "pushing" })], release)
    const report = quest(6, { state: "working", reviewOnly: true, pushed: undefined, commit: undefined })
    save("task", { id: "scout", quest: report.id, n: 1, title: "Read", brief: "Read", role: "scout",
      after: [], state: "done", summary: "Published answer", tries: 0 } as Task)
    deliver(repo, report)
    await settled()
    check("q5", "repository", release)
    check("q6", "report", bodyRef("Published answer"))
    save("quest", { ...done, ended: done.ended! + 1 })
    assert.deepEqual(etaReceipts("q1"), [])
    save("quest", { ...done, commit: later })
    assert.deepEqual(etaReceipts("q1"), [])
    save("quest", done)
    const old = get("quest", "q5")!
    const reopened = save("quest", { ...old, state: "pushing", ended: undefined, pushed: undefined })
    assert.deepEqual(etaReceipts("q5"), [])
    landed(repo, [reopened], later)
  } else {
    await verifyEtaRelease(beta, release, async () => Response.json({ version: release }), next.version)
    assert.deepEqual(etaBoundaries(), [rollout, next])
    assert.deepEqual(await recordFirstEta({ ...first, version: "eta-2:kept" }), first)
    assert.deepEqual(firstEta("q1"), first)
    check("q1", "live", release)
    check("q6", "report", bodyRef("Published answer"))
    assert.deepEqual(etaReceipts("q4"), [])
    if (role === "reload") {
      const done = check("q5", "repository", later)
      // Simulate a stale, deletable snapshot with orphaned private evidence.
      save("quest", { ...done, state: "stopped", closed: true, events: [], pushed: undefined, commit: undefined })
    }
    assert.ok(deleteQuest("p", "q5", "owner").ok)
    assert.deepEqual(etaReceipts("q5"), [])
  }
  await settled()
  process.exit(0)
}
