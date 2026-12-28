/**
 * Isolated verification for Fix 6 (cleanup reasons, backoff, reconnect wake,
 * ignored-file final keep, and sanitized quest-thread catch logging).
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = realpathSync(mkdtempSync(join(tmpdir(), "ichor-cleanup-reasons-")))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, {
  ICHOR_HOME: join(home, "ichor-data"),
  HOME: home,
  T3CODE_HOME: join(home, ".t3"),
  TS_KEY: "",
  ICHOR_TEST: "1",
  GIT_CONFIG_NOSYSTEM: "1",
})
delete process.env.TS_KEY_FILE
delete process.env.TS_URL
delete process.env.TS_DATABASE

const { all, get, remove, save, show } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { cleanQuest, cleanupTiming, runWorktreeCleanup } = await import("../../src/cleanup.ts")
const { watchCleanup } = await import("../../src/engine/cleanup-wake.ts")
const { settleFinishedQuestThreads } = await import("../../src/quest-thread.ts")
const { sending } = await import("../../src/thread-sending.ts")

const at = Date.now() - 1_000
const load = { at, online: true, cores: 4, load1: 0, freeGb: 1, totalGb: 2 }
const project = save("project", {
  id: "reasons",
  name: "Reasons",
  branch: "main",
  url: join(home, "origin.git"),
  push: "ask",
  rule: "any",
  servers: [],
  models: { leader: "", party: "", judge: "", helper: "", god: "" },
})
const server = save("server", { id: "husk", ssh: "husk.invalid", on: true, load })
const schedule = save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 360 }, from: at })
const ok = (out = "") => ({ ok: true, out, err: "" })

async function until(ready: () => boolean, why: string) {
  for (const end = Date.now() + 8_000; !ready();) {
    assert(Date.now() < end, why)
    await Bun.sleep(5)
  }
}

type MockRow = {
  threadId: string
  title: string
  branch: string
  worktreePath: string
  projectId: string
  status: string
  link: string
  activeRunId: string | null
  pendingRequestCount: number
  updatedAt: string
  createdAt: string
  settled: boolean
  parentThreadId?: string | null
}

const rows = new Map<string, MockRow>()
let worktreeKeptPath: string | undefined

byAgent.run = async (s, script, env) => {
  if (s.id === "local") {
    const r = Bun.spawnSync(["bash", "-c", script], { cwd: home, env: { ...process.env, ...env } })
    return { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  if (s.load?.online === false) return { ok: false, out: "", err: "offline" }
  if (script.includes("thread list")) {
    return ok(JSON.stringify([...rows.values()]))
  }
  if (script.includes("thread show")) {
    const r = rows.get(env.ID!)
    if (!r) return { ok: false, out: "", err: "not found" }
    return ok(JSON.stringify({ thread: { ...r, runCount: 1 }, messages: [] }))
  }
  if (script.includes("thread settle")) {
    throw new Error("Should not settle protected/refused thread " + env.ID)
  }
  if (env.QN && worktreeKeptPath) {
    return ok(`@retry its thread is not settled\t${worktreeKeptPath}\n@done\n`)
  }
  if (env.QN) return ok("@done\n")
  if (env.PARKED !== undefined) return ok("@ready\n")
  throw new Error("Unexpected command")
}

function captureLogs(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = []
  const orig = console.log
  console.log = (...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(" "))
  }
  return fn().finally(() => { console.log = orig }).then(() => lines)
}

function makeRow(n: number, i: number, overrides: Partial<MockRow> = {}): MockRow {
  const threadId = `t-${n}-${i}`
  const r: MockRow = {
    threadId,
    title: `[Q${n}][T${i}][BUILDER] Work`,
    branch: `ichor/q${n}-${i}-abc`,
    worktreePath: `${home}/.t3/worktrees/${threadId}`,
    projectId: "workspace",
    status: "completed",
    link: "",
    activeRunId: null,
    pendingRequestCount: 0,
    updatedAt: new Date(at).toISOString(),
    createdAt: new Date(at - 100).toISOString(),
    settled: false,
    ...overrides,
  }
  rows.set(threadId, r)
  return r
}

function makeEndedQuest(n: number): Kept {
  return save("quest", {
    id: `q${n}`,
    project: project.id,
    n,
    title: `Quest ${n}`,
    goal: "Goal",
    round: 1,
    at,
    ended: at,
    state: "stopped",
    closed: true,
    cleaned: false,
  })
}

// (a) Persistent guard refusals: specific reason logged (thread & worktree lines) + 10m backoff.
{
  const cases: Array<{ n: number; name: string; expected: RegExp; setup: (q: Kept, r: MockRow) => () => void }> = [
    {
      n: 1,
      name: "busy",
      expected: /thread is active or protected \(busy\)/,
      setup: (_q, r) => {
        // Show says completed/idle; list row has status running while show says completed.
        const orig = byAgent.run!
        r.status = "completed"
        byAgent.run = async (s, script, env, input, ms, recheck) => {
          if (script.includes("thread list")) return ok(JSON.stringify([{ ...r, status: "running" }]))
          return orig(s, script, env, input, ms, recheck)
        }
        return () => { byAgent.run = orig }
      },
    },
    {
      n: 2,
      name: "live-descendant",
      expected: /thread is active or protected \(live-descendant\)/,
      setup: (_q, r) => {
        const child = makeRow(2, 99, { parentThreadId: r.threadId, status: "running", branch: "ichor/q2-99-child" })
        return () => { rows.delete(child.threadId) }
      },
    },
    {
      n: 3,
      name: "blocked",
      expected: /thread is active or protected \(blocked\)/,
      setup: (_q, r) => {
        save("routine", {
          id: "blk-3",
          project: project.id,
          kind: "threads",
          state: "running",
          at,
          pendingThread: { server: server.id, thread: r.threadId, title: r.title },
        })
        return () => { remove("routine", "blk-3") }
      },
    },
    {
      n: 4,
      name: "keep-list",
      expected: /thread is active or protected \(keep-list\)/,
      setup: (_q, r) => {
        save("schedule", { ...schedule, keep: [r.threadId] })
        return () => { save("schedule", schedule) }
      },
    },
    {
      n: 5,
      name: "claim-mismatch",
      expected: /thread is active or protected \(claim-mismatch\)/,
      setup: (_q, r) => {
        const otherQ = save("quest", { id: "other-q", project: project.id, n: 500, title: "Other", goal: "G", round: 1, at, ended: at, state: "stopped", closed: true, cleaned: true })
        save("task", {
          id: "task-5",
          quest: otherQ.id,
          n: 1,
          title: "Claimed",
          brief: "",
          role: "builder",
          after: [],
          state: "done",
          tries: 1,
          run: { server: server.id, thread: r.threadId, branch: r.branch, link: "", started: at, ended: at, model: "test" },
        } satisfies KeptTask)
        return () => { remove("task", "task-5"); remove("quest", otherQ.id) }
      },
    },
    {
      n: 6,
      name: "identity-changed",
      expected: /thread identity or activity changed \(branch-prefix\)/,
      setup: (_q, r) => {
        r.branch = "ichor/wrong-prefix"
        return () => {}
      },
    },
    {
      n: 7,
      name: "active-branch",
      expected: /thread is active or protected \(active-branch\)/,
      setup: (q, r) => {
        save("task", {
          id: "task-7-owner",
          quest: q.id,
          n: 1,
          title: "Owner",
          brief: "",
          role: "builder",
          after: [],
          state: "done",
          tries: 1,
          run: { server: server.id, thread: r.threadId, branch: r.branch, link: "", started: at, ended: at, model: "test" },
        } satisfies KeptTask)
        const otherQ = save("quest", { id: "active-q7", project: project.id, n: 700, title: "Active", goal: "G", round: 1, at, state: "working" })
        save("task", {
          id: "task-7-active",
          quest: otherQ.id,
          n: 1,
          title: "Running",
          brief: "",
          role: "builder",
          after: [],
          state: "running",
          tries: 1,
          run: { server: server.id, thread: "other-t7", branch: r.branch, link: "", started: at, model: "test" },
        } satisfies KeptTask)
        return () => { remove("task", "task-7-owner"); remove("task", "task-7-active"); remove("quest", otherQ.id) }
      },
    },
    {
      n: 8,
      name: "repair-reuse",
      expected: /thread is active or protected \(repair-reuse\)/,
      setup: (q, r) => {
        const endAt = at
        const t1Started = endAt - 500
        const t1Ended = endAt - 400
        const t2Started = endAt - 300
        const t2Ended = endAt - 200
        save("quest", {
          ...q,
          state: "delivered",
          ended: endAt,
          commit: "b".repeat(40),
          threads: [r.threadId],
          agents: [{
            n: 1,
            role: "builder",
            server: server.id,
            thread: r.threadId,
            branch: r.branch,
            model: "test",
            started: t1Started,
            ended: t2Ended,
            state: "done",
          }],
        } as Kept)
        save("task", {
          id: `${q.id}-1`, quest: q.id, n: 1, title: "Build", brief: "", role: "builder", after: [], state: "done", tries: 1,
          run: { server: server.id, thread: r.threadId, branch: r.branch, link: "", started: t1Started, ended: t1Ended, model: "test" },
          commit: "a".repeat(40), proved: "a".repeat(40),
        } as KeptTask)
        save("task", {
          id: `${q.id}-2`, quest: q.id, n: 2, title: "Repair", brief: "", role: "repair", after: [], state: "done", tries: 1,
          run: { server: server.id, thread: r.threadId, branch: r.branch, link: "", started: t2Started, ended: t2Ended, model: "test", seen: "ok", seenCount: 1 },
          commit: "b".repeat(40), proved: "b".repeat(40), together: true,
        } as KeptTask)
        save("routine", {
          id: "blk-8",
          project: project.id,
          kind: "threads",
          state: "running",
          at,
          pendingThread: { server: server.id, thread: r.threadId, title: r.title },
        })
        const orig = byAgent.run!
        byAgent.run = async (s, script, env, input, ms, recheck) => {
          const res = await orig(s, script, env, input, ms, recheck)
          if (script.includes("thread show")) remove("routine", "blk-8")
          return res
        }
        return () => {
          byAgent.run = orig
          remove("routine", "blk-8")
          remove("task", `${q.id}-1`)
          remove("task", `${q.id}-2`)
        }
      },
    },
  ]

  for (const c of cases) {
    rows.clear()
    const q = makeEndedQuest(c.n)
    const r = makeRow(c.n, 1)
    worktreeKeptPath = r.worktreePath
    const teardown = c.setup(q, r)
    try {
      const logs = await captureLogs(() => cleanQuest(get("quest", q.id)!))
      const cl = get("quest", q.id)!.cleanup!
      const threadEntry = cl.left.find(x => x.kind === "thread" && x.thread === r.threadId)
      assert(threadEntry, `${c.name}: missing thread left entry`)
      assert.match(threadEntry.why, c.expected, `${c.name}: unexpected why: ${threadEntry.why}`)
      assert.equal(cl.next! - cl.at, cleanupTiming.waits[0], `${c.name}: must use 10m backoff, got ${cl.next! - cl.at}`)
      assert(logs.some(l => l.includes(`kept thread ${r.threadId}:`) && c.expected.test(l)),
        `${c.name}: missing thread log line with reason: ${logs.join(" | ")}`)
      assert(logs.some(l => l.includes(`kept ${r.worktreePath}: its thread is not settled`) && l.includes(`thread=${r.threadId}:`) && c.expected.test(l)),
        `${c.name}: missing worktree log line with thread id and reason: ${logs.join(" | ")}`)
      console.log(`PASS guard=${c.name} wait=${cl.next! - cl.at}ms why="${threadEntry.why}"`)
    } finally {
      teardown()
      worktreeKeptPath = undefined
      remove("quest", q.id)
    }
  }
}

// (a2) Transient guard refusals (active-run, lifecycle-pending) keep short 2s retry backoff.
for (const c of [
  {
    n: 21,
    name: "active-run",
    expected: /^thread is active or protected \(active-run\)$/,
    setup: (r: MockRow) => {
      sending.set(r.threadId, Promise.resolve())
      return () => { sending.delete(r.threadId) }
    },
  },
  {
    n: 22,
    name: "lifecycle-pending",
    expected: /^thread is active or protected \(lifecycle-pending\)$/,
    setup: (r: MockRow) => {
      save("routine", {
        id: "lp-22",
        project: project.id,
        kind: "threads",
        state: "running",
        at,
        lifecyclePending: [{ server: server.id, thread: r.threadId, title: r.title }],
      })
      return () => { remove("routine", "lp-22") }
    },
  },
] as const) {
  rows.clear()
  const q = makeEndedQuest(c.n)
  const r = makeRow(c.n, 1)
  worktreeKeptPath = r.worktreePath
  const teardown = c.setup(r)
  try {
    await captureLogs(() => cleanQuest(q))
    const cl = get("quest", q.id)!.cleanup!
    const threadEntry = cl.left.find(x => x.kind === "thread" && x.thread === r.threadId)
    assert(threadEntry && c.expected.test(threadEntry.why), `${c.name}: unexpected why ${threadEntry?.why}`)
    assert.equal(cl.next! - cl.at, 2_000, `${c.name}: transient refusal must retry in 2000ms, got ${cl.next! - cl.at}`)
    console.log(`PASS transient=${c.name} wait=${cl.next! - cl.at}ms why="${threadEntry.why}"`)
  } finally {
    teardown()
    worktreeKeptPath = undefined
    remove("quest", q.id)
  }
}

// (b) returned(server) ignores quests with only worktree/thread entries and wakes kind:"server".
{
  rows.clear()
  const future = Date.now() + cleanupTiming.waits[0]!
  const wtQuest = save("quest", {
    ...makeEndedQuest(31),
    cleanup: { tries: 1, at, next: future, left: [{ kind: "worktree", server: server.id, path: "/wt/31", why: "has ignored files", final: false }] },
  })
  const thrQuest = save("quest", {
    ...makeEndedQuest(32),
    cleanup: { tries: 1, at, next: future, left: [{ kind: "thread", server: server.id, thread: "t-32-1", why: "thread is active or protected (busy)" }] },
  })
  const srvQuest = save("quest", {
    ...makeEndedQuest(33),
    cleanup: { tries: 1, at, next: future, left: [{ kind: "server", server: server.id, why: "server does not answer" }] },
  })
  const woken: string[] = []
  show("server", { ...server, load: { ...load, online: false } })
  const stop = watchCleanup(all("quest"), q => { woken.push(q.id) })
  show("server", server)
  await until(() => woken.includes(srvQuest.id), "server-failure quest was not woken")
  await Bun.sleep(40)
  stop()
  assert(!woken.includes(wtQuest.id), "worktree-only quest must not be woken on reconnect")
  assert(!woken.includes(thrQuest.id), "protected-thread quest must not be woken on reconnect")
  assert.equal(get("quest", wtQuest.id)?.cleanup?.next, future)
  assert.equal(get("quest", thrQuest.id)?.cleanup?.next, future)
  assert((get("quest", srvQuest.id)?.cleanup?.next ?? Infinity) <= Date.now())
  remove("quest", wtQuest.id)
  remove("quest", thrQuest.id)
  remove("quest", srvQuest.id)
  console.log("PASS returned(server) skipped worktree/thread-only quests and woke server-failure quest")
}

// (c) Real Git worktree with ignored non-.env file emits final "@kept has ignored files" (not "@retry").
{
  const repo = join(home, "ichor/projects/ign-proj")
  const remote = join(home, "ign-origin.git")
  const wt = join(home, ".t3/worktrees/ign-wt")
  mkdirSync(join(home, "ichor/projects"), { recursive: true })
  mkdirSync(join(home, ".t3/worktrees"), { recursive: true })
  writeFileSync(join(home, ".gitconfig"), "[user]\nname = Trial\nemail = trial@localhost\n[init]\ndefaultBranch = main\n")
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
    assert.equal(r.exitCode, 0, r.stderr.toString())
  }
  git(home, "init", "--bare", "-q", "-b", "main", remote)
  git(home, "clone", "-q", remote, repo)
  writeFileSync(join(repo, ".gitignore"), "node_modules/\ndist/\n.env\n")
  git(repo, "add", ".gitignore")
  git(repo, "commit", "-q", "-m", "init")
  git(repo, "push", "-q", "origin", "main")
  git(repo, "worktree", "add", "-q", "-b", "ichor/q41-1-ign", wt, "origin/main")
  mkdirSync(join(wt, "dist"), { recursive: true })
  writeFileSync(join(wt, "dist/bundle.js"), "console.log(1)\n")

  const local: typeof server = { id: "local", ssh: null, on: true }
  const res = await runWorktreeCleanup(local, "ign-proj", { mode: "quest", questN: 41 })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.removed.length, 0)
  assert.equal(res.kept.length, 1, `kept=${JSON.stringify(res)} wt=${wt} exists=${existsSync(wt)}`)
  assert.equal(res.kept[0]!.path, wt)
  assert.equal(res.kept[0]!.why, "has ignored files")
  assert.equal(res.kept[0]!.final, true)
  assert(existsSync(wt), "worktree with ignored non-.env file must be preserved on disk")

  // Also verify .env ignored file is still kept as final "@kept has an ignored .env file".
  const wtEnv = join(home, ".t3/worktrees/ign-env-wt")
  git(repo, "worktree", "add", "-q", "-b", "ichor/q42-1-env", wtEnv, "origin/main")
  writeFileSync(join(wtEnv, ".env"), "SECRET=1\n")
  const resEnv = await runWorktreeCleanup(local, "ign-proj", { mode: "quest", questN: 42 })
  assert.equal(resEnv.ok, true)
  assert.equal(resEnv.kept.length, 1)
  assert.equal(resEnv.kept[0]!.why, "has an ignored .env file")
  assert.equal(resEnv.kept[0]!.final, true)
  assert(existsSync(wtEnv))
  console.log("PASS ignored non-.env file kept as final:", res.kept[0], "env:", resEnv.kept[0])
}

// (d) quest-thread.ts logs sanitized error on catch.
{
  rows.clear()
  const q = save("quest", { id: "q-catch", project: project.id, n: 55, title: "Catch", goal: "G", round: 1, at, state: "working" })
  const r = makeRow(55, 1, { threadId: "t-catch", branch: "ichor/q55-1-c" })
  save("task", {
    id: r.threadId,
    quest: q.id,
    n: 1,
    title: "T",
    brief: "",
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
    commit: "c".repeat(40),
    proved: "c".repeat(40),
    run: { server: server.id, thread: r.threadId, branch: r.branch, link: "", started: at, ended: at, model: "test" },
  } as KeptTask)
  const { questSnapshot } = await import("../../src/quest-thread-snapshot.ts")
  const realSnapshot = questSnapshot(q.id)
  let calls = 0
  const secret = "sk-ant-api03-ABCDEF1234567890abcdef1234567890"
  const warns: string[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => { warns.push(args.map(a => String(a)).join(" ")) }
  try {
    await settleFinishedQuestThreads(q.id, () => {
      calls++
      if (calls >= 2) throw new Error(`boom with ${secret}`)
      return realSnapshot()
    })
  } finally {
    console.warn = origWarn
    remove("task", r.threadId)
    remove("quest", q.id)
  }
  assert.equal(warns.length, 1, `expected 1 warning, got ${warns.length}: ${warns.join(" | ")}`)
  assert(warns[0]!.includes("Could not verify finished quest thread"), warns[0])
  assert(warns[0]!.includes("boom with"), warns[0])
  assert(!warns[0]!.includes(secret), `secret leaked in warn: ${warns[0]}`)
  console.log("PASS quest-thread catch logged sanitized error:", warns[0])
}

console.log("PASS cleanup-reasons")
