/**
 * Tests src/takeback.ts with the real git() against local bare repositories and a made-up local server
 * in a throwaway store: changed/added/deleted/binary files, earlier commits intact, idempotent double calls,
 * main moving before and during takeBack, conflict leaving main unchanged and clone clean, missing/invalid from,
 * bringBack after a later conflicting change on main, idempotent bringBack, missing or diverged branch,
 * and titles with quotes and dollar signs.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Project } from "../../src/types.ts"
import { spawnGroup, tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

function bytesEq(actual: Uint8Array, expected: Uint8Array, what: string) {
  if (actual.length !== expected.length || actual.some((b, i) => b !== expected[i])) {
    throw new Error(`${what}: expected ${Buffer.from(expected).toString("hex")}, got ${Buffer.from(actual).toString("hex")}`)
  }
}

// Re-exec in an isolated child process so bash -lc (spawned by servers.ts) inherits the throwaway HOME.
const root = process.env.ICHOR_TAKEBACK_ROOT
if (!root) {
  const track = tracker()
  const tmp = mkdtempSync("/tmp/ichor-takeback-")
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    ICHOR_TAKEBACK_ROOT: tmp,
  }
  const child = spawnGroup([process.execPath, import.meta.path], { inherit: true, env })
  track.addChild(child)
  let code = 1
  try {
    code = await child.exited
  } finally {
    track.dropChild(child)
    if (!track.cleanDir(tmp)) {
      console.error("Temporary folder was left behind:", tmp)
      code = 1
    }
  }
  process.exit(code)
}

need(process.env.HOME === root && root.startsWith("/tmp/ichor-takeback-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === `${root}/ichor`, "ICHOR_HOME is not isolated.")
need(process.env.T3CODE_HOME === `${root}/t3`, "T3CODE_HOME is not isolated.")
need(!process.env.TS_KEY && !process.env.TS_KEY_FILE, "TS_KEY must be unset.")

const shellCheck = Bun.spawnSync(["bash", "-lc", 'printf "%s" "$HOME"'], { stdout: "pipe", stderr: "pipe" })
eq(new TextDecoder().decode(shellCheck.stdout), root, "Child shell HOME escaped isolation")

writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Ichor Test\n\temail = test@localhost\n[init]\n\tdefaultBranch = main\n")

function gitCmd(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(r.stdout), err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(err || out).trim()}`)
  return out
}

function gitBytes(args: string[], cwd?: string): Uint8Array {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) {
    const err = new TextDecoder().decode(r.stderr)
    throw new Error(`git ${args.join(" ")} failed: ${err.trim()}`)
  }
  return new Uint8Array(r.stdout)
}

function gitExists(bare: string, rev: string): boolean {
  return Bun.spawnSync(["git", "--git-dir", bare, "cat-file", "-e", rev], { stdout: "pipe", stderr: "pipe" }).exitCode === 0
}

function isAncestor(bare: string, ancestor: string, descendant: string): boolean {
  return Bun.spawnSync(["git", "--git-dir", bare, "merge-base", "--is-ancestor", ancestor, descendant], { stdout: "pipe", stderr: "pipe" }).exitCode === 0
}

function writeRel(base: string, rel: string, content: string | Uint8Array) {
  const full = join(base, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

function assertCloneClean(projectId: string) {
  const dir = `${root}/ichor/git/${projectId}`
  if (!existsSync(dir)) return
  const status = gitCmd(["status", "--porcelain"], dir).trim()
  eq(status, "", `Clone ${projectId} must be clean`)
  need(!existsSync(`${dir}/.git/REVERT_HEAD`), `Clone ${projectId} left REVERT_HEAD behind`)
  need(!existsSync(`${dir}/.git/MERGE_HEAD`), `Clone ${projectId} left MERGE_HEAD behind`)
}

// Import Ichor modules after isolated env is in place.
const store = await import("../../src/store.ts")
const { takeBack, bringBack } = await import("../../src/takeback.ts")

need(store.home.startsWith(root), `Store home escaped temp folder: ${store.home}`)
need(store.state.kind === "memory", `Expected in-memory store, got ${store.state.kind}`)

const freshLoad = () => ({
  at: Date.now(),
  online: true,
  cores: 8,
  load1: 0.2,
  freeGb: 16,
  totalGb: 32,
  diskGb: 100,
})
store.save("server", { id: "local", ssh: null, on: true })
store.show("server", { id: "local", ssh: null, on: true, load: freshLoad() })

const defaultModels: Project["models"] = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}

let seq = 0
function makeRepo(name: string, seed: Record<string, string | Uint8Array>) {
  const id = `tb-${++seq}-${name}`
  const bare = `${root}/repos/${id}.git`
  const work = `${root}/repos/${id}-work`
  mkdirSync(`${root}/repos`, { recursive: true })
  gitCmd(["init", "-q", "--bare", "-b", "main", bare])
  // Server-side guard proving main and quest branches are NEVER force-pushed.
  gitCmd(["--git-dir", bare, "config", "receive.denyNonFastForwards", "true"])
  gitCmd(["--git-dir", bare, "config", "receive.denyDeletes", "true"])
  gitCmd(["clone", "-q", bare, work])
  for (const [rel, content] of Object.entries(seed)) writeRel(work, rel, content)
  gitCmd(["add", "-A"], work)
  gitCmd(["commit", "-q", "-m", "Earlier commit"], work)
  gitCmd(["push", "-q", "-u", "origin", "main"], work)
  const project = store.save("project", {
    id,
    name: id,
    url: bare,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models: { ...defaultModels },
  })
  return { bare, work, project }
}

const mainHead = (bare: string) => gitCmd(["--git-dir", bare, "rev-parse", "main"]).trim()
const refHead = (bare: string, ref: string) => gitCmd(["--git-dir", bare, "rev-parse", ref]).trim()
const showText = (bare: string, rev: string) => gitCmd(["--git-dir", bare, "show", rev])
const showBytes = (bare: string, rev: string) => gitBytes(["--git-dir", bare, "show", rev])

// --- 1. Changed, added, deleted, and binary files; earlier commits stay; tricky title with quotes & $ ---
const binBefore = new Uint8Array([0x00, 0x01, 0x02, 0xfe, 0xff, 0x0d, 0x0a, 0x7f, 0x00, 0x42])
const binAfter = new Uint8Array([0xff, 0x00, 0x80, 0x40, 0x00, 0x99, 0x10, 0x20])
const binAdded = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const binDeleted = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0xca, 0xfe])

const r1 = makeRepo("full", {
  "earlier.txt": "must remain untouched\n",
  "edit.txt": "line one\noriginal value\nline three\n",
  "delete-me.txt": "restore this text\n",
  "asset.bin": binBefore,
  "delete-me.bin": binDeleted,
})
const earlierSha = mainHead(r1.bare)

// Second earlier commit before `from` so history has multiple earlier commits.
writeRel(r1.work, "before-quest.txt", "before quest\n")
gitCmd(["add", "-A"], r1.work)
gitCmd(["commit", "-q", "-m", "Commit right before quest"], r1.work)
gitCmd(["push", "-q", "origin", "main"], r1.work)
const from1 = mainHead(r1.bare)

// Quest branch with 2 commits: modify, add, delete text and binary files.
gitCmd(["checkout", "-q", "-b", "ichor/q7"], r1.work)
writeRel(r1.work, "edit.txt", "line one\nquest value\nline three\n")
writeRel(r1.work, "added.txt", "brand new text\n")
rmSync(join(r1.work, "delete-me.txt"))
gitCmd(["add", "-A"], r1.work)
gitCmd(["commit", "-q", "-m", "Quest 7 part 1"], r1.work)

writeRel(r1.work, "asset.bin", binAfter)
writeRel(r1.work, "added.bin", binAdded)
rmSync(join(r1.work, "delete-me.bin"))
gitCmd(["add", "-A"], r1.work)
gitCmd(["commit", "-q", "-m", "Quest 7 part 2"], r1.work)
const questCommit1 = gitCmd(["rev-parse", "HEAD"], r1.work).trim()
gitCmd(["push", "-q", "-u", "origin", "ichor/q7"], r1.work)
gitCmd(["push", "-q", "origin", `${questCommit1}:refs/heads/main`], r1.work)

const poisonMarker = `${root}/should-never-be-created`
const trickyTitle = `Fix "quotes" 'single' $HOME $(touch ${poisonMarker}) \`id\` $100`

const tb1 = await takeBack(r1.project, { from: from1, commit: questCommit1, n: 7, title: trickyTitle })
need("back" in tb1, `Expected takeBack to succeed, got ${JSON.stringify(tb1)}`)
const back1 = tb1.back
eq(mainHead(r1.bare), back1, "main must point to the taking-back commit")
need(isAncestor(r1.bare, questCommit1, back1), "main must advance without force (quest commit is ancestor)")
need(isAncestor(r1.bare, earlierSha, back1), "earlier commits must still be in main history")
need(!existsSync(poisonMarker), "title must never be evaluated by the shell")

const tb1Subject = gitCmd(["--git-dir", r1.bare, "log", "-1", "--format=%s", back1]).trim()
const tb1Body = gitCmd(["--git-dir", r1.bare, "log", "-1", "--format=%b", back1]).trim()
eq(tb1Subject, `Take back quest 7: ${trickyTitle}`, "takeBack commit subject must preserve quotes and dollar signs")
need(tb1Body.split("\n").includes(`Ichor-Takes-Back: ${questCommit1}`), `takeBack commit body missing exact trailer: ${tb1Body}`)

eq(showText(r1.bare, "main:earlier.txt"), "must remain untouched\n", "earlier.txt must remain")
eq(showText(r1.bare, "main:before-quest.txt"), "before quest\n", "before-quest.txt must remain")
eq(showText(r1.bare, "main:edit.txt"), "line one\noriginal value\nline three\n", "edit.txt must be reverted")
eq(showText(r1.bare, "main:delete-me.txt"), "restore this text\n", "delete-me.txt must be restored")
need(!gitExists(r1.bare, "main:added.txt"), "added.txt must be removed from main")
need(!gitExists(r1.bare, "main:added.bin"), "added.bin must be removed from main")
bytesEq(showBytes(r1.bare, "main:asset.bin"), binBefore, "asset.bin must be restored byte-for-byte")
bytesEq(showBytes(r1.bare, "main:delete-me.bin"), binDeleted, "delete-me.bin must be restored byte-for-byte")
assertCloneClean(r1.project.id)

// --- 2. Running takeBack twice gives the exact same commit and only one on main ---
const tb1Again = await takeBack(r1.project, { from: from1, commit: questCommit1, n: 7, title: trickyTitle })
need("back" in tb1Again, `Second takeBack failed: ${JSON.stringify(tb1Again)}`)
eq(tb1Again.back, back1, "Second takeBack must return the exact same commit")
eq(mainHead(r1.bare), back1, "Second takeBack must not add another commit to main")
const tbCount = gitCmd(["--git-dir", r1.bare, "log", "-E", `--grep=^Ichor-Takes-Back: ${questCommit1}$`, "--format=%H", `${from1}..main`]).trim().split("\n").filter(Boolean)
eq(tbCount.length, 1, "There must be exactly one taking-back commit on main")

// --- 3. Later change to the SAME place on main, then takeBack again (still idempotent) and bringBack ---
gitCmd(["checkout", "-q", "main"], r1.work)
gitCmd(["pull", "-q", "--ff-only", "origin", "main"], r1.work)
writeRel(r1.work, "edit.txt", "line one\nlater main change on same line\nline three\n")
writeRel(r1.work, "asset.bin", new Uint8Array([0x11, 0x22, 0x33, 0x44]))
writeRel(r1.work, "later-main.txt", "added on main later\n")
gitCmd(["add", "-A"], r1.work)
gitCmd(["commit", "-q", "-m", "Later change to same place on main"], r1.work)
gitCmd(["push", "-q", "origin", "main"], r1.work)
const laterMainSha = mainHead(r1.bare)

const tb1Third = await takeBack(r1.project, { from: from1, commit: questCommit1, n: 7, title: trickyTitle })
need("back" in tb1Third && tb1Third.back === back1, `takeBack after later main change must still return original back commit: ${JSON.stringify(tb1Third)}`)
eq(mainHead(r1.bare), laterMainSha, "Third takeBack must not move main")

const bb1 = await bringBack(r1.project, { branch: "ichor/q7", back: back1, n: 7, title: trickyTitle })
need("head" in bb1, `bringBack after later conflicting main change must succeed: ${JSON.stringify(bb1)}`)
eq(refHead(r1.bare, "ichor/q7"), bb1.head, "quest branch must point to bringBack head")
eq(gitCmd(["--git-dir", r1.bare, "rev-parse", `${bb1.head}^`]).trim(), back1, "bringBack commit parent must be the taking-back commit itself")
need(isAncestor(r1.bare, questCommit1, bb1.head), "old quest commit must be ancestor (no force push)")
need(!existsSync(poisonMarker), "bringBack title must never be evaluated by the shell")

const bb1Subject = gitCmd(["--git-dir", r1.bare, "log", "-1", "--format=%s", bb1.head]).trim()
const bb1Body = gitCmd(["--git-dir", r1.bare, "log", "-1", "--format=%b", bb1.head]).trim()
eq(bb1Subject, `Bring back quest 7: ${trickyTitle}`, "bringBack subject must preserve quotes and dollar signs")
need(bb1Body.split("\n").includes(`Ichor-Brings-Back: ${back1}`), `bringBack body missing exact trailer: ${bb1Body}`)

eq(showText(r1.bare, "ichor/q7:edit.txt"), "line one\nquest value\nline three\n", "quest edit.txt must be back on branch")
eq(showText(r1.bare, "ichor/q7:added.txt"), "brand new text\n", "quest added.txt must be back on branch")
need(!gitExists(r1.bare, "ichor/q7:delete-me.txt"), "quest deletion of delete-me.txt must be back on branch")
need(!gitExists(r1.bare, "ichor/q7:delete-me.bin"), "quest deletion of delete-me.bin must be back on branch")
bytesEq(showBytes(r1.bare, "ichor/q7:asset.bin"), binAfter, "quest asset.bin must be back byte-for-byte")
bytesEq(showBytes(r1.bare, "ichor/q7:added.bin"), binAdded, "quest added.bin must be back byte-for-byte")
eq(bb1.files.sort().join(","), "added.bin,added.txt,asset.bin,delete-me.bin,delete-me.txt,edit.txt", "bringBack must report all quest files")

// Verify joining main into the brought-back quest branch raises a normal conflict instead of silently dropping quest work.
gitCmd(["fetch", "-q", "origin"], r1.work)
gitCmd(["checkout", "-q", "-B", "verify-merge", "origin/ichor/q7"], r1.work)
const mergeCheck = Bun.spawnSync(["git", "merge", "--no-edit", "origin/main"], { cwd: r1.work, stdout: "pipe", stderr: "pipe" })
need(mergeCheck.exitCode !== 0, "Merging conflicting later main into brought-back branch must conflict rather than silently dropping work")
const unmerged = gitCmd(["ls-files", "-u"], r1.work)
need(unmerged.includes("edit.txt") && unmerged.includes("asset.bin"), `Expected conflicts on edit.txt and asset.bin, got: ${unmerged}`)
gitCmd(["merge", "--abort"], r1.work)

// --- 4. bringBack twice (and again after a repair commit on the branch) ---
const bb1Again = await bringBack(r1.project, { branch: "ichor/q7", back: back1, n: 7, title: trickyTitle })
need("head" in bb1Again, `Second bringBack failed: ${JSON.stringify(bb1Again)}`)
eq(bb1Again.head, bb1.head, "Second bringBack must return the same head and do nothing")
eq(refHead(r1.bare, "ichor/q7"), bb1.head, "Second bringBack must not add another commit")

// Repair commit on top of ichor/q7: bringBack again still returns the current head and changes nothing.
gitCmd(["checkout", "-q", "-B", "ichor/q7", "origin/ichor/q7"], r1.work)
writeRel(r1.work, "repair.txt", "repair commit\n")
gitCmd(["add", "-A"], r1.work)
gitCmd(["commit", "-q", "-m", "Repair after takeback"], r1.work)
gitCmd(["push", "-q", "origin", "ichor/q7"], r1.work)
const repairHead = refHead(r1.bare, "ichor/q7")

const bb1AfterRepair = await bringBack(r1.project, { branch: "ichor/q7", back: back1, n: 7, title: trickyTitle })
need("head" in bb1AfterRepair, `bringBack after repair commit failed: ${JSON.stringify(bb1AfterRepair)}`)
eq(bb1AfterRepair.head, repairHead, "bringBack must return current branch head when branch already holds Ichor-Brings-Back")
eq(refHead(r1.bare, "ichor/q7"), repairHead, "bringBack must not modify branch that already has repair commits")

// --- 5. bringBack when branch is gone (creates it) and when branch holds commits back does not (fails, changes nothing) ---
const bbGone = await bringBack(r1.project, { branch: "ichor/q7-gone", back: back1, n: 7, title: "Recreated branch" })
need("head" in bbGone, `bringBack for missing branch must create it: ${JSON.stringify(bbGone)}`)
eq(refHead(r1.bare, "ichor/q7-gone"), bbGone.head, "Missing quest branch must be created at bringBack head")
eq(showText(r1.bare, "ichor/q7-gone:edit.txt"), "line one\nquest value\nline three\n", "Recreated branch must hold quest work")

gitCmd(["checkout", "-q", "-B", "ichor/q7-diverged", from1], r1.work)
writeRel(r1.work, "unmerged-extra.txt", "only on diverged branch\n")
gitCmd(["add", "-A"], r1.work)
gitCmd(["commit", "-q", "-m", "Unmerged commit not in back"], r1.work)
gitCmd(["push", "-q", "origin", "ichor/q7-diverged"], r1.work)
const divergedBefore = refHead(r1.bare, "ichor/q7-diverged")

const bbDiverged = await bringBack(r1.project, { branch: "ichor/q7-diverged", back: back1, n: 7, title: "Diverged" })
need("why" in bbDiverged && bbDiverged.why === "failed", `bringBack on diverged branch must say failed: ${JSON.stringify(bbDiverged)}`)
eq(refHead(r1.bare, "ichor/q7-diverged"), divergedBefore, "Failed bringBack must leave diverged branch unchanged")
assertCloneClean(r1.project.id)

// --- 6. Main moved with another file (both before takeBack and mid-flight during push retry) ---
const r2 = makeRepo("moved", {
  "feature.txt": "before\n",
  "other.txt": "other v0\n",
})
const from2 = mainHead(r2.bare)

gitCmd(["checkout", "-q", "-b", "ichor/q8"], r2.work)
writeRel(r2.work, "feature.txt", "quest change\n")
gitCmd(["add", "-A"], r2.work)
gitCmd(["commit", "-q", "-m", "Quest 8"], r2.work)
const commit2 = gitCmd(["rev-parse", "HEAD"], r2.work).trim()
gitCmd(["push", "-q", "-u", "origin", "ichor/q8"], r2.work)
gitCmd(["push", "-q", "origin", `${commit2}:refs/heads/main`], r2.work)

// Another commit on main touching a different file BEFORE takeBack.
gitCmd(["checkout", "-q", "main"], r2.work)
gitCmd(["pull", "-q", "--ff-only", "origin", "main"], r2.work)
writeRel(r2.work, "other.txt", "other v1\n")
gitCmd(["add", "-A"], r2.work)
gitCmd(["commit", "-q", "-m", "Other work on main"], r2.work)
gitCmd(["push", "-q", "origin", "main"], r2.work)
const beforeRaceMain = mainHead(r2.bare)

// Prepare a concurrent commit (touching race.txt) that a one-shot pre-receive hook advances main to on attempt 1.
writeRel(r2.work, "race.txt", "pushed while takeBack was running\n")
gitCmd(["add", "-A"], r2.work)
gitCmd(["commit", "-q", "-m", "Mid-flight move on main"], r2.work)
const raceCommit = gitCmd(["rev-parse", "HEAD"], r2.work).trim()
gitCmd(["push", "-q", "origin", `${raceCommit}:refs/heads/race-staging`], r2.work)

const hookFlag = `${root}/r2-hook-fired`
const hookPath = `${r2.bare}/hooks/pre-receive`
writeFileSync(hookPath, `#!/usr/bin/env bash
set -e
if [ ! -f "${hookFlag}" ]; then
  touch "${hookFlag}"
  env -u GIT_QUARANTINE_PATH -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES git --git-dir "${r2.bare}" update-ref refs/heads/main "${raceCommit}" "${beforeRaceMain}"
  echo "Simulated concurrent move of main on attempt 1" >&2
  exit 1
fi
`)
chmodSync(hookPath, 0o755)

const tb2 = await takeBack(r2.project, { from: from2, commit: commit2, n: 8, title: "Moved main" })
need("back" in tb2, `takeBack when main moved before and during push must succeed: ${JSON.stringify(tb2)}`)
need(existsSync(hookFlag), "One-shot hook must have fired to exercise the retry loop")
eq(mainHead(r2.bare), tb2.back, "main must point to retried takeBack commit")
need(isAncestor(r2.bare, raceCommit, tb2.back), "takeBack must be based on the newly moved main (no force)")
eq(showText(r2.bare, "main:feature.txt"), "before\n", "feature.txt must be reverted")
eq(showText(r2.bare, "main:other.txt"), "other v1\n", "other.txt from earlier main move must remain")
eq(showText(r2.bare, "main:race.txt"), "pushed while takeBack was running\n", "race.txt from mid-flight main move must remain")
assertCloneClean(r2.project.id)

// --- 7. Conflict when somebody changed the same place on main (main unchanged, clone clean) ---
const r3 = makeRepo("conflict", {
  "shared.txt": "v0\n",
})
const from3 = mainHead(r3.bare)

writeRel(r3.work, "shared.txt", "quest version\n")
gitCmd(["add", "-A"], r3.work)
gitCmd(["commit", "-q", "-m", "Quest 9"], r3.work)
gitCmd(["push", "-q", "origin", "main"], r3.work)
const commit3 = mainHead(r3.bare)

writeRel(r3.work, "shared.txt", "later conflicting version\n")
gitCmd(["add", "-A"], r3.work)
gitCmd(["commit", "-q", "-m", "Later change to same line"], r3.work)
gitCmd(["push", "-q", "origin", "main"], r3.work)
const headBeforeConflict = mainHead(r3.bare)

const tb3 = await takeBack(r3.project, { from: from3, commit: commit3, n: 9, title: "Conflict quest" })
need("why" in tb3 && tb3.why === "conflict", `Expected conflict, got ${JSON.stringify(tb3)}`)
eq(mainHead(r3.bare), headBeforeConflict, "Conflict must leave remote main completely unchanged")
eq(showText(r3.bare, "main:shared.txt"), "later conflicting version\n", "Conflicting main content must be untouched")
assertCloneClean(r3.project.id)

// --- 8. Missing/invalid from -> unknown, empty diff -> empty, unready git -> waits ---
const missingFrom = await takeBack(r3.project, { from: undefined, commit: commit3, n: 9, title: "Missing from" })
need("why" in missingFrom && missingFrom.why === "unknown", `Missing from must return unknown: ${JSON.stringify(missingFrom)}`)

const emptyFrom = await takeBack(r3.project, { from: "", commit: commit3, n: 9, title: "Empty from" })
need("why" in emptyFrom && emptyFrom.why === "unknown", `Empty from must return unknown: ${JSON.stringify(emptyFrom)}`)

const notInRepo = await takeBack(r3.project, { from: "0000000000000000000000000000000000000000", commit: commit3, n: 9, title: "Not in repo" })
need("why" in notInRepo && notInRepo.why === "unknown", `Unknown from SHA must return unknown: ${JSON.stringify(notInRepo)}`)

const equalFrom = await takeBack(r3.project, { from: commit3, commit: commit3, n: 9, title: "Equal" })
need("why" in equalFrom && equalFrom.why === "unknown", `from === commit must return unknown: ${JSON.stringify(equalFrom)}`)

const notAncestor = await takeBack(r3.project, { from: headBeforeConflict, commit: commit3, n: 9, title: "Not ancestor" })
need("why" in notAncestor && notAncestor.why === "unknown", `from not ancestor of commit must return unknown: ${JSON.stringify(notAncestor)}`)

// Empty commit range -> empty
gitCmd(["commit", "--allow-empty", "-q", "-m", "Empty quest"], r3.work)
gitCmd(["push", "-q", "origin", "main"], r3.work)
const emptyCommit = mainHead(r3.bare)
const tbEmpty = await takeBack(r3.project, { from: headBeforeConflict, commit: emptyCommit, n: 10, title: "Empty" })
need("why" in tbEmpty && tbEmpty.why === "empty", `Empty diff must return empty: ${JSON.stringify(tbEmpty)}`)
eq(mainHead(r3.bare), emptyCommit, "Empty takeBack must not change main")

// Missing/unknown back for bringBack -> unknown
const bbUnknown = await bringBack(r3.project, { branch: "ichor/q9", back: "0000000000000000000000000000000000000000", n: 9, title: "Missing back" })
need("why" in bbUnknown && bbUnknown.why === "unknown", `Unknown back must return unknown: ${JSON.stringify(bbUnknown)}`)

// No own server allowed -> waits
const noServerProject = store.save("project", {
  ...r3.project,
  id: "tb-no-server",
  rule: "only",
  servers: [],
})
const tbWaits = await takeBack(noServerProject, { from: from3, commit: commit3, n: 9, title: "Waits" })
need("why" in tbWaits && tbWaits.why === "waits", `Unready git must return waits for takeBack: ${JSON.stringify(tbWaits)}`)
const bbWaits = await bringBack(noServerProject, { branch: "ichor/q9", back: back1, n: 9, title: "Waits" })
need("why" in bbWaits && bbWaits.why === "waits", `Unready git must return waits for bringBack: ${JSON.stringify(bbWaits)}`)

console.log("All takeback tests passed (text/binary add/modify/delete, earlier commits intact, idempotent double takeBack & bringBack, moved main + mid-flight retry, conflict leaves main & clone clean, unknown/empty/waits, bringBack after conflicting main change, missing & diverged branches, quotes & dollar signs in title, zero force pushes).")
process.exit(0)
