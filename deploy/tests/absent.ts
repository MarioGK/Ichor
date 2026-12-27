/**
 * Pure-logic and local-git unit tests for src/absent.ts:
 * - branchQuestNumber (q3 never matches q36, task branches count, bad refs rejected)
 * - planPaths (files only, scouts excluded, brief ignored, path cleaning & traversal guard)
 * - readWaits (open quests only, self & closed ignored)
 * - parseAbsentOutput (files, folders, non-ASCII/spaces, mismatched refs rejected)
 * - wouldCycle & splitWaitable (after, behind, words, transitive chains, anyway)
 * - absentPrompt wording
 * - ABSENT_SCRIPT against a real throwaway git repo (main vs own branch vs open quest/task branches, folders, quoting, injection safety)
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import type { CycleQuest } from "../../src/absent.ts"
import type { Kept } from "../../src/quests.ts"

const home = mkdtempSync("/tmp/ichor-planning-waits-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
const { buildsOnNumbers } = await import("../../src/quests.ts")
const {
  ABSENT_SCRIPT,
  absentPrompt,
  branchQuestNumber,
  parseAbsentOutput,
  planPaths,
  readWaits,
  splitWaitable,
  wouldCycle,
} = await import("../../src/absent.ts")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// 1. branchQuestNumber: q3 never matches q36; task branches count.
need(branchQuestNumber("refs/remotes/origin/ichor/q3") === 3, "q3 ref must be 3")
need(branchQuestNumber("refs/remotes/origin/ichor/q3-1-abcde") === 3, "q3 task ref must be 3")
need(branchQuestNumber("refs/remotes/origin/ichor/q36") === 36, "q36 ref must be 36")
need(branchQuestNumber("refs/remotes/origin/ichor/q36-4-11oab") === 36, "q36 task ref must be 36")
need(branchQuestNumber("origin/ichor/q19") === 19, "origin/ichor/q19 must be 19")
need(branchQuestNumber("ichor/q19-2-xyz") === 19, "ichor/q19-2-xyz must be 19")
need(branchQuestNumber("refs/heads/main") === undefined, "main must be undefined")
need(branchQuestNumber("refs/remotes/origin/ichor/q0") === undefined, "q0 must be undefined")
need(branchQuestNumber("refs/remotes/origin/ichor/q3a") === undefined, "q3a must be undefined")
need(branchQuestNumber("refs/remotes/origin/other/q3") === undefined, "non-ichor ref must be undefined")

// 2. planPaths: files only, scouts excluded, cleans & guards traversal/control chars.
const paths = planPaths([
  { role: "scout", files: ["src/web/upload.ts"] },
  { role: "builder", files: ["./src/web/upload.ts", "src//web/picture.tsx/", "src/web/upload.ts", "", ".", "../etc/passwd", "a/../b", "ok\nrm -rf /"] },
  { role: "tester", files: ["deploy\\tests\\upload.ts"] },
])
need(
  JSON.stringify(paths) === JSON.stringify(["src/web/upload.ts", "src/web/picture.tsx", "deploy/tests/upload.ts"]),
  `Unexpected planPaths: ${JSON.stringify(paths)}`,
)

// 3. readWaits: only open quests in workspace, excluding self.
const waits = readWaits([19, "3", 3, 52, 999, 0, -1, "abc", null], 52, new Set([3, 19, 52]))
need(JSON.stringify(waits) === JSON.stringify([3, 19]), `Unexpected readWaits: ${JSON.stringify(waits)}`)
need(readWaits(undefined, 52, new Set([19])).length === 0, "undefined waits must be empty")

// 4. parseAbsentOutput: files, folders, spaces/UTF-8, rejects q3/q36 mismatch and non-open quests.
const parsed = parseAbsentOutput([
  "@missing src/web/upload.ts",
  "@missing src/newdir",
  "@missing docs/café plan.md",
  "@hit 19 refs/remotes/origin/ichor/q19",
  "@path src/web/upload.ts",
  "@path src/newdir/child.ts",
  "@hit 19 refs/remotes/origin/ichor/q19-1-abcde",
  "@path src/web/upload.ts",
  "@path docs/café plan.md",
  "@hit 3 refs/remotes/origin/ichor/q36",
  "@path src/web/upload.ts",
  "@hit 40 refs/remotes/origin/ichor/q40",
  "@path src/web/upload.ts",
].join("\n"), new Set([3, 19]))
need(
  JSON.stringify(parsed) === JSON.stringify([
    { quest: 19, files: ["src/web/upload.ts", "src/newdir", "docs/café plan.md"] },
  ]),
  `Unexpected parseAbsentOutput: ${JSON.stringify(parsed)}`,
)

// 5. wouldCycle & splitWaitable: after, behind, words, transitive chains, anyway.
const mkQ = (n: number, extra: Partial<CycleQuest> = {}): CycleQuest => ({
  n, title: `Q${n}`, goal: `Goal ${n}`, state: "planning", ...extra,
})
// Direct via after
{
  const qs = [mkQ(1, { after: [2] }), mkQ(2)]
  need(wouldCycle(qs[1]!, 1, qs, buildsOnNumbers), "Direct after cycle must be detected")
  need(!wouldCycle(qs[0]!, 2, qs, buildsOnNumbers), "One-way after must not look like a cycle")
}
// Direct via behind
{
  const qs = [mkQ(1, { behind: [2] }), mkQ(2)]
  need(wouldCycle(qs[1]!, 1, qs, buildsOnNumbers), "Direct behind cycle must be detected")
}
// Direct via words
{
  const qs = [mkQ(1), mkQ(2, { goal: "Build on quest 1" })]
  need(wouldCycle(qs[0]!, 2, qs, buildsOnNumbers), "Direct words cycle must be detected")
}
// Transitive 3-hop mixed (1 -> after 2 -> behind 3 -> words 4; 4 wants 1)
{
  const qs = [
    mkQ(1, { after: [2] }),
    mkQ(2, { behind: [3] }),
    mkQ(3),
    mkQ(4, { goal: "Comes after quest 1" }),
  ]
  need(wouldCycle(qs[2]!, 4, qs, buildsOnNumbers), "3-hop mixed cycle (4->1->2->3) must be detected")
  // Delivered quest breaks the chain
  const qsBroken = [qs[0]!, { ...qs[1]!, state: "delivered" as const }, qs[2]!, qs[3]!]
  need(!wouldCycle(qs[2]!, 4, qsBroken, buildsOnNumbers), "Delivered quest in middle must break cycle")
}
// splitWaitable with anyway and mixed hits
{
  const qs = [mkQ(1, { after: [3] }), mkQ(2), mkQ(3)]
  const hits = [{ quest: 1, files: ["a.ts"] }, { quest: 2, files: ["b.ts"] }]
  const normal = splitWaitable(qs[2]!, hits, qs, buildsOnNumbers)
  need(JSON.stringify(normal.wait) === JSON.stringify([2]) && normal.cannot.length === 1 && normal.cannot[0]!.quest === 1,
    `Expected wait=[2], cannot=[1], got ${JSON.stringify(normal)}`)
  const force = splitWaitable({ n: 3, anyway: true }, hits, qs, buildsOnNumbers)
  need(force.wait.length === 0 && force.cannot.length === 2, `Expected anyway to forbid waiting, got ${JSON.stringify(force)}`)
  // Target with anyway=true is not waiting, so q CAN wait for target
  const targetAnyway = [mkQ(1, { after: [3], anyway: true }), mkQ(3)]
  need(!wouldCycle(targetAnyway[1]!, 1, targetAnyway, buildsOnNumbers), "Target with anyway=true does not wait, so no cycle")
}

// 6. absentPrompt wording
const pSingle = absentPrompt([{ quest: 19, files: ["src/web/upload.ts", "src/web/picture.tsx"] }])
need(pSingle.includes("quest 19") && pSingle.includes("src/web/upload.ts") && pSingle.includes("not live and is not waited for") && /Plan without them or make them new/i.test(pSingle),
  `Unexpected single absentPrompt: ${pSingle}`)
const pWaits = absentPrompt([{ quest: 19, files: [] }])
need(pWaits.includes("Quest 19") && pWaits.includes("not live and is not waited for"), `Unexpected waits absentPrompt: ${pWaits}`)

// 7. ABSENT_SCRIPT against a real throwaway git repo
const tmp = mkdtempSync("/tmp/ichor-absent-test-")
try {
  const bare = join(tmp, "bare.git")
  const work = join(tmp, "work")
  const clone = join(tmp, "clone")
  const marker = join(tmp, "should-not-exist")
  const gitSync = (args: string[], cwd?: string) => {
    const r = Bun.spawnSync(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@localhost" },
    })
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`)
  }
  const writeRepo = (dir: string, rel: string, body: string) => {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, body)
  }

  gitSync(["init", "-q", "--bare", bare])
  gitSync(["clone", "-q", bare, work])
  gitSync(["checkout", "-q", "-b", "main"], work)
  writeRepo(work, "src/on-main.ts", "export const m = 1\n")
  writeRepo(work, "src/retired.ts", "original\n")
  writeRepo(work, "src/old/item.ts", "original\n")
  gitSync(["add", "."], work)
  gitSync(["commit", "-q", "-m", "init"], work)
  gitSync(["push", "-q", "origin", "main"], work)
  gitSync(["--git-dir", bare, "symbolic-ref", "HEAD", "refs/heads/main"])

  // Quest 19 quest branch: src/web/upload.ts + folder src/newdir/item.ts
  gitSync(["checkout", "-q", "-b", "ichor/q19", "main"], work)
  writeRepo(work, "src/old/item.ts", "modified on q19\n")
  writeRepo(work, "src/old/new.ts", "new child of inherited folder\n")
  writeRepo(work, "src/own-work.ts", "also on the resumed branch\n")
  writeRepo(work, "src/web/upload.ts", "export const u = 1\n")
  writeRepo(work, "src/newdir/item.ts", "export const i = 1\n")
  gitSync(["add", "."], work)
  gitSync(["commit", "-q", "-m", "q19"], work)
  gitSync(["push", "-q", "origin", "ichor/q19"], work)

  // Quest 19 task branch (not joined to ichor/q19): non-ASCII + space filename
  gitSync(["checkout", "-q", "-b", "ichor/q19-1-abcde", "main"], work)
  writeRepo(work, "src/retired.ts", "modified on task\n")
  writeRepo(work, "src/task/new.ts", "new task folder\n")
  writeRepo(work, "src/old/new.ts", "also introduced on task\n")
  writeRepo(work, "docs/café plan.md", "hello\n")
  gitSync(["add", "."], work)
  gitSync(["commit", "-q", "-m", "q19 task"], work)
  gitSync(["push", "-q", "origin", "ichor/q19-1-abcde"], work)

  // Both q19 refs inherited these paths. A later quest really does add one back.
  gitSync(["checkout", "-q", "main"], work)
  gitSync(["rm", "-qr", "src/retired.ts", "src/old"], work)
  gitSync(["commit", "-q", "-m", "retire file and folder"], work)
  gitSync(["push", "-q", "origin", "main"], work)
  gitSync(["checkout", "-q", "-b", "ichor/q20", "main"], work)
  writeRepo(work, "src/retired.ts", "new on q20\n")
  gitSync(["add", "."], work)
  gitSync(["commit", "-q", "-m", "q20"], work)
  gitSync(["push", "-q", "origin", "ichor/q20"], work)

  // A ref without shared history cannot establish who introduced a path.
  gitSync(["checkout", "-q", "--orphan", "ichor/q21"], work)
  gitSync(["commit", "-q", "-m", "unrelated root"], work)
  gitSync(["push", "-q", "origin", "ichor/q21"], work)

  // Quest 36 branch: only-q36.ts (must NEVER match when OPEN="3"!)
  gitSync(["checkout", "-q", "-b", "ichor/q36", "main"], work)
  writeRepo(work, "src/only-q36.ts", "export const x = 36\n")
  gitSync(["add", "."], work)
  gitSync(["commit", "-q", "-m", "q36"], work)
  gitSync(["push", "-q", "origin", "ichor/q36"], work)

  // Own branch ichor/q52: own-work.ts
  gitSync(["checkout", "-q", "-b", "ichor/q52", "main"], work)
  writeRepo(work, "src/own-work.ts", "export const own = 52\n")
  gitSync(["add", "."], work)
  gitSync(["commit", "-q", "-m", "q52"], work)
  gitSync(["push", "-q", "origin", "ichor/q52"], work)

  gitSync(["clone", "-q", bare, clone])
  gitSync(["fetch", "-q", "--prune", "origin"], clone)

  const runScript = (env: Record<string, string>) => {
    const r = Bun.spawnSync(["bash", "-ce", ABSENT_SCRIPT], {
      cwd: clone,
      env: { PATH: process.env.PATH!, HOME: tmp, MAIN: "main", ...env },
      stdout: "pipe",
      stderr: "pipe",
    })
    const out = new TextDecoder().decode(r.stdout)
    const err = new TextDecoder().decode(r.stderr)
    need(r.exitCode === 0, `ABSENT_SCRIPT exited ${r.exitCode}: ${err}`)
    return out
  }

  // Case A: mix of main, own branch, q19 quest branch, q19 task branch (UTF-8+space), folder, brand-new file, q36 with OPEN="3 19 20 21", and shell-injection filename.
  const outA = runScript({
    PATHS: [
      "src/on-main.ts",
      "src/own-work.ts",
      "src/retired.ts",
      "src/old",
      "src/old/item.ts",
      "src/old/new.ts",
      "src/newdir/item.ts",
      "src/task",
      "src/task/new.ts",
      "src/web/upload.ts",
      "src/newdir",
      "docs/café plan.md",
      "src/only-q36.ts",
      "src/brand-new.ts",
      `src/$(touch ${marker}).ts`,
    ].join("\n"),
    OPEN: "3 19 20 21",
    OWN: "ichor/q52",
  })
  need(!existsSync(marker), "Shell metacharacter in path must NEVER be executed!")
  const hitsA = parseAbsentOutput(outA, new Set([3, 19, 20, 21]))
  need(
    JSON.stringify(hitsA.map(h => ({ ...h, files: [...h.files].sort() }))) === JSON.stringify([
      { quest: 19, files: [
        "docs/café plan.md", "src/newdir", "src/newdir/item.ts", "src/old/new.ts",
        "src/task", "src/task/new.ts", "src/web/upload.ts",
      ] },
      { quest: 20, files: ["src/retired.ts"] },
    ]),
    `Unexpected ABSENT_SCRIPT hitsA: ${JSON.stringify(hitsA)}\nraw:\n${outA}`,
  )
  need(outA.includes("@warn No merge base for origin/main and refs/remotes/origin/ichor/q21"), outA)
  need(!outA.includes("@missing src/on-main.ts"), "File on origin/main must not be missing")
  need(!outA.includes("@missing src/own-work.ts"), "File on own quest branch must not be missing when OWN is set")

  // Case B: without OWN, src/own-work.ts is a genuine addition on q19.
  const outB = runScript({ PATHS: "src/own-work.ts", OPEN: "19 21" })
  need(outB.includes("@missing src/own-work.ts") && !outB.includes("@warn")
    && JSON.stringify(parseAbsentOutput(outB, new Set([19, 21]))) === JSON.stringify([{ quest: 19, files: ["src/own-work.ts"] }]),
    `Unexpected outB: ${outB}`)

  // Case C: when OPEN="36", src/only-q36.ts hits quest 36.
  const outC = runScript({ PATHS: "src/only-q36.ts", OPEN: "36" })
  const hitsC = parseAbsentOutput(outC, new Set([36]))
  need(JSON.stringify(hitsC) === JSON.stringify([{ quest: 36, files: ["src/only-q36.ts"] }]),
    `Unexpected hitsC: ${JSON.stringify(hitsC)}`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

// 8. Feed completed turns through attend, planning, persisted holds and queue admission.
const { planning } = await import("../../src/engine/planning.ts")
const { admitLine } = await import("../../src/engine/line.ts")
const { get, save, all } = await import("../../src/store.ts")
const t3 = await import("../../src/t3.ts")
const threads = await import("../../src/engine/threads.ts")
const git = await import("../../src/git.ts")
const servers = await import("../../src/servers.ts")
const project = save("project", { id: "local", name: "Local", branch: "main", url: "", servers: [], rule: "any",
  push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
const run = { server: "fixture", model: "fixture", started: Date.now(), thread: "resumed", link: "" }
const launch = spyOn(threads, "agent").mockResolvedValue(run)
const send = spyOn(t3, "send").mockResolvedValue(undefined)
spyOn(t3, "look").mockImplementation(async (r): Promise<import("../../src/t3.ts").Look> => r.thread === run.thread
  ? { state: "busy", text: "", link: "" }
  : { state: "done", text: r.link, link: r.link })
spyOn(git, "git").mockResolvedValue({ ready: true, ok: true, out: "", err: "" })
spyOn(servers, "agentCapacity").mockReturnValue({ slots: 2, workers: new Set(["fixture"]) })
const seed = (n: number, changes: Partial<Kept> = {}) => save("quest", {
  id: String(n), n, project: project.id, title: "Report", goal: "Build on Quest 69", words: ["Keep edits"],
  state: "planning", round: 1, at: Date.now(), ...changes,
} as Kept)
const read = (n: number) => get("quest", String(n)) as Kept
let turn = 0
async function reply(n: number, answer: unknown, absentAsked = false) {
  const q = { ...read(n), absentAsked, leader: { ...run, thread: String(++turn), link: JSON.stringify(answer) } }
  save("quest", q)
  await planning(project, q)
  return read(n)
}
seed(69, { goal: "Base", state: "working", plan: { summary: "Base", tests: [], risks: [], assumed: [] } })
seed(71, { tries: 1 })
for (const asked of [false, true]) {
  const held = await reply(71, { waits: [69, "69"] }, asked)
  assert.deepEqual(held.after, [69])
  assert.equal(held.tries, 1)
  assert.equal(held.leader, undefined)
  assert.deepEqual(held.words, ["Keep edits"])
  save("quest", JSON.parse(JSON.stringify(held)))
  await planning(project, read(71))
  await planning(project, read(71))
  assert.deepEqual(read(71).behind, [69])
}
assert.equal(launch.mock.calls.length, 0)
assert.equal(send.mock.calls.length, 0)
seed(72)
const task = { title: "Write report", brief: "Write report.txt", role: "builder", files: ["report.txt"],
  done_means: "Report exists", proof: [{ run: "test -f report.txt" }] }
await reply(72, { waits: [69], tasks: [task], summary: "Keep this plan" })
admitLine()
assert.deepEqual(read(72).behind, [69])
assert.equal(read(72).began, undefined)
assert.equal(read(72).plan?.summary, "Keep this plan")
assert.equal(get("task", "72-1")?.state, "waiting")
save("quest", { ...read(69), state: "delivered" })
await planning(project, read(71))
await planning(project, read(71))
assert.equal(launch.mock.calls.length, 1)
assert.equal(read(71).leader?.thread, run.thread)
admitLine()
const began = read(72).began
assert.ok(began)
admitLine()
assert.equal(read(72).began, began)
assert.equal(read(72).behind, undefined)
assert.equal(all("task").filter(t => t.quest === "72").length, 1)
assert.equal(read(72).plan?.summary, "Keep this plan")

seed(73, { project: "foreign" })
seed(74, { after: [75] })
for (const n of [76, 77, 78, 79]) seed(n)
for (const waits of [[75, 73, 69, -1, "bad"], [74], [76, 77, 78, 79]]) {
  seed(75)
  const rejected = await reply(75, { waits }, true)
  assert.equal(rejected.after, undefined)
  assert.equal(rejected.tries, 1)
}
assert.equal(send.mock.calls.length, 0)
seed(75)
const repair = await reply(75, { waits: [74] })
assert.equal(repair.absentAsked, true)
assert.equal(send.mock.calls.length, 1)
const corrected = await reply(75, { waits: [76] }, repair.absentAsked)
assert.deepEqual(corrected.after, [76])
assert.equal(send.mock.calls.length, 1)

console.log("All absent checks passed.")
