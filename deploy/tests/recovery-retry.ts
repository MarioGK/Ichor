/**
 * Regression checks for:
 * 1. Pre-lookup structural checks on siblingMerge tasks and bounded SendCancelled backoff/escalation.
 * 2. Owner-confirmed recovery retry on working quests (real bare Git repo + origin clone, no network).
 * 3. Recovery hold projection, member redaction, needs deduplication, glance and summary output.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { spyOn } from "bun:test"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Me } from "../../src/auth.ts"
import type { Project, Quest, Task } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-recovery-retry-")
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", T3CODE_HOME: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

function gitCmd(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim()
}

try {
  const { save, remove, get } = await import("../../src/store.ts")
  const { originOf } = await import("../../src/engine/legacy-start.ts")
  const { attemptKey, workerSlot } = await import("../../src/engine/worker-start.ts")
  const {
    LAUNCH_CANCEL_LIMIT,
    activeLaunchBackoff,
    clearLaunchBackoff,
    isLaunchEscalated,
    recordLaunchCancel,
  } = await import("../../src/engine/launch-backoff.ts")
  const { taskRecoveryHold, ownerRecoveryTasks, recoverHeldTasks } = await import("../../src/engine/recovery-retry.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const { currentWait, taskWaits } = await import("../../src/engine/waits.ts")
  const { launchBackoffState } = await import("../../src/engine/launch-backoff.ts")
  const { orders: questOrders } = await import("../../src/orders/quest.ts")
  const { forOwner } = await import("../../src/owner-view.ts")
  const { member, seen } = await import("../../src/member.ts")
  const { openNeeds, ownerWaitKind } = await import("../../src/needs.ts")
  const { say } = await import("../../src/status.ts")
  const { questGlance } = await import("../../src/web/game/glance.ts")
  const { questSummary } = await import("../../src/web/game/quest/summary.ts")
  const { agent } = await import("../../src/engine/threads.ts")
  const { TranscriptUnavailable } = await import("../../src/transcript-unavailable.ts")
  const serversMod = await import("../../src/servers.ts")
  const t3 = await import("../../src/t3.ts")
  const questsMod = await import("../../src/quests.ts")
  const gitMod = await import("../../src/git.ts")
  const history = await import("../../src/engine/retired-sibling.ts")
  const { hash } = await import("../../src/engine/kept.ts")

  const model = "codex/gpt-6.3-astra:medium"
  const ownerUser = save("user", { id: "u-owner", email: "owner@example.invalid", name: "Owner", role: "owner", at: Date.now() })
  const memberUser = save("user", { id: "u-member", email: "member@example.invalid", name: "Member", role: "member", at: Date.now() })
  const ownerMe: Me = { id: ownerUser.id, owner: true, session: "s-owner" }
  const memberMe: Me = { id: memberUser.id, owner: false, session: "s-member" }

  // --- Set up a real temporary bare Git origin and local clone at $HOME/ichor/git/<project.id> ---
  const originPath = join(home, "origin.git")
  const workPath = join(home, "work")
  const cloneRoot = join(home, "ichor", "git")
  mkdirSync(cloneRoot, { recursive: true })
  gitCmd(home, "init", "--bare", originPath)
  gitCmd(home, "clone", originPath, workPath)
  gitCmd(workPath, "checkout", "-b", "main")
  writeFileSync(join(workPath, "base.txt"), "base\n")
  gitCmd(workPath, "add", "base.txt")
  gitCmd(workPath, "commit", "-m", "initial base")
  gitCmd(workPath, "push", "-u", "origin", "main")

  // Quest base commit (q.commit)
  const qBaseCommit = gitCmd(workPath, "rev-parse", "HEAD")

  // Builder branch commit (savedCommit)
  gitCmd(workPath, "checkout", "-b", "ichor/q124-2-abcde")
  writeFileSync(join(workPath, "builder.txt"), "builder work\n")
  gitCmd(workPath, "add", "builder.txt")
  gitCmd(workPath, "commit", "-m", "builder work")
  const savedCommit = gitCmd(workPath, "rev-parse", "HEAD")
  gitCmd(workPath, "push", "origin", "ichor/q124-2-abcde")

  // Sibling 5 branch from qBaseCommit
  gitCmd(workPath, "checkout", "-b", "ichor/q124-5-sib5", qBaseCommit)
  writeFileSync(join(workPath, "sib5.txt"), "sib5\n")
  gitCmd(workPath, "add", "sib5.txt")
  gitCmd(workPath, "commit", "-m", "sib5")
  const sib5Commit = gitCmd(workPath, "rev-parse", "HEAD")
  gitCmd(workPath, "push", "origin", "ichor/q124-5-sib5")

  // Sibling 6 branch from qBaseCommit
  gitCmd(workPath, "checkout", "-b", "ichor/q124-6-sib6", qBaseCommit)
  writeFileSync(join(workPath, "sib6.txt"), "sib6\n")
  gitCmd(workPath, "add", "sib6.txt")
  gitCmd(workPath, "commit", "-m", "sib6")
  const sib6Commit = gitCmd(workPath, "rev-parse", "HEAD")
  gitCmd(workPath, "push", "origin", "ichor/q124-6-sib6")

  // Quest branch initially WITHOUT savedCommit (for negative test), then WITH savedCommit merged
  gitCmd(workPath, "checkout", "-b", "ichor/q124", qBaseCommit)
  gitCmd(workPath, "merge", "--no-ff", "-m", "merge sib5", "ichor/q124-5-sib5")
  gitCmd(workPath, "merge", "--no-ff", "-m", "merge sib6", "ichor/q124-6-sib6")
  const tipWithoutSaved = gitCmd(workPath, "rev-parse", "HEAD")
  gitCmd(workPath, "push", "origin", "ichor/q124")

  // Clone into $HOME/ichor/git/demo so gitRead runs locally with no network.
  const projectClone = join(cloneRoot, "demo")
  gitCmd(cloneRoot, "clone", originPath, projectClone)

  const p = save("project", {
    id: "demo",
    name: "Demo",
    url: originPath,
    branch: "main",
    rule: "any",
    servers: ["local"],
    members: [memberUser.id],
    push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model },
  }) as Project

  // Local own server (ssh: null executes bash directly in HOME)
  save("server", {
    id: "local",
    ssh: null,
    on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 },
  })
  // Additional own server for workerSlot tests (mocked t3)
  save("server", {
    id: "delta",
    ssh: "delta.invalid",
    on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 },
  })

  const made = Date.now() - 100_000, joined = made - 10, asleep = made + 1_000
  const rental = save("server", {
    id: "a37-123456",
    ssh: null,
    on: false,
    agent: { joined, connected: false },
    rented: { project: p.id, instance: "orig-instance", made, state: "asleep", idle_since: asleep },
  })
  const rentalOrigin = originOf(rental, p)

  const buildSiblingFixture = (opts: { qId?: string; qN?: number; workerRepairsCount: number; branchRetry?: number; firstProved?: string }) => {
    const qId = opts.qId ?? "q124"
    const qN = opts.qN ?? 124
    const ownerBranch = `ichor/q${qN}-2-abcde`
    const sib5Branch = `ichor/q${qN}-5-sib5`
    const sib6Branch = `ichor/q${qN}-6-sib6`
    const first: KeptTask = {
      id: `${qId}-2`, n: 2, quest: qId, state: "done", role: "builder", tries: 1,
      title: "Builder", brief: "Builder", after: [], commit: savedCommit, proved: opts.firstProved ?? savedCommit,
      run: { server: rental.id, branch: ownerBranch, thread: `mcp:t-${qId}`, link: "", started: made + 10, ended: made + 15, model },
    }
    const owner: KeptTask = {
      id: `${qId}-3`, n: 3, quest: qId, state: "done", role: "repair", tries: 1,
      title: "Owner repair", brief: "Owner repair", after: [], commit: savedCommit, proved: savedCommit,
      run: { server: rental.id, branch: ownerBranch, thread: `mcp:t-${qId}`, link: "", started: made + 30, ended: made + 35, model, seenCount: 1, seen: "original proof" },
    }
    const sib5: KeptTask = {
      id: `${qId}-5`, n: 5, quest: qId, state: "done", role: "repair", tries: 1,
      title: "Sibling 5", brief: "Sibling 5", after: [], commit: sib5Commit, proved: sib5Commit, base: qBaseCommit,
      run: { server: "local", branch: sib5Branch, thread: `mcp:t5-${qId}`, link: "", started: made + 50, ended: made + 55, model },
    }
    const sib6: KeptTask = {
      id: `${qId}-6`, n: 6, quest: qId, state: "done", role: "repair", tries: 1,
      title: "Sibling 6", brief: "Sibling 6", after: [], commit: sib6Commit, proved: sib6Commit, base: qBaseCommit,
      run: { server: "local", branch: sib6Branch, thread: `mcp:t6-${qId}`, link: "", started: made + 60, ended: made + 65, model },
    }
    const q: Kept = save("quest", {
      id: qId, n: qN, project: p.id, title: "Fix login", goal: "Keep saved work", state: "working",
      round: 2, starts: 2, at: made, began: made, commit: qBaseCommit,
      agents: [
        { ...first.run!, role: "builder", state: "done", n: first.n },
        { ...sib5.run!, role: "builder", state: "done", n: sib5.n },
        { ...sib6.run!, role: "builder", state: "done", n: sib6.n },
      ],
      events: [
        { at: made, what: "posted" },
        { at: made + 1, what: "began" },
        { at: made + 10, what: "begun", n: 2, server: rental.id, model },
      ],
    } as Kept) as Kept
    for (const part of [first, owner, sib5, sib6]) save("task", part)
    const parts = [owner, sib5, sib6]
    const offered = made + 40
    const copy = { thread: owner.run!.thread, server: rental.id, branch: owner.run!.branch!, commit: savedCommit, made, asleep }
    const turns = parts.map(x => [x.id, x.n, x.role, x.commit, x.base, x.run!.thread, x.run!.server, x.run!.branch,
      x.run!.started, x.run!.ended, model, x.run!.seenCount, x.run!.seen])
    const stamp = createHash("sha256").update(JSON.stringify([rentalOrigin, q.id, q.n, q.starts, qBaseCommit, tipWithoutSaved,
      `${qId}-7`, 7, offered, asleep, first.n, first.run!.started, first.run!.ended, model, turns])).digest("hex")
    const t: KeptTask = {
      id: `${qId}-7`, n: 7, role: "repair", state: "waiting", quest: qId, tries: 0,
      title: "Merge repair", brief: "Keep completed work", after: [5, 6],
      ...(opts.branchRetry !== undefined && { branchRetry: opts.branchRetry }),
      parked: { thread: copy.thread, from: rental.id, branch: copy.branch, unsentRepair: true, siblingMerge: { copy, offered, stamp, tip: tipWithoutSaved, owner: owner.id } },
    }
    if (opts.workerRepairsCount > 0) t.workerRepairs = { key: attemptKey(q, t), count: opts.workerRepairsCount }
    save("task", t)
    return { q, t, first, owner, sib5, sib6 }
  }

  // =========================================================================
  // (a) Pre-lookup validation & SendCancelled backoff/escalation
  // =========================================================================
  let findCalls = 0
  const findSpy = spyOn(t3, "findWorkerStart").mockImplementation(async () => { findCalls++; return null })
  const readySpy = spyOn(t3, "ready").mockImplementation(async () => {})
  const wakeSpy = spyOn(questsMod, "wakeTask").mockImplementation(() => {})

  // Remove rental so precheckSiblingStart exercises the retired branch.
  remove("server", rental.id)

  // Case a1: structural failure via branchRetry = 1 fails in beforeLookup before findWorkerStart / workerStart write
  {
    const fx = buildSiblingFixture({ qId: "qpre1", qN: 201, workerRepairsCount: 0, branchRetry: 1 })
    const branch = `ichor/q201-7-${hash("2 ").slice(0, 5)}`
    const read = () => get("task", fx.t.id) as KeptTask
    const sub = workerSlot(p, fx.q, read()).submission(
      { server: "delta", model, branch, base: `origin/${branch}-parked`, title: fx.t.title, had: 0 },
      () => true,
    )
    findCalls = 0
    await assert.rejects(
      () => t3.start(get("server", "delta")!, p, {
        questId: fx.q.id, title: fx.t.title, message: "msg", model, base: `origin/${branch}-parked`, branch,
        guard: sub.guard, beforeLookup: sub.beforeLookup, beforeSubmit: sub.beforeSubmit,
      }),
      e => e instanceof t3.SendCancelled,
    )
    assert.equal(findCalls, 0, "beforeLookup failure must not call findWorkerStart")
    assert.equal(read().workerStart, undefined, "beforeLookup failure must not persist workerStart")
    assert.equal(read().workerRepairs?.count ?? 0, 0, "beforeLookup failure must leave workerRepairs at 0")
  }

  // Case a2: structural failure via mutated first.proved fails in beforeLookup before findWorkerStart / workerStart write
  {
    const fx = buildSiblingFixture({ qId: "qpre2", qN: 202, workerRepairsCount: 0, firstProved: "f".repeat(64) })
    const branch = `ichor/q202-7-${hash("2 ").slice(0, 5)}`
    const read = () => get("task", fx.t.id) as KeptTask
    const sub = workerSlot(p, fx.q, read()).submission(
      { server: "delta", model, branch, base: `origin/${branch}-parked`, title: fx.t.title, had: 0 },
      () => true,
    )
    findCalls = 0
    await assert.rejects(
      () => t3.start(get("server", "delta")!, p, {
        questId: fx.q.id, title: fx.t.title, message: "msg", model, base: `origin/${branch}-parked`, branch,
        guard: sub.guard, beforeLookup: sub.beforeLookup, beforeSubmit: sub.beforeSubmit,
      }),
      e => e instanceof t3.SendCancelled,
    )
    assert.equal(findCalls, 0, "mutated first.proved must fail before findWorkerStart")
    assert.equal(read().workerStart, undefined, "mutated first.proved must not persist workerStart")
    assert.equal(read().workerRepairs?.count ?? 0, 0, "mutated first.proved must leave workerRepairs at 0")
  }

  // Case a3: Repeated SendCancelled backoff & escalation
  {
    const key = "backoff-test-key"
    clearLaunchBackoff(key)
    const t0 = 1_000_000
    assert.equal(activeLaunchBackoff(key, t0), undefined)

    const w1 = recordLaunchCancel(key, "bad state", t0)
    assert.equal(w1.cause, "room")
    assert.equal(activeLaunchBackoff(key, t0), undefined, "attempt 1 must remain immediate")

    const w2 = recordLaunchCancel(key, "bad state", t0)
    assert.equal(w2.cause, "room")
    assert.equal(activeLaunchBackoff(key, t0), undefined, "attempt 2 must remain immediate")

    const w3 = recordLaunchCancel(key, "bad state", t0)
    assert.equal(w3.cause, "room")
    const back3 = activeLaunchBackoff(key, t0 + 100)
    assert.equal(back3?.cause, "room", "attempt 3 must apply backoff")
    assert.equal(activeLaunchBackoff(key, t0 + 2_500), undefined, "attempt 3 backoff expires after 2s")

    for (let i = 4; i < LAUNCH_CANCEL_LIMIT; i++) {
      const wi = recordLaunchCancel(key, "bad state", t0)
      assert.equal(wi.cause, "room")
      assert.equal(isLaunchEscalated(key), false)
    }

    const wFinal = recordLaunchCancel(key, "bad state", t0)
    assert.equal(wFinal.cause, "owner")
    assert.equal(wFinal.owner, true)
    assert.match(wFinal.wait, /^Automatic recovery stopped after repeated launch checks\./)
    assert.equal(isLaunchEscalated(key), true)
    assert.equal(activeLaunchBackoff(key, t0 + 86_400_000)?.owner, true, "escalation persists until cleared")

    clearLaunchBackoff(key)
    assert.equal(isLaunchEscalated(key), false)
    assert.equal(activeLaunchBackoff(key, t0), undefined)
  }

  // Case a4: Non-SendCancelled pre-submit failure after confirm() (TranscriptUnavailable) records siblingCancelled via cancel(true)
  {
    const fx2 = buildSiblingFixture({ qId: "qpre3", qN: 203, workerRepairsCount: 0 })
    const branch2 = `ichor/q203-7-${hash("2 ").slice(0, 5)}`
    const read2 = () => get("task", fx2.t.id) as KeptTask
    let recordedToken: string | undefined
    let threwTranscript = false
    const histSpy = spyOn(history, "verifyRetiredSibling").mockImplementation(async () => ({
      ok: true as const,
      origin: rentalOrigin,
      current: () => true,
    }))
    const refs = [
      `${tipWithoutSaved}\trefs/heads/ichor/q203`,
      `${savedCommit}\trefs/heads/${fx2.owner.run!.branch}`,
      `${sib5Commit}\trefs/heads/${fx2.sib5.run!.branch}`,
      `${sib6Commit}\trefs/heads/${fx2.sib6.run!.branch}`,
      `${savedCommit}\trefs/ichor/parked/mcp-t-qpre3`,
      `${savedCommit}\trefs/heads/${branch2}-parked`,
    ]
    const gitSpy = spyOn(gitMod, "gitRead").mockImplementation(async () => ({
      ready: true, ok: true, out: refs.join("\n"), err: "",
    }))
    const startSpyReal = spyOn(t3, "start").mockImplementation(async (_s, _p, x) => {
      await x.beforeLookup?.()
      await x.beforeSubmit?.()
      throw new Error("Should not reach transport after pre-submit TranscriptUnavailable")
    })
    const origTakes = serversMod.takes
    const takesSpy = spyOn(serversMod, "takes").mockImplementation((proj, srv) => {
      const taskNow = read2()
      if (!threwTranscript && taskNow.workerStart?.phase === "submit") {
        recordedToken = taskNow.workerStart.token
        threwTranscript = true
        throw new TranscriptUnavailable()
      }
      return origTakes(proj, srv)
    })
    const resAgent = await agent(p, "party", fx2.q.id, {
      title: fx2.t.title,
      branch: branch2,
      base: `origin/${branch2}-parked`,
      model,
      message: () => "go",
      task: read2(),
      n: fx2.t.n,
      prepare: async () => `origin/${branch2}-parked`,
      onIntent: () => {},
    }).catch(e => e)
    takesSpy.mockRestore()
    startSpyReal.mockRestore()
    gitSpy.mockRestore()
    histSpy.mockRestore()
    assert.ok(resAgent && "wait" in resAgent && /transcript/i.test(resAgent.wait), `expected transcript wait, got: ${JSON.stringify(resAgent)}`)
    assert.equal(threwTranscript, true, "TranscriptUnavailable must fire after confirm() persisted phase='submit'")
    assert.ok(recordedToken, "confirm() must have persisted a submit intent token before failure")
    assert.equal(read2().siblingCancelled, recordedToken, "non-SendCancelled pre-submit failure must record siblingCancelled via cancel(true)")
    assert.equal(read2().workerStart, undefined, "workerStart must be cleared atomically with siblingCancelled")
  }

  findSpy.mockRestore()
  readySpy.mockRestore()

  // =========================================================================
  // (b) Owner recovery retry on a working quest (real bare Git repo + origin clone)
  // =========================================================================
  // Remove mock remote server so gitRead runs against the local own server (ssh: null) and real temporary bare repo.
  remove("server", "delta")
  const q124 = buildSiblingFixture({ qId: "q124", qN: 124, workerRepairsCount: 3 })
  const normalTask = save("task", {
    id: "q124-9", n: 9, role: "builder", state: "waiting", quest: q124.q.id, tries: 0,
    title: "Normal task", brief: "Normal", after: [],
  } as KeptTask) as KeptTask

  // Owner projection includes recoveryHold; normal task & member projection omit it.
  const ownerTaskView = forOwner("task", get("task", q124.t.id)!)
  assert.ok(ownerTaskView.recoveryHold, "forOwner must project recoveryHold for held siblingMerge task")
  assert.equal(ownerTaskView.recoveryHold!.kind, "siblingMerge")
  assert.equal(ownerTaskView.recoveryHold!.attempts, 3)
  assert.equal(ownerTaskView.recoveryHold!.zeroStart, true)
  assert.equal(ownerTaskView.recoveryHold!.hasReceipt, true)
  assert.equal(forOwner("task", normalTask).recoveryHold, undefined, "normal tasks must omit recoveryHold")
  const memberTaskView = member(seen(memberMe), "task", get("task", q124.t.id)!) as Task | undefined
  assert.ok(memberTaskView, "member should still see the task")
  assert.equal(memberTaskView!.recoveryHold, undefined, "member projection must omit recoveryHold")

  // Non-owner is rejected on quest.retryPreview and orders.quest({ what: "again" })
  assert.throws(
    () => questOrders["quest.retryPreview"]({ id: q124.q.id, what: "again", ticket: "tk1" }, memberMe),
    /There is no such quest\.|This quest has changed\.|only|allowed|owner/i,
  )
  assert.throws(
    () => questOrders.quest({ id: q124.q.id, what: "again" }, memberMe),
    /There is no such quest\.|This quest has changed\.|only|allowed|owner/i,
  )

  // Unconfirmed WS orders.quest({ what: "again" }) is rejected on working quest
  assert.throws(
    () => questOrders.quest({ id: q124.q.id, what: "again" }, ownerMe),
  )

  // Stale confirmation is rejected
  assert.throws(
    () => questOrders.quest({ id: q124.q.id, what: "again", confirmation: "0".repeat(64) }, ownerMe),
    /changed/i,
  )

  // Open question on parked.thread or providerRecovery.thread rejects / hides recovery retry
  {
    const qWithOpenQ = save("quest", {
      ...get("quest", q124.q.id)!,
      questions: [{
        id: "openq1", n: 1, who: "task", task: 3, server: "local", thread: q124.t.parked!.thread,
        kind: "asked", about: "other", state: "open", at: Date.now(), parts: [{ text: "Need input?", choices: [] }],
      }],
    } as Kept) as Kept
    assert.throws(
      () => questOrders["quest.retryPreview"]({ id: qWithOpenQ.id, what: "again", ticket: "tk2" }, ownerMe),
    )
    const blockedRes = await recoverHeldTasks(p, qWithOpenQ, { by: ownerMe.id })
    assert.equal(blockedRes.ok, false)
    // Also test open question on providerRecovery.thread
    save("task", {
      ...get("task", q124.t.id)!,
      providerRecovery: { attempts: 0, phase: "waiting", why: "", thread: "mcp:pr-thread", started: made },
    } as KeptTask)
    const qWithPrQ = save("quest", {
      ...get("quest", q124.q.id)!,
      questions: [{
        id: "openq2", n: 2, who: "task", task: 7, server: "local", thread: "mcp:pr-thread",
        kind: "asked", about: "other", state: "open", at: Date.now(), parts: [{ text: "Wait?", choices: [] }],
      }],
    } as Kept) as Kept
    const blockedPr = await recoverHeldTasks(p, qWithPrQ, { by: ownerMe.id })
    assert.equal(blockedPr.ok, false)
    // Restore clean q124 quest & task
    save("task", { ...get("task", q124.t.id)!, providerRecovery: undefined } as KeptTask)
    save("quest", { ...get("quest", q124.q.id)!, questions: undefined } as Kept)
  }

  // Negative Git test: savedCommit is NOT an ancestor of origin/ichor/q124 -> clean failure, zero mutation
  {
    const taskBefore = get("task", q124.t.id) as KeptTask
    const questBefore = get("quest", q124.q.id) as Kept
    const negRes = await recoverHeldTasks(p, questBefore, { by: ownerMe.id })
    assert.equal(negRes.ok, false)
    if (!negRes.ok) assert.match(negRes.why, /not an ancestor/i)
    assert.equal(get("task", q124.t.id), taskBefore, "failed Git check must not mutate task")
    assert.equal(get("quest", q124.q.id), questBefore, "failed Git check must not mutate quest")
  }

  // Merge savedCommit into origin/ichor/q124 and fetch into the local clone
  gitCmd(workPath, "checkout", "ichor/q124")
  gitCmd(workPath, "merge", "--no-ff", "-m", "merge saved builder commit", "ichor/q124-2-abcde")
  const tipWithSaved = gitCmd(workPath, "rev-parse", "HEAD")
  gitCmd(workPath, "push", "origin", "ichor/q124")
  gitCmd(projectClone, "fetch", "origin")

  const refsBefore = gitCmd(originPath, "for-each-ref", "--format=%(objectname) %(refname)")
  const sib5Before = get("task", q124.sib5.id)
  const sib6Before = get("task", q124.sib6.id)
  const ownerBefore = get("task", q124.owner.id)
  const normalBefore = get("task", normalTask.id)
  const origStamp = q124.t.parked!.siblingMerge!.stamp

  // Preview + confirmed orders.quest({ id, what: "again", confirmation }) succeeds
  const previewOut = questOrders["quest.retryPreview"]({ id: q124.q.id, what: "again", ticket: "tk-ok" }, ownerMe) as {
    retryPreview: { ticket: string; output: string }
  }
  const preview = JSON.parse(previewOut.retryPreview.output) as { confirmation: string; kept: string[]; repeat: string[]; protected: string[] }
  assert.ok(preview.confirmation)
  assert.ok(preview.kept.some(x => x.includes("Task 7")))
  assert.ok(preview.protected.some(x => x.includes("Task 9")))

  wakeSpy.mockClear()
  await questOrders.quest({ id: q124.q.id, what: "again", confirmation: preview.confirmation }, ownerMe)

  const recovered = get("task", q124.t.id) as KeptTask
  const questAfter = get("quest", q124.q.id) as Kept
  assert.equal(recovered.branchRetry, 1, "siblingMerge recovery must bump branchRetry to 1")
  assert.equal(questAfter.starts, 2, "q.starts must stay unchanged")
  assert.equal(recovered.parked, undefined, "parked must be cleared for siblingMerge recovery")
  assert.equal(recovered.workerRepairs, undefined, "workerRepairs must be cleared")
  assert.equal(recovered.siblingCancelled, undefined, "siblingCancelled must be cleared")
  assert.equal(recovered.recoveryHistory?.length, 1, "prior state must be archived in recoveryHistory")
  assert.equal(recovered.recoveryHistory![0]!.verifiedTip, tipWithSaved, "recoveryHistory must record verifiedTip")
  assert.equal(recovered.recoveryHistory![0]!.parked?.siblingMerge?.stamp, origStamp, "archived receipt must keep original stamp")
  assert.equal(get("task", q124.sib5.id), sib5Before, "sibling 5 must stay untouched")
  assert.equal(get("task", q124.sib6.id), sib6Before, "sibling 6 must stay untouched")
  assert.equal(get("task", q124.owner.id), ownerBefore, "owner repair must stay untouched")
  assert.equal(get("task", normalTask.id), normalBefore, "unrelated task must stay untouched")
  assert.equal(gitCmd(originPath, "for-each-ref", "--format=%(objectname) %(refname)"), refsBefore, "all Git refs/branches must be preserved")
  assert.equal(wakeSpy.mock.calls.length, 1, "wakeTask must be called once for the recovered task")
  assert.deepEqual(wakeSpy.mock.calls[0], [q124.q.id, q124.t.id])

  // Non-siblingMerge held task with parked + failedRepair + exhausted providerRecovery (attempts: 3, phase: "blocked")
  {
    const failedRepair = {
      seal: "a".repeat(64),
      starts: 1,
      brief: "b".repeat(64),
      identity: "c".repeat(64),
      rental: "d".repeat(64),
      runId: "r-fr:ordinal:2",
      answer: "e".repeat(64),
      reason: "f".repeat(64),
      author: made,
      authorEnd: made + 5,
      saved: savedCommit,
      checkout: "1".repeat(64),
      history: "2".repeat(64),
    }
    const qFr = save("quest", {
      id: "q300", n: 300, project: p.id, title: "Failed repair hold", goal: "Keep failedRepair", state: "working",
      round: 1, starts: 1, at: made, began: made, commit: qBaseCommit,
    } as Kept) as Kept
    const tFr = save("task", {
      id: "q300-4", n: 4, role: "repair", state: "waiting", quest: qFr.id, tries: 1, branchRetry: 2,
      title: "Parked repair", brief: "Repair", after: [],
      parked: { thread: "mcp:fr-thread", branch: "ichor/q300-4-abcde", from: "a37-old", snapshot: savedCommit },
      failedRepair,
      providerRecovery: { attempts: 3, phase: "blocked", why: "Automatic recovery stopped after three attempts. Saved work could not be verified.", thread: "mcp:fr-thread", started: made + 10 },
    } as KeptTask) as KeptTask
    const hold = taskRecoveryHold(qFr, tFr)
    assert.ok(hold, "exhausted providerRecovery task must report a recovery hold")
    const cw = currentWait(p, qFr)
    assert.equal(cw?.cause, "owner", "currentWait must return cause owner")
    assert.equal(cw?.owner, true, "currentWait must return owner: true")

    const frPreviewOut = questOrders["quest.retryPreview"]({ id: qFr.id, what: "again", ticket: "tk-fr" }, ownerMe) as {
      retryPreview: { output: string }
    }
    const frPreview = JSON.parse(frPreviewOut.retryPreview.output) as { confirmation: string }
    wakeSpy.mockClear()
    await questOrders.quest({ id: qFr.id, what: "again", confirmation: frPreview.confirmation }, ownerMe)

    const frAfter = get("task", tFr.id) as KeptTask
    assert.deepEqual(frAfter.parked, tFr.parked, "non-siblingMerge recovery must preserve parked")
    assert.deepEqual(frAfter.failedRepair, failedRepair, "non-siblingMerge recovery must preserve sealed failedRepair")
    assert.equal(frAfter.branchRetry, 2, "non-siblingMerge recovery must preserve branchRetry for sealed failedRepair")
    assert.equal(frAfter.providerRecovery?.attempts, 0, "providerRecovery attempts must reset to 0")
    assert.equal(frAfter.providerRecovery?.phase, "waiting", "providerRecovery phase must reset to waiting")
    assert.equal(frAfter.providerRecovery?.why, "", "providerRecovery why must clear")
    assert.equal(frAfter.recoveryHistory?.length, 1, "non-siblingMerge recovery must archive recoveryHistory")
    assert.equal(wakeSpy.mock.calls.length, 1)
  }

  // (b1) Sealed failedRepair WITH providerRecovery.failedRepair resets attempts to 1 (not 0)
  {
    const failedRepair = {
      seal: "a".repeat(64),
      starts: 1,
      brief: "b".repeat(64),
      identity: "c".repeat(64),
      rental: "d".repeat(64),
      runId: "r-fr2:ordinal:2",
      answer: "e".repeat(64),
      reason: "f".repeat(64),
      author: made,
      authorEnd: made + 5,
      saved: savedCommit,
      checkout: "1".repeat(64),
      history: "2".repeat(64),
    }
    const qFr2 = save("quest", {
      id: "q301", n: 301, project: p.id, title: "Sealed failedRepair claim", goal: "Keep claim valid", state: "working",
      round: 1, starts: 1, at: made, began: made, commit: qBaseCommit,
    } as Kept) as Kept
    const tFr2 = save("task", {
      id: "q301-4", n: 4, role: "repair", state: "waiting", quest: qFr2.id, tries: 1, branchRetry: 2,
      title: "Claimed repair", brief: "Repair", after: [],
      parked: { thread: "mcp:fr2-thread", branch: "ichor/q301-4-abcde", from: "a37-old", snapshot: savedCommit },
      failedRepair,
      providerRecovery: {
        attempts: 3,
        phase: "blocked",
        why: "Automatic recovery stopped after three attempts. Saved work could not be verified.",
        thread: "mcp:fr2-thread",
        started: made + 10,
        token: "tok-fr2",
        saved: savedCommit,
        runId: "r-fr2:ordinal:2",
        failedRepair: "a".repeat(64),
      } as KeptTask["providerRecovery"],
    } as KeptTask) as KeptTask
    const res = await recoverHeldTasks(p, qFr2, { by: ownerMe.id })
    assert.equal(res.ok, true)
    const afterFr2 = get("task", tFr2.id) as KeptTask
    assert.equal(afterFr2.providerRecovery?.attempts, 1, "sealed providerRecovery.failedRepair must reset attempts to 1")
    assert.equal(afterFr2.providerRecovery?.phase, "waiting")
    assert.equal(afterFr2.providerRecovery?.why, "")
    assert.equal((afterFr2.providerRecovery as { failedRepair?: string } | undefined)?.failedRepair, "a".repeat(64))
    assert.equal(afterFr2.workerRepairs, undefined)
  }

  // (b2) providerRecovery.stop = "unconfirmed" is omitted from ownerRecoveryTasks & forOwner().recoveryHold
  {
    const qStop = save("quest", {
      id: "q302", n: 302, project: p.id, title: "Unconfirmed stop", goal: "Block retry", state: "working",
      round: 1, starts: 1, at: made, began: made, commit: qBaseCommit,
    } as Kept) as Kept
    const tStop = save("task", {
      id: "q302-4", n: 4, role: "repair", state: "waiting", quest: qStop.id, tries: 1,
      title: "Stopped repair", brief: "Repair", after: [],
      providerRecovery: {
        attempts: 3,
        phase: "blocked",
        stop: "unconfirmed",
        why: "Automatic recovery stopped after three attempts. Saved work could not be verified.",
        thread: "mcp:stop-thread",
        started: made + 10,
      },
    } as KeptTask) as KeptTask
    assert.deepEqual(ownerRecoveryTasks(qStop, [tStop]), [], "unconfirmed stop must be excluded from ownerRecoveryTasks")
    assert.equal(forOwner("task", tStop).recoveryHold, undefined, "unconfirmed stop must omit recoveryHold")
    const stopRes = await recoverHeldTasks(p, qStop, { by: ownerMe.id })
    assert.equal(stopRes.ok, false, "recoverHeldTasks must reject unconfirmed stop")
  }

  // (b3) hold.kind !== "siblingMerge" with t.parked?.siblingMerge present does NOT wipe parked
  {
    const qKeep = save("quest", {
      id: "q303", n: 303, project: p.id, title: "Non-siblingMerge hold", goal: "Preserve parked", state: "working",
      round: 1, starts: 1, at: made, began: made, commit: qBaseCommit,
    } as Kept) as Kept
    const copy = { thread: "mcp:k-thread", server: "a37-old", branch: "ichor/q303-2-abcde", commit: savedCommit, made, asleep }
    const parked = {
      thread: copy.thread,
      from: "a37-old",
      branch: copy.branch,
      unsentRepair: true as const,
      siblingMerge: { copy, offered: made + 10, stamp: "c".repeat(64), tip: tipWithoutSaved, owner: "q303-3" },
    }
    const tKeep = save("task", {
      id: "q303-4", n: 4, role: "repair", state: "waiting", quest: qKeep.id, tries: 1,
      title: "Tried repair", brief: "Repair", after: [],
      parked,
      workerRepairs: { key: "", count: 3 },
    } as KeptTask) as KeptTask
    // Fix workerRepairs key to match attemptKey(qKeep, tKeep)
    const tKeepKeyed = save("task", {
      ...tKeep,
      workerRepairs: { key: attemptKey(qKeep, tKeep), count: 3 },
    } as KeptTask) as KeptTask
    assert.equal(taskRecoveryHold(qKeep, tKeepKeyed)?.kind, "parked", "tries > 0 must classify hold as 'parked', not 'siblingMerge'")
    const keepRes = await recoverHeldTasks(p, qKeep, { by: ownerMe.id })
    assert.equal(keepRes.ok, true)
    const keepAfter = get("task", tKeep.id) as KeptTask
    assert.deepEqual(keepAfter.parked, parked, "non-siblingMerge recovery must NOT wipe parked even when parked.siblingMerge is present")
    assert.equal(keepAfter.recoveryHistory?.length, 1)
  }

  // (b4) Concurrent recoverHeldTasks call rejects with "already running"
  {
    const fxConc = buildSiblingFixture({ qId: "q304", qN: 304, workerRepairsCount: 3 })
    let releaseGit!: () => void
    const gitGate = new Promise<void>(resolve => { releaseGit = resolve })
    const gitSpyConc = spyOn(gitMod, "gitRead").mockImplementation(async () => {
      await gitGate
      return { ready: true, ok: true, out: `@ok ${tipWithSaved}\n`, err: "" }
    })
    const first = recoverHeldTasks(p, fxConc.q, { by: ownerMe.id })
    const second = await recoverHeldTasks(p, fxConc.q, { by: ownerMe.id })
    assert.equal(second.ok, false)
    if (!second.ok) assert.match(second.why, /already running/i)
    releaseGit()
    const firstRes = await first
    gitSpyConc.mockRestore()
    assert.equal(firstRes.ok, true)
  }

  // (b5) SendCancelled on a paused quest or Leader does NOT record a launchBackoff entry
  {
    const qPaused = save("quest", {
      id: "q305", n: 305, project: p.id, title: "Paused quest", goal: "No backoff", state: "paused", before: "working",
      round: 1, starts: 1, at: made, began: made,
    } as Kept) as Kept
    const tPaused = save("task", {
      id: "q305-1", n: 1, role: "builder", state: "waiting", quest: qPaused.id, tries: 0,
      title: "Paused task", brief: "Task", after: [],
    } as KeptTask) as KeptTask
    const qLeader = save("quest", {
      id: "q306", n: 306, project: p.id, title: "Leader planning", goal: "No backoff", state: "planning",
      round: 1, starts: 1, at: made, began: made,
    } as Kept) as Kept
    save("server", {
      id: "delta",
      ssh: "delta.invalid",
      on: true,
      load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 },
    })
    const startCancelSpy = spyOn(t3, "start").mockImplementation(async () => {
      throw new t3.SendCancelled("cancelled before send")
    })
    const pausedKey = attemptKey(qPaused, tPaused)
    const leaderKey = attemptKey(qLeader)
    clearLaunchBackoff(pausedKey)
    clearLaunchBackoff(leaderKey)

    const origEligible = serversMod.claimWorker
    const claimSpy = spyOn(serversMod, "claimWorker").mockImplementation(() => ({
      server: get("server", "delta")!,
      release: () => {},
    }))
    // Test paused quest task (placeAgent checks eligibleBuilder, so test leader + paused-during-start directly)
    const leaderRes = await agent(p, "leader", qLeader.id, {
      title: "Plan Q306",
      branch: "ichor/q306-plan",
      base: "origin/main",
      model,
      message: () => "plan",
    })
    assert.ok("wait" in leaderRes)
    assert.equal(launchBackoffState(leaderKey), undefined, "SendCancelled for Leader must not record launchBackoff")

    // Test task paused between agent() entry and SendCancelled catch
    const qPauseRace = save("quest", {
      id: "q307", n: 307, project: p.id, title: "Pause race", goal: "No backoff", state: "working",
      round: 1, starts: 1, at: made, began: made,
    } as Kept) as Kept
    const tPauseRace = save("task", {
      id: "q307-1", n: 1, role: "builder", state: "waiting", quest: qPauseRace.id, tries: 0,
      title: "Race task", brief: "Task", after: [],
    } as KeptTask) as KeptTask
    const raceKey = attemptKey(qPauseRace, tPauseRace)
    clearLaunchBackoff(raceKey)
    startCancelSpy.mockImplementationOnce(async () => {
      save("quest", { ...get("quest", qPauseRace.id)!, state: "paused", before: "working" } as Kept)
      throw new t3.SendCancelled("paused mid-launch")
    })
    const raceRes = await agent(p, "party", qPauseRace.id, {
      title: "Build Q307",
      branch: "ichor/q307-1",
      base: "origin/main",
      model,
      task: tPauseRace,
      n: tPauseRace.n,
      message: () => "build",
    })
    assert.ok("wait" in raceRes)
    assert.equal(launchBackoffState(raceKey), undefined, "SendCancelled on paused quest must not record launchBackoff")

    claimSpy.mockRestore()
    startCancelSpy.mockRestore()
    void origEligible
    remove("server", "delta")
  }

  // (b6) currentWait() returns owner: true for pickupHold and escalated activeLaunchBackoff
  {
    const qPickup = save("quest", {
      id: "q308", n: 308, project: p.id, title: "Pickup hold wait", goal: "Owner wait", state: "working",
      round: 1, starts: 1, at: made, began: made, commit: qBaseCommit,
    } as Kept) as Kept
    const tPickup = save("task", {
      id: "q308-1", n: 1, role: "builder", state: "waiting", quest: qPickup.id, tries: 1,
      title: "Parked task", brief: "Task", after: [],
      parked: { thread: "mcp:pk-thread", branch: "ichor/q308-1-abcde", from: "a37-old" },
    } as KeptTask) as KeptTask
    save("task", {
      ...tPickup,
      workerRepairs: { key: attemptKey(qPickup, tPickup), count: 3 },
    } as KeptTask)
    const cwPickup = currentWait(p, qPickup)
    assert.equal(cwPickup?.cause, "owner", "currentWait must return cause 'owner' for pickupHold")
    assert.equal(cwPickup?.owner, true, "currentWait must return owner: true for pickupHold")

    const qEsc = save("quest", {
      id: "q309", n: 309, project: p.id, title: "Escalated launch wait", goal: "Owner wait", state: "working",
      round: 1, starts: 1, at: made, began: made, commit: qBaseCommit,
    } as Kept) as Kept
    const tEsc = save("task", {
      id: "q309-1", n: 1, role: "builder", state: "waiting", quest: qEsc.id, tries: 0,
      title: "Launch task", brief: "Task", after: [],
    } as KeptTask) as KeptTask
    const escKey = attemptKey(qEsc, tEsc)
    clearLaunchBackoff(escKey)
    for (let i = 0; i < LAUNCH_CANCEL_LIMIT; i++) recordLaunchCancel(escKey, "Repeated validation failure.")
    const cwEsc = currentWait(p, qEsc)
    assert.equal(cwEsc?.cause, "owner", "currentWait must return cause 'owner' for escalated launch backoff")
    assert.equal(cwEsc?.owner, true, "currentWait must return owner: true for escalated launch backoff")
    clearLaunchBackoff(escKey)
  }

  wakeSpy.mockRestore()

  // =========================================================================
  // (b7) Unreceipted failed repair on a retired rental (Q103 Task 11 loop)
  // =========================================================================
  {
    const retiredWhy = "Missing the exact failed turn and final clean checkout receipt. Keep the refs and request a read-only ownership review."

    // Build real branches for Q310 in the bare origin repo:
    // - builder branch ichor/q310-4-36gpu with Task 4's commit + Task 11's pushed repair commit
    // - quest branch ichor/q310 initially at qBaseCommit (missing Task 4's commit for negative test)
    gitCmd(workPath, "checkout", "-b", "ichor/q310-4-36gpu", qBaseCommit)
    writeFileSync(join(workPath, "q310-t4.txt"), "task 4 work\n")
    gitCmd(workPath, "add", "q310-t4.txt")
    gitCmd(workPath, "commit", "-m", "q310 task 4")
    const q310BuilderCommit = gitCmd(workPath, "rev-parse", "HEAD")

    writeFileSync(join(workPath, "q310-t11.txt"), "task 11 repair work\n")
    gitCmd(workPath, "add", "q310-t11.txt")
    gitCmd(workPath, "commit", "-m", "q310 task 11 partial repair")
    const q310RepairCommit = gitCmd(workPath, "rev-parse", "HEAD")
    gitCmd(workPath, "push", "origin", "ichor/q310-4-36gpu")

    gitCmd(workPath, "checkout", "-b", "ichor/q310", qBaseCommit)
    gitCmd(workPath, "push", "origin", "ichor/q310")
    gitCmd(projectClone, "fetch", "origin")

    const q310 = save("quest", {
      id: "q310", n: 310, project: p.id, title: "Snooze questions until a time", goal: "Keep Snooze working",
      state: "working", round: 2, starts: 4, at: made, began: made, commit: qBaseCommit,
      events: [
        { at: made, what: "posted" },
        { at: made + 1, what: "began" },
        { at: made + 20, what: "again", n: 11, server: "a37-f83e83", model, cause: "fault", why: "Missing dependency" },
      ],
    } as Kept) as Kept
    const q310Task4 = save("task", {
      id: "q310-4", n: 4, role: "builder", state: "done", quest: q310.id, tries: 1,
      title: "Original builder", brief: "Build", after: [],
      commit: q310BuilderCommit, proved: q310BuilderCommit,
      run: {
        server: "a37-f83e83", thread: "mcp:q310-t4", link: "", model,
        branch: "ichor/q310-4-36gpu", started: made + 5, ended: made + 10,
      },
    } as KeptTask) as KeptTask
    const q310Task11 = save("task", {
      id: "q310-11", n: 11, role: "repair", state: "waiting", quest: q310.id, tries: 0,
      title: "Repair failing proof", brief: "Repair failing proof", after: [],
      together: true, tested: true,
      run: {
        server: "a37-f83e83", thread: "mcp:q310-t4", link: "", model,
        branch: "ichor/q310-4-36gpu", started: made + 15, ended: made + 20, seen: "eh32", seenCount: 2,
      },
      parked: { thread: "mcp:q310-t4", branch: "ichor/q310-4-36gpu" },
      providerRecovery: {
        attempts: 0,
        phase: "blocked",
        why: retiredWhy,
        server: "a37-f83e83",
        branch: "ichor/q310-4-36gpu",
        thread: "mcp:q310-t4",
        started: made + 15,
        token: "tok-q310",
        retryAt: 1, // Expired backoff must not flicker phase to "checking" or rewrite the task.
      },
    } as KeptTask) as KeptTask

    assert.equal(taskRecoveryHold(q310, q310Task11)?.kind, "provider")

    // (1) Expired retryAt on an owner-held providerRecovery must NOT re-enter recoverProvider or mutate the task.
    const beforePoll = get("task", q310Task11.id) as KeptTask
    await taskStep(q310.id, q310Task11.id)
    assert.equal(get("task", q310Task11.id), beforePoll, "expired retryAt on owner-held providerRecovery must not rewrite task")
    const technical310 = taskWaits.get(q310Task11.id)
    assert.ok(/task 11 repair protected\. Missing the exact failed turn/.test(technical310?.wait ?? ""), "missing machine evidence stays recorded")
    assert.ok(!technical310!.owner && technical310!.cause !== "owner", "missing machine evidence never asks the owner")

    // (2) Negative Git check: completed peer Task 4 commit is NOT yet on origin/ichor/q310 -> clean failure, zero mutation.
    const negRetired = await recoverHeldTasks(p, q310, { by: ownerMe.id })
    assert.equal(negRetired.ok, false)
    if (!negRetired.ok) assert.match(negRetired.why, /not an ancestor/i)
    assert.equal(get("task", q310Task11.id), beforePoll, "failed peer commit check must not mutate task")

    // (3) Merge Task 4's commit onto origin/ichor/q310 (leaving Task 11's extra repair commit only on ichor/q310-4-36gpu).
    gitCmd(workPath, "checkout", "ichor/q310")
    gitCmd(workPath, "merge", "--no-ff", "-m", "merge task 4", q310BuilderCommit)
    const q310Tip = gitCmd(workPath, "rev-parse", "HEAD")
    gitCmd(workPath, "push", "origin", "ichor/q310")
    gitCmd(projectClone, "fetch", "origin")

    const q310RefsBefore = gitCmd(originPath, "for-each-ref", "--format=%(objectname) %(refname)")
    const q310PreviewOut = questOrders["quest.retryPreview"]({ id: q310.id, what: "again", ticket: "tk-q310" }, ownerMe) as {
      retryPreview: { output: string }
    }
    const q310Preview = JSON.parse(q310PreviewOut.retryPreview.output) as {
      confirmation: string; kept: string[]; repeat: string[]; protected: string[]
    }
    assert.ok(q310Preview.kept.some(x => x.includes("Task 11")))
    assert.ok(q310Preview.repeat.some(x => x.includes("retired-worker")))

    const wakeSpy310 = spyOn(questsMod, "wakeTask").mockImplementation(() => {})
    await questOrders.quest({ id: q310.id, what: "again", confirmation: q310Preview.confirmation }, ownerMe)
    wakeSpy310.mockRestore()

    const after310 = get("task", q310Task11.id) as KeptTask
    assert.equal(after310.run, undefined, "retired unreceipted run must be detached")
    assert.equal(after310.providerRecovery, undefined, "retired unreceipted providerRecovery must be cleared")
    assert.equal(after310.together, undefined, "together flag must be cleared")
    assert.deepEqual(after310.parked, { thread: "mcp:q310-t4", branch: "ichor/q310-4-36gpu" },
      "remote branch exists so sanitized parked ref must be preserved for pickup")
    assert.equal(after310.branchRetry, 1)
    assert.equal(after310.recoveryHistory?.length, 1)
    assert.equal(after310.recoveryHistory![0]!.verifiedTip, q310Tip)
    assert.equal(after310.recoveryHistory![0]!.run?.server, "a37-f83e83")
    assert.equal(after310.recoveryHistory![0]!.providerRecovery?.why, retiredWhy)
    assert.equal(get("task", q310Task4.id), q310Task4, "completed builder Task 4 must remain untouched")
    assert.equal(get("quest", q310.id)?.starts, 4, "q.starts must stay unchanged")
    assert.equal(gitCmd(originPath, "for-each-ref", "--format=%(objectname) %(refname)"), q310RefsBefore,
      "recoverHeldTasks itself must leave all remote Git refs untouched")
    assert.equal(taskRecoveryHold(get("quest", q310.id) as Kept, after310), undefined,
      "recovered task must no longer be held")

    // (4) End-to-end taskStep after owner recovery: must NOT bounce back to retiredWhy,
    //     and must pick up Task 11's pushed repair commit onto a new -parked branch and dispatch!
    let launched: { base?: string; branch?: string } | undefined
    const readySpy310 = spyOn(t3, "ready").mockImplementation(async () => {})
    const startSpy310 = spyOn(t3, "start").mockImplementation(async (s, _p, x) => {
      await x.beforeLookup?.()
      await x.beforeSubmit?.()
      launched = { base: x.base, branch: x.branch }
      return { server: s.id, thread: "mcp:q310-fresh", link: "", model: x.model, branch: x.branch, started: Date.now() }
    })
    await taskStep(q310.id, q310Task11.id)
    startSpy310.mockRestore()
    readySpy310.mockRestore()

    const running310 = get("task", q310Task11.id) as KeptTask
    assert.equal(running310.state, "running",
      `recovered task must dispatch instead of bouncing back (wait=${taskWaits.get(q310Task11.id)?.wait}, rec=${running310.providerRecovery?.why})`)
    assert.equal(running310.providerRecovery, undefined)
    assert.equal(running310.run?.thread, "mcp:q310-fresh")
    assert.ok(launched?.base?.endsWith("-parked"), `expected pickup base ending in -parked, got ${launched?.base}`)
    // Original branch ref must stay untouched and pickup ref must point to Task 11's pushed repair commit.
    assert.equal(gitCmd(originPath, "rev-parse", "refs/heads/ichor/q310-4-36gpu"), q310RepairCommit)
    assert.equal(gitCmd(originPath, "rev-parse", `refs/heads/${launched!.branch}-parked`), q310RepairCommit)

    // (5) Retired unreceipted run when neither old remote branch nor parked ref exists -> clears parked so pickup does not fail.
    gitCmd(workPath, "checkout", "-b", "ichor/q311", qBaseCommit)
    gitCmd(workPath, "push", "origin", "ichor/q311")
    gitCmd(projectClone, "fetch", "origin")

    const q311 = save("quest", {
      id: "q311", n: 311, project: p.id, title: "Missing old branch", goal: "Start fresh",
      state: "working", round: 1, starts: 2, at: made, began: made, commit: qBaseCommit,
    } as Kept) as Kept
    const q311Task = save("task", {
      id: "q311-5", n: 5, role: "repair", state: "waiting", quest: q311.id, tries: 0,
      title: "Repair without remote branch", brief: "Repair", after: [], together: true,
      run: {
        server: "a37-dead99", thread: "mcp:q311-old", link: "", model,
        branch: "ichor/q311-2-gone", started: made + 10, ended: made + 15, seenCount: 1,
      },
      parked: { thread: "mcp:q311-old", branch: "ichor/q311-2-gone", from: "a37-dead99" },
      providerRecovery: {
        attempts: 0, phase: "blocked", why: retiredWhy,
        server: "a37-dead99", branch: "ichor/q311-2-gone", thread: "mcp:q311-old", started: made + 10,
      },
    } as KeptTask) as KeptTask
    const wakeSpy311 = spyOn(questsMod, "wakeTask").mockImplementation(() => {})
    const res311 = await recoverHeldTasks(p, q311, { by: ownerMe.id })
    wakeSpy311.mockRestore()
    assert.equal(res311.ok, true)
    const after311 = get("task", q311Task.id) as KeptTask
    assert.equal(after311.run, undefined)
    assert.equal(after311.parked, undefined, "absent remote branch must clear parked so fresh worker starts cleanly from quest branch")
    assert.equal(after311.providerRecovery, undefined)
    assert.equal(after311.recoveryHistory?.length, 1)
    assert.equal(after311.recoveryHistory![0]!.parked?.branch, "ichor/q311-2-gone")
  }

  // =========================================================================
  // (c) Status, needs, glance & summary
  // =========================================================================
  const longWhy7 = "Q124 task 7 used all three attempts at automatic recovery (3/3). The detached repair has zero tries, no recorded start and no pending launch. Keep the receipt and branches. Review the launch and cancellation records before any further work. " +
    "Extra context repeated to exceed three hundred characters in body clipping check so we verify the required sentence stays intact."
  const longWhy8 = "Q125 task 8 used all three attempts at automatic recovery (3/3). The detached repair has zero tries, no recorded start and no pending launch. Keep the receipt and branches. Review the launch and cancellation records before any further work."
  const qNeed7: Quest = {
    id: "qneed7", n: 124, project: p.id, title: "Fix login", goal: "Fix login", state: "working",
    round: 2, at: made, why: longWhy7,
    events: [{ at: made, what: "waits", cause: "owner", why: longWhy7 }],
  }
  const qNeed8: Quest = {
    id: "qneed8", n: 125, project: p.id, title: "Fix billing", goal: "Fix billing", state: "working",
    round: 2, at: made + 10, why: longWhy8,
    events: [{ at: made + 10, what: "waits", cause: "owner", why: longWhy8 }],
  }
  assert.equal(ownerWaitKind(qNeed7), "recovery-hold/7")
  assert.equal(ownerWaitKind(qNeed8), "recovery-hold/8")
  assert.notEqual(ownerWaitKind(qNeed7), ownerWaitKind(qNeed8))

  const needs = openNeeds({
    quests: [qNeed7, qNeed8],
    tasks: [],
    messages: [],
    projects: [p],
    users: [ownerUser],
  })
  const n7 = needs.find(n => n.quest === qNeed7.id)
  const n8 = needs.find(n => n.quest === qNeed8.id)
  assert.ok(n7 && n8)
  assert.ok(n7.key.includes("recovery-hold/7"))
  assert.ok(n8.key.includes("recovery-hold/8"))
  assert.ok(n7.body.length <= 300, `need body must be <= 300 chars, got ${n7.body.length}`)
  assert.ok(n7.body.includes("Review the recovery records before retrying this task."),
    `need body must preserve exact review instruction, got: ${n7.body}`)

  const g7 = questGlance(qNeed7, { project: p, tasks: [], now: made + 60_000 })
  assert.equal(g7.state, "Needs you")
  assert.equal(g7.tone, "you")
  assert.ok(g7.you, "questGlance must include you block")
  const againMove = g7.you!.moves.find(m => m.id === "again")
  assert.ok(againMove, "questGlance you moves must include id 'again'")
  assert.equal(againMove!.say, "Review & retry task 7")

  const st7 = say(qNeed7, [], { ask: true, live: false })
  const sum7 = questSummary({ q: qNeed7, tasks: [], glance: g7, status: st7, connected: true })
  assert.ok(!/Waits .* for your decision\./i.test(sum7.blocker),
    `questSummary blocker must not fall back to generic wait text, got: ${sum7.blocker}`)
  assert.match(sum7.blocker, /task 7|automatic recovery/i)

  console.log("Recovery retry, pre-lookup validation, backoff, and UI projections all passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
