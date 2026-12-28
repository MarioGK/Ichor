/**
 * Tests for Fix 9 — Bot-Thread Engine Bugs:
 * (a) takeMain @noop when origin/$MAIN has zero new commits (no false gotMain / tookMain lie)
 * (b) planning.ts malformed-JSON SyntaxError recovery & already-delivered waits recovery
 * (c) after.ts recovery and coalescing for an interrupted code: null head
 */
import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { afterLanding, finishAfter, INTERRUPTED_STALE_MS, type After } from "../../src/after.ts"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-bot-bugs-")
const work = `${home}/work`
const bare = `${home}/origin.git`
const env = {
  PATH: process.env.PATH!,
  HOME: home,
  ICHOR_HOME: `${home}/ichor`,
  ICHOR_TEST: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@localhost",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@localhost",
}

function shGit(...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd: work, env })
  assert.equal(r.exitCode, 0, r.stderr.toString())
  return r.stdout.toString().trim()
}

try {
  process.env.ICHOR_HOME = env.ICHOR_HOME
  process.env.ICHOR_TEST = "1"
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE

  const { save, get, openStore, settled } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const t3 = await import("../../src/t3.ts")
  const { takeMain, TAKE_MAIN_SCRIPT, takeMainNoopWhy } = await import("../../src/engine/part-join.ts")
  const {
    planning,
    jsonFenceSyntaxError,
    jsonErrorPrompt,
    closedWaits,
    closedWaitsPrompt,
  } = await import("../../src/engine/planning.ts")
  const { looks, pauseTiming } = await import("../../src/engine/threads.ts")

  await openStore()

  // --- Setup local bare repo & server ---
  mkdirSync(work, { recursive: true })
  shGit("init", "--bare", "-b", "main", bare)
  shGit("init", "-b", "main")
  shGit("remote", "add", "origin", bare)
  writeFileSync(`${work}/README.md`, "base\n")
  shGit("add", "README.md")
  shGit("commit", "-qm", "base")
  shGit("push", "origin", "main")
  const baseSha = shGit("rev-parse", "HEAD")

  // Create quest branch with its own commit (ahead of origin/main; origin/main has zero new commits).
  shGit("checkout", "-qb", "ichor/q113", baseSha)
  writeFileSync(`${work}/q113.txt`, "quest work\n")
  shGit("add", "q113.txt")
  shGit("commit", "-qm", "q113 work")
  shGit("push", "origin", "ichor/q113")

  const server = save("server", {
    id: "srv-test",
    ssh: null,
    on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 },
  })
  const project: Project = save("project", {
    id: "proj-bot",
    name: "BotBugs",
    url: bare,
    branch: "main",
    rule: "any",
    servers: [server.id],
    push: "alone",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  })

  // Mock byAgent.run to execute git scripts locally inside a fresh clone.
  let lastGitOut = ""
  const origRun = byAgent.run
  const settleSpy = spyOn(t3, "settle").mockResolvedValue({ ok: true, id: "t" } as never)
  const sentPrompts: { thread: string; msg: string }[] = []
  let mockLookText = ""
  let mockLookRunCount = 1
  const sendSpy = spyOn(t3, "send").mockImplementation(async (r, msg) => {
    sentPrompts.push({ thread: r.thread, msg })
  })
  const lookSpy = spyOn(t3, "look").mockImplementation(async (): Promise<import("../../src/t3.ts").Look> => ({
    state: "done",
    text: mockLookText,
    link: "",
    runCount: mockLookRunCount,
  }))
  const repoDir = `${home}/agent-clone`
  mkdirSync(repoDir, { recursive: true })
  shGit("clone", "-q", bare, repoDir)
  byAgent.run = async (_, script, vars) => {
    const wrapped = script.replace(
      "cd \"$dir\" 2>/dev/null ||",
      `cd ${JSON.stringify(repoDir)} 2>/dev/null ||`,
    )
    const runEnv: Record<string, string> = {
      ...env,
      ...vars,
      HOME: home,
    }
    const r = Bun.spawnSync(["bash", "-c", wrapped], { cwd: repoDir, env: runEnv })
    lastGitOut = r.stdout.toString()
    return { ok: r.exitCode === 0, out: lastGitOut, err: r.stderr.toString() }
  }

  try {
    // =========================================================================
    // (a) takeMain: @noop when origin/main has zero new commits
    // =========================================================================
    assert.ok(TAKE_MAIN_SCRIPT.includes("@noop"), "TAKE_MAIN_SCRIPT must emit @noop when origin/$MAIN is an ancestor of HEAD")
    const q113 = save("quest", {
      id: "q-113",
      n: 113,
      project: project.id,
      title: "Bryta Q113",
      goal: "Needs Q102/Q112",
      state: "working",
      round: 1,
      at: Date.now(),
    }) as Kept
    const runNoop = {
      thread: "t-noop",
      link: "",
      server: server.id,
      model: "m",
      branch: "ichor/q113-1",
      started: Date.now(),
      ended: Date.now(),
    }
    const tNoop = save("task", {
      id: "q-113-1",
      quest: q113.id,
      n: 1,
      title: "Task 1",
      brief: "Do work",
      role: "builder",
      after: [],
      state: "running",
      tries: 1,
      run: runNoop,
    }) as KeptTask

    await takeMain(project, q113, tNoop, "Q102 and Q112 changes")
    assert.match(lastGitOut, /^@noop$/m, "takeMain git script must emit @noop when origin/main has zero new commits")
    const afterNoop = get("task", tNoop.id) as KeptTask
    assert.ok(!afterNoop.gotMain, "takeMain @noop must NOT set gotMain: true")
    assert.equal(afterNoop.retryRun, undefined, "takeMain @noop must NOT set retryRun (no prompts.tookMain)")
    assert.equal(afterNoop.retryMerge, undefined, "takeMain @noop must NOT set retryMerge (no prompts.tookMain)")
    assert.equal(afterNoop.state, "stuck", "takeMain @noop must mark task stuck so prerequisite gap is visible")
    assert.equal(afterNoop.why, takeMainNoopWhy("main", "Q102 and Q112 changes"))
    assert.ok(afterNoop.tried?.some(line => line.includes("no new commits beyond the quest branch")))
    console.log("(a.1) takeMain @noop prevented false gotMain/tookMain lie and surfaced prerequisite gap.")

    // (a.2) takeMain: real new commit on origin/main still merges and sets gotMain: true
    shGit("checkout", "-q", "main")
    writeFileSync(`${work}/q102.txt`, "landed Q102\n")
    shGit("add", "q102.txt")
    shGit("commit", "-qm", "land Q102")
    shGit("push", "origin", "main")

    const q113b = save("quest", {
      id: "q-113b",
      n: 114,
      project: project.id,
      title: "Bryta Q114",
      goal: "Gets Q102 from main",
      state: "working",
      round: 1,
      at: Date.now(),
    }) as Kept
    const runReal = {
      thread: "t-real",
      link: "",
      server: server.id,
      model: "m",
      branch: "ichor/q114-1",
      started: Date.now(),
      ended: Date.now(),
    }
    const tReal = save("task", {
      id: "q-113b-1",
      quest: q113b.id,
      n: 1,
      title: "Task 1",
      brief: "Do work",
      role: "builder",
      after: [],
      state: "running",
      tries: 1,
      run: runReal,
    }) as KeptTask

    shGit("checkout", "-qb", "ichor/q114", baseSha)
    writeFileSync(`${work}/q114.txt`, "q114 work\n")
    shGit("add", "q114.txt")
    shGit("commit", "-qm", "q114 work")
    shGit("push", "origin", "ichor/q114")

    await takeMain(project, q113b, tReal, "Q102 changes")
    assert.ok(!/^@noop$/m.test(lastGitOut), "takeMain must NOT emit @noop when origin/main has a new commit")
    const afterReal = get("task", tReal.id) as KeptTask
    assert.equal(afterReal.state, "waiting", "real merge puts task back to waiting to resume")
    assert.equal(afterReal.gotMain, true, "real merge sets gotMain: true")
    assert.equal(afterReal.retryRun, true, "real merge sets retryRun: true")
    assert.deepEqual(afterReal.retryMerge, { files: [], questBranch: "ichor/q114", need: "Q102 changes" })
    console.log("(a.2) takeMain real merge set gotMain: true, retryRun: true, retryMerge.")

    // =========================================================================
    // (b) planning.ts: malformed JSON & already-delivered waits recovery
    // =========================================================================
    // Unit checks: jsonFenceSyntaxError
    assert.equal(jsonFenceSyntaxError("No fence here at all."), undefined)
    assert.equal(jsonFenceSyntaxError('```json\n{"ok": true}\n```'), undefined)
    const trailingComma = 'Here is the plan:\n```json\n{\n  "summary": "bad",\n  "tasks": [{"n": 1,}],\n}\n```'
    const err1 = jsonFenceSyntaxError(trailingComma)
    assert.ok(err1 && err1.length > 0, `expected SyntaxError message for trailing comma, got: ${err1}`)
    assert.ok(jsonErrorPrompt(err1).includes(err1), "jsonErrorPrompt must quote exact JSON.parse error")
    assert.ok(jsonErrorPrompt(err1).includes("```json"))

    const unclosed = '```json\n{"summary": "cut off", "tasks": [{"n": 1'
    const err2 = jsonFenceSyntaxError(unclosed)
    assert.ok(err2 && /end of JSON|Expected/i.test(err2), `expected EOF SyntaxError, got: ${err2}`)

    const twoFences = '```json\n{"example": true}\n```\nNow the plan:\n```json\n{"tasks": [1, 2}\n```'
    const err3 = jsonFenceSyntaxError(twoFences)
    assert.ok(err3 && err3.length > 0, "must inspect the last json fence first")

    // Unit checks: closedWaits
    const questList: Pick<Quest, "n" | "state" | "pushed">[] = [
      { n: 20, state: "delivered" },
      { n: 63, state: "stopped" },
      { n: 69, state: "delivered" },
      { n: 70, state: "stuck", pushed: Date.now() },
      { n: 85, state: "working" },
      { n: 89, state: "planning" },
    ]
    const cw = closedWaits([70, "69", 63, 20, 85, 89, 999, 69, -1], 89, questList)
    assert.deepEqual(cw, [
      { n: 20, status: "delivered" },
      { n: 63, status: "stopped" },
      { n: 69, status: "delivered" },
      { n: 70, status: "pushed" },
    ])
    const cwPrompt = closedWaitsPrompt(cw)
    assert.ok(cwPrompt.includes("quest 20 (delivered)"))
    assert.ok(cwPrompt.includes("quest 63 (stopped)"))
    assert.ok(cwPrompt.includes("quest 69 (delivered)"))
    assert.ok(cwPrompt.includes("quest 70 (pushed)"))
    assert.ok(cwPrompt.includes("Return the full plan now"))
    assert.deepEqual(closedWaits([85, 999], 89, questList), [])

    // Integration checks with planning() for Case A (Q89 malformed JSON) and Case B (Q71/78/79/80/82 delivered waits)
    // Case A: malformed JSON triggers ONE correction turn quoting SyntaxError, NOT unusable
    // Simulate patientAnswer handing the completed unparseable reply to planning() (asked already sent, pause elapsed).
    const origPauseMs = pauseTiming.ms
    pauseTiming.ms = 0
    try {
      const q89Started = Date.now() - 10_000
      const q89 = save("quest", {
        id: "q-89",
        n: 89,
        project: project.id,
        title: "Q89 malformed json",
        goal: "Test malformed JSON recovery",
        state: "planning",
        round: 1,
        at: q89Started,
        tries: 0,
        leader: {
          thread: "lead-89",
          link: "",
          server: server.id,
          model: "m",
          branch: "ichor/q89-plan-1",
          started: q89Started,
          asked: { state: "sent", count: 1, since: q89Started },
        },
      }) as Kept
      looks.delete("lead-89")
      mockLookText = trailingComma
      mockLookRunCount = 1
      await planning(project, q89)
      const afterQ89 = get("quest", q89.id) as Kept
      assert.equal(afterQ89.state, "planning", "Q89 malformed JSON must stay planning after 1st correction turn")
      assert.equal(afterQ89.absentAsked, true, "Q89 must mark absentAsked so correction is sent at most once")
      assert.equal(afterQ89.tries, 0, "Q89 correction turn must not burn leader tries")
      assert.equal(sentPrompts.length, 1)
      assert.ok(sentPrompts[0]!.msg.includes(err1!), "correction turn must quote exact JSON.parse SyntaxError")

      // Second malformed reply on same leader thread falls through to unusable
      looks.delete("lead-89")
      mockLookRunCount = 2
      await planning(project, afterQ89)
      const afterQ89Second = get("quest", q89.id) as Kept
      assert.equal(afterQ89Second.tries, 1, "second malformed JSON on same thread must call unusable")
      assert.equal(sentPrompts.length, 1, "must NOT send a second correction turn on same leader thread")
      console.log("(b.1) planning() sent one exact JSON.parse error correction for malformed JSON (Q89).")

      // Case B: already-delivered waits triggers ONE correction turn naming delivered quests
      save("quest", { id: "q-69", n: 69, project: project.id, title: "Q69", goal: "g", state: "delivered", round: 1, at: 1 })
      save("quest", { id: "q-70", n: 70, project: project.id, title: "Q70", goal: "g", state: "delivered", round: 1, at: 1 })
      const q71 = save("quest", {
        id: "q-71",
        n: 71,
        project: project.id,
        title: "Q71 waits delivered",
        goal: "Test delivered waits recovery",
        state: "planning",
        round: 1,
        at: Date.now(),
        tries: 0,
        leader: { thread: "lead-71", link: "", server: server.id, model: "m", branch: "ichor/q71-plan-1", started: Date.now() },
      }) as Kept
      looks.delete("lead-71")
      mockLookText = '```json\n{"waits":[69,70]}\n```'
      mockLookRunCount = 1
      await planning(project, q71)
      const afterQ71 = get("quest", q71.id) as Kept
      assert.equal(afterQ71.state, "planning", "Q71 delivered waits must stay planning after correction turn")
      assert.equal(afterQ71.absentAsked, true, "Q71 must mark absentAsked after sending waits correction")
      assert.equal(afterQ71.tries, 0, "Q71 waits correction must not burn leader tries")
      assert.equal(sentPrompts.length, 2)
      assert.ok(sentPrompts[1]!.msg.includes("quest 69 (delivered)"))
      assert.ok(sentPrompts[1]!.msg.includes("quest 70 (delivered)"))
      console.log("(b.2) planning() sent one correction turn for already-delivered waits (Q71).")
    } finally {
      pauseTiming.ms = origPauseMs
    }
  } finally {
    byAgent.run = origRun
    settleSpy.mockRestore()
    sendSpy.mockRestore()
    lookSpy.mockRestore()
  }

  // =========================================================================
  // (c) after.ts: interrupted code: null recovery & coalescing
  // =========================================================================
  const t0 = 1_700_000_000_000
  const stuckProd: After = {
    commit: "05d3138f",
    run: { run: "bun run check" },
    at: t0,
    state: "waits",
    interrupted: { at: t0 + 1_000, server: "a37-226949", code: null },
    pending: [
      { commit: "eb8a8886", run: { run: "bun run check" }, at: t0 + 2_000 },
    ],
  }

  // 1. Newer commit with same check supersedes stale interrupted head & coalesces older duplicate pending commit.
  const coalesced = afterLanding({ after: stuckProd }, "4035abdf", [{ run: "bun run check" }], t0 + 3_000)!
  assert.deepEqual(coalesced, {
    commit: "4035abdf",
    run: { run: "bun run check" },
    at: t0 + 3_000,
    state: "waits",
  })

  // 2. Expired interrupted head with different pending check advances instead of stalling forever.
  const expiredHead = afterLanding(
    {
      after: {
        commit: "05d3138f",
        run: { run: "bun run check" },
        at: t0,
        state: "waits",
        interrupted: { at: t0, server: "a37-226949", code: null },
        pending: [{ commit: "eb8a8886", run: { run: "bun run phone" }, at: t0 + 10_000 }],
      },
    },
    "4035abdf",
    [{ run: "bun test" }],
    t0 + INTERRUPTED_STALE_MS + 1,
  )!
  assert.deepEqual(expiredHead, {
    commit: "eb8a8886",
    run: { run: "bun run phone" },
    at: t0 + 10_000,
    state: "waits",
    pending: [{ commit: "4035abdf", run: { run: "bun test" }, at: t0 + INTERRUPTED_STALE_MS + 1 }],
  })

  // 3. Freshly interrupted head with DIFFERENT pending check within grace window is preserved (timeout contract).
  const keptTimeout = afterLanding(
    {
      after: {
        commit: "05d3138f",
        run: { run: "bun run check" },
        at: t0,
        state: "waits",
        interrupted: { at: t0 + 1_000, server: "a37-226949", code: null },
      },
    },
    "eb8a8886",
    [{ run: "bun run phone" }],
    t0 + 2_000,
  )!
  assert.equal(keptTimeout.commit, "05d3138f")
  assert.deepEqual(keptTimeout.interrupted, { at: t0 + 1_000, server: "a37-226949", code: null })
  assert.deepEqual(keptTimeout.pending, [{ commit: "eb8a8886", run: { run: "bun run phone" }, at: t0 + 2_000 }])

  // 4. Active owned attempt is NEVER dropped by afterLanding.
  const activeAttempt = { id: "att-1", server: "a37-226949", started: t0 + 500, limitSec: 900, retry: true }
  const keptOwned = afterLanding(
    {
      after: {
        commit: "05d3138f",
        run: { run: "bun run check" },
        at: t0,
        state: "waits",
        interrupted: { at: t0, server: "a37-226949", code: null },
        attempt: activeAttempt,
      },
    },
    "4035abdf",
    [{ run: "bun run check" }],
    t0 + INTERRUPTED_STALE_MS + 10_000,
  )!
  assert.equal(keptOwned.commit, "05d3138f")
  assert.deepEqual(keptOwned.attempt, activeAttempt)
  assert.deepEqual(keptOwned.pending, [{ commit: "4035abdf", run: { run: "bun run check" }, at: t0 + INTERRUPTED_STALE_MS + 10_000 }])

  // 5. Legacy started retry (interrupted.started defined) is NEVER dropped by afterLanding.
  const keptLegacy = afterLanding(
    {
      after: {
        commit: "05d3138f",
        run: { run: "bun run check" },
        at: t0,
        state: "waits",
        interrupted: { at: t0, server: "a37-226949", code: null, started: t0 + 100 },
      },
    },
    "4035abdf",
    [{ run: "bun run check" }],
    t0 + INTERRUPTED_STALE_MS + 10_000,
  )!
  assert.equal(keptLegacy.commit, "05d3138f")
  assert.equal(keptLegacy.interrupted?.started, t0 + 100)

  // 6. finishAfter crossing commit boundary out of interrupted head coalesces duplicate queued commits.
  const advanced = finishAfter(
    {
      commit: "05d3138f",
      run: { run: "bun run check" },
      at: t0,
      state: "waits",
      interrupted: { at: t0 + 1_000, server: "a37-226949", code: null },
      pending: [
        { commit: "eb8a8886", run: { run: "bun run check" }, at: t0 + 2_000 },
        { commit: "4035abdf", run: { run: "bun run check" }, at: t0 + 3_000 },
      ],
    },
    "bad",
  )
  assert.deepEqual(advanced, {
    commit: "4035abdf",
    run: { run: "bun run check" },
    at: t0 + 3_000,
    state: "waits",
  })
  console.log("(c) after.ts recovered from interrupted code: null and coalesced superseded commits.")

  await settled()
  console.log("All engine-bot-bugs checks passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
