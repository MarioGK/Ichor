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
import {
  ABSENT_SCRIPT,
  absentPrompt,
  branchQuestNumber,
  parseAbsentOutput,
  planPaths,
  readWaits,
  splitWaitable,
  wouldCycle,
  type CycleQuest,
} from "../../src/absent.ts"
import { buildsOnNumbers } from "../../src/quests.ts"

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
  gitSync(["add", "."], work)
  gitSync(["commit", "-q", "-m", "init"], work)
  gitSync(["push", "-q", "origin", "main"], work)
  gitSync(["--git-dir", bare, "symbolic-ref", "HEAD", "refs/heads/main"])

  // Quest 19 quest branch: src/web/upload.ts + folder src/newdir/item.ts
  gitSync(["checkout", "-q", "-b", "ichor/q19", "main"], work)
  writeRepo(work, "src/web/upload.ts", "export const u = 1\n")
  writeRepo(work, "src/newdir/item.ts", "export const i = 1\n")
  gitSync(["add", "."], work)
  gitSync(["commit", "-q", "-m", "q19"], work)
  gitSync(["push", "-q", "origin", "ichor/q19"], work)

  // Quest 19 task branch (not joined to ichor/q19): non-ASCII + space filename
  gitSync(["checkout", "-q", "-b", "ichor/q19-1-abcde", "main"], work)
  writeRepo(work, "docs/café plan.md", "hello\n")
  gitSync(["add", "."], work)
  gitSync(["commit", "-q", "-m", "q19 task"], work)
  gitSync(["push", "-q", "origin", "ichor/q19-1-abcde"], work)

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

  // Case A: mix of main, own branch, q19 quest branch, q19 task branch (UTF-8+space), folder, brand-new file, q36 with OPEN="3 19", and shell-injection filename.
  const outA = runScript({
    PATHS: [
      "src/on-main.ts",
      "src/own-work.ts",
      "src/web/upload.ts",
      "src/newdir",
      "docs/café plan.md",
      "src/only-q36.ts",
      "src/brand-new.ts",
      `src/$(touch ${marker}).ts`,
    ].join("\n"),
    OPEN: "3 19",
    OWN: "ichor/q52",
  })
  need(!existsSync(marker), "Shell metacharacter in path must NEVER be executed!")
  const hitsA = parseAbsentOutput(outA, new Set([3, 19]))
  need(
    hitsA.length === 1 && hitsA[0]!.quest === 19
      && JSON.stringify([...hitsA[0]!.files].sort()) === JSON.stringify(["docs/café plan.md", "src/newdir", "src/web/upload.ts"]),
    `Unexpected ABSENT_SCRIPT hitsA: ${JSON.stringify(hitsA)}\nraw:\n${outA}`,
  )
  need(!outA.includes("@missing src/on-main.ts"), "File on origin/main must not be missing")
  need(!outA.includes("@missing src/own-work.ts"), "File on own quest branch must not be missing when OWN is set")

  // Case B: without OWN, src/own-work.ts IS missing (and if q52 were open it'd show up, otherwise nowhere -> no hit).
  const outB = runScript({ PATHS: "src/own-work.ts", OPEN: "19" })
  need(outB.includes("@missing src/own-work.ts") && parseAbsentOutput(outB, new Set([19])).length === 0,
    `Unexpected outB: ${outB}`)

  // Case C: when OPEN="36", src/only-q36.ts hits quest 36.
  const outC = runScript({ PATHS: "src/only-q36.ts", OPEN: "36" })
  const hitsC = parseAbsentOutput(outC, new Set([36]))
  need(JSON.stringify(hitsC) === JSON.stringify([{ quest: 36, files: ["src/only-q36.ts"] }]),
    `Unexpected hitsC: ${JSON.stringify(hitsC)}`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log("All absent checks passed.")
