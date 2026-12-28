import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context } from "../../src/capabilities/types.ts"
import type { PolicyTerms, PolicyView } from "../../src/policy-protocol.ts"
import { fakeTs } from "../fake-ts.ts"

assert.ok(await Bun.file(new URL("../../src/policies/store.ts", import.meta.url)).exists(),
  "Standing policies require a private store for reviewed terms and durable reservations.")

const phase = process.argv[2]
if (!phase) {
  const home = mkdtempSync(join(tmpdir(), "policy-store-"))
  let refuse = true
  const server = fakeTs({
    async beforeCreate(_, id) {
      if (refuse && id.startsWith("policy_events__")) {
        refuse = false
        return Response.json({ error: { code: "forbidden", message: "private failure" } }, { status: 403 })
      }
    },
  })
  try {
    server.seedPrivate("unrelated", "history", { retained: true })
    server.seed("project", { id: "one", name: "One", url: "", branch: "main", models: {},
      rule: "any", servers: [], push: "ask", fallback: "auto" })
    for (const stage of ["reserve", "recover", "settled"]) {
      const child = Bun.spawn([process.execPath, import.meta.path, stage], {
        env: { HOME: home, ICHOR_HOME: join(home, stage), PATH: process.env.PATH, ...server.env },
        stdout: "inherit", stderr: "inherit",
      })
      const timer = setTimeout(() => child.kill(), 25_000)
      try { assert.equal(await child.exited, 0, stage) }
      finally { clearTimeout(timer) }
    }
    assert.equal(refuse, false)
    assert.equal(server.privateRows("policy_episodes").length, 1, "one durable occurrence across three processes")
    assert.deepEqual(server.privateRows("unrelated"), [{ retained: true }])
    assert.equal(server.get("project", "one")?.fallback, "auto")
    assert.equal(server.privateRows("policy_events").filter(r => r.kind === "reserve").length, 4)
    console.log("Private policy decisions, concurrent reservations, stops and restart accounting passed")
  } finally {
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
} else {
  assert.match(process.env.TS_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/)
  const { openStore, get } = await import("../../src/store.ts")
  await openStore()
  const { createPolicyStore, validateTerms } = await import("../../src/policies/store.ts")
  const { observeEpisode, assertEpisode } = await import("../../src/policies/episodes.ts")
  const occurrence = await observeEpisode("isolated", phase === "reserve" ? "codex/current" : "codex/other", true, Date.now(), 2000)
  assert.ok(occurrence)
  assertEpisode("isolated", occurrence)
  let now = 100_000
  const store = createPolicyStore(() => now)
  const project = "one"
  const c: Context = { audience: "private", me: { id: "root", owner: true, session: "test" },
    project: get("project", project)!, snapshot: {}, now }
  const change = { id: "setting.god.models.party", target: project, value: "codex/next" }
  const terms: PolicyTerms = { project, actions: [change], maxActions: 1,
    conditions: [{ kind: "partyQuotaExhausted", sustainedMs: 1000 }, { kind: "replacementAvailable" }],
    budget: { changes: 1, usdCents: 0 }, cooldownMs: 2000, durationMs: 10_000 }
  const ref = ({ id, revision }: PolicyView) => ({ project, id, revision, requestId: crypto.randomUUID() })
  const draft = (requestId: string) => store.draft(c, { project, requestId, action: "draft", terms })
  const review = (v: PolicyView) => store.review(c, { ...ref(v), action: "review" })
  const authorize = (v: PolicyView, reviewId = v.review!.id) =>
    store.authorize(c, { ...ref(v), action: "authorize", reviewId })
  const input = (v: PolicyView, occurrenceId = "first") => ({
    policyId: v.id, revision: v.revision, occurrenceId, change, cost: { changes: 1, usdCents: 0 } as const,
    evidence: { model: "codex/current", replacement: change.value, observedAt: now, exhaustedSince: now - 1000 },
  })
  if (phase === "reserve") {
    assert.deepEqual(store.inspect(c), [])
    for (const key of Object.keys(terms)) {
      const partial = { ...terms } as Record<string, unknown>
      delete partial[key]
      assert.throws(() => validateTerms(partial, project))
    }
    for (const patch of [{ project: "two" }, { when: "*" }, { conditions: [{ kind: "replacementAvailable" }] },
      { budget: { changes: 1, usdCents: 1 } }, { budget: { tokens: 1, usdCents: 0 } },
      { maxActions: 1.1 }, { cooldownMs: -1 }, { durationMs: Infinity },
      ...[{ value: "*" }, { value: false }, { value: null }, { id: "order.teach.allow.workspace" },
        { target: "two" }, { hidden: true }].map(x => ({ actions: [{ ...change, ...x }] }))]) {
      assert.throws(() => validateTerms({ ...terms, ...patch }, project))
    }
    assert.equal(validateTerms({ ...terms, budget: { changes: 0, usdCents: 0 } }, project).budget.changes, 0)
    await assert.rejects(draft("failed"), /storage unavailable/)
    assert.deepEqual(store.inspect(c), [])
    const first = await draft("first")
    assert.deepEqual(await draft("first"), first)
    assert.equal(first.status, "draft")
    await assert.rejects(store.reserve(c, input(first)))
    await assert.rejects(authorize(first, "unreviewed"))
    const reviewed = await review(first)
    reviewed.review!.terms.actions[0]!.value = "codex/changed"
    assert.deepEqual(store.inspect(c)[0]!.terms, terms)
    await assert.rejects(authorize(reviewed, "wrong"))
    const edited = await store.edit(c, { ...ref(reviewed), action: "edit", terms: { ...terms, cooldownMs: 3000 } })
    await assert.rejects(authorize(edited, reviewed.review!.id))
    await assert.rejects(authorize(reviewed))
    const active = await authorize(await review(edited))
    const request = input(active)
    await assert.rejects(store.reserve(c, { ...request, cost: { changes: 0, usdCents: 0 } }))
    await assert.rejects(store.reserve(c, { ...request, change: { ...change, value: "codex/other" } }))
    await assert.rejects(store.reserve(c, { ...request, evidence: { ...request.evidence, exhaustedSince: now } }))
    const race = await Promise.allSettled([store.reserve(c, request), store.reserve(c, input(active, "second"))])
    assert.equal(race.filter(r => r.status === "fulfilled").length, 1)
    assert.equal(store.inspect(c)[0]!.remaining.actions, 0)
  } else if (phase === "recover") {
    const v = store.inspect(c)[0]!
    assert.equal(v.remaining.changes, 0)
    assert.equal(v.nextAllowedAt, now + 3000)
    assert.deepEqual(store.inspect({ ...c, me: { ...c.me, id: "another" } }), [])
    assert.throws(() => store.inspect({ ...c, audience: "shared" }))
    assert.throws(() => store.inspect({ ...c, me: { ...c.me, owner: false } }))
    assert.throws(() => store.inspect({ ...c, project: { ...c.project!, id: "two" } }, v.id))
    const [pending] = store.recover(c)
    assert.ok(pending)
    assert.throws(() => store.assertCurrent(c, pending.reservation))
    await store.settle(c, pending.reservation, { result: "uncertain", operationId: pending.occurrenceId })
    const paused = await store.pause(c, { ...ref(v), action: "pause" })
    await assert.rejects(authorize(paused, v.review!.id))
    const resumed = await authorize(await review(paused))
    now += 4000
    await assert.rejects(store.reserve(c, input(resumed, "third")))
    assert.equal(store.recover(c)[0]?.result, "uncertain")
    await store.settle(c, pending.reservation, { result: "verified", operationId: pending.occurrenceId })
    await assert.rejects(store.settle(c, pending.reservation, { result: "conflicted" }))
  } else {
    const v = store.inspect(c)[0]!
    assert.equal(v.remaining.actions, 0)
    const winner = v.history.at(-1)?.operationId
    assert.ok(winner === "first" || winner === "second")
    assert.deepEqual(store.recover(c), [])
    const expanded = await store.edit(c, { ...ref(v), action: "edit",
      terms: { ...terms, maxActions: 3, budget: { changes: 3, usdCents: 0 } } })
    const active = await authorize(await review(expanded))
    assert.equal(active.remaining.actions, 2)
    await assert.rejects(store.reserve(c, input(active, "cooldown")))
    now += 4000
    await assert.rejects(store.reserve(c, input(active, winner)))
    const held = await store.reserve(c, input(active, "held"))
    assert.equal(store.assertCurrent(c, held), true)
    const stopped = await store.pause(c, { ...ref(active), action: "pause" })
    assert.throws(() => store.assertCurrent(c, held))
    const again = await authorize(await review(stopped))
    assert.throws(() => store.assertCurrent(c, held))
    now += 3000
    await assert.rejects(store.reserve(c, input(again, "final")))
    await store.settle(c, held, { result: "conflicted" })
    const final = await store.reserve(c, input(again, "final"))
    const revoked = await store.revoke(c, { ...ref(again), action: "revoke" })
    assert.throws(() => store.assertCurrent(c, final))
    await assert.rejects(review(revoked))
    const temporary = await authorize(await review(await draft("temporary")))
    await assert.rejects(store.reserve(c, input(temporary, "expiring")))
    await store.settle(c, final, { result: "conflicted" })
    await assert.rejects(store.reserve(c, input(temporary, "held")))
    const expiring = await store.reserve(c, input(temporary, "expiring"))
    now += terms.durationMs
    assert.throws(() => store.assertCurrent(c, expiring))
    assert.equal(store.inspect(c, temporary.id)[0]!.status, "expired")
    await assert.rejects(store.reserve(c, input(temporary, "after-expiry")))
  }
  process.exit(0)
}
