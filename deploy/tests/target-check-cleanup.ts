/**
 * Isolated Git regression tests for exact-branch worktree cleanup in src/cleanup.ts:
 * - runs in a child process with throwaway HOME, ICHOR_HOME, T3CODE_HOME and no TS_KEY
 * - compatible with the pre-change runWorktreeCleanup API so the before proof shows broad selection
 * - covers both allowed check branches, siblings, near matches, invalid pairs rejected before Git,
 *   dirty/untracked/ignored private files, locks, unsettled branches, boundary checks, uncertain reflogs,
 *   changed history, absent targets, repeated calls, and inspection failures distinguishable from absence
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Server } from "../../src/types.ts"
import { spawnGroup, tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const root = process.env.ICHOR_TARGET_CHECK_ROOT
if (!root) {
  const track = tracker()
  const tmp = realpathSync(mkdtempSync("/tmp/ichor-target-check-"))
  track.addDir(tmp)
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: `${tmp}/ichor-data`,
    T3CODE_HOME: `${tmp}/t3`,
    ICHOR_TEST: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    ICHOR_TARGET_CHECK_ROOT: tmp,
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

need(process.env.HOME === root && root.includes("ichor-target-check-"), "HOME is not isolated.")
need(process.env.ICHOR_HOME === `${root}/ichor-data`, "ICHOR_HOME is not isolated.")
need(process.env.T3CODE_HOME === `${root}/t3`, "T3CODE_HOME is not isolated.")
need(!process.env.TS_KEY && !process.env.TS_KEY_FILE, "TS_KEY must be unset.")

writeFileSync(
  `${root}/.gitconfig`,
  "[user]\n\tname = Ichor Target Check\n\temail = target-check@localhost\n[init]\n\tdefaultBranch = main\n",
)

const t3Worktrees = `${root}/t3/worktrees`
mkdirSync(t3Worktrees, { recursive: true })
mkdirSync(`${root}/ichor/projects`, { recursive: true })

// Import only symbols that also exist on the old branch so the before proof runs the fixture.
const { runWorktreeCleanup } = await import("../../src/cleanup.ts")

const Q7_BRANCH = "ichor/q7-3-check-1si6m"
const Q8_BRANCH = "ichor/q8-1-check-3ejcj"
const localServer: Server = { id: "local", ssh: null, on: true }

function chmodPath(path: string, mode: string) {
  const r = Bun.spawnSync(["chmod", mode, path], { stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) {
    throw new Error(`chmod ${mode} ${path} failed: ${new TextDecoder().decode(r.stderr).trim()}`)
  }
}

function canDenyReadByChmod(): boolean {
  const probeFile = `${root}/chmod-probe-file`
  const probeDir = `${root}/chmod-probe-dir`
  writeFileSync(probeFile, "probe\n")
  mkdirSync(probeDir, { recursive: true })
  chmodPath(probeFile, "000")
  chmodPath(probeDir, "000")
  try {
    let fileBlocked = false
    try {
      readFileSync(probeFile)
    } catch {
      fileBlocked = true
    }
    const bashFile = Bun.spawnSync(["bash", "-c", '[ -r "$1" ]', "_", probeFile], { stdout: "pipe", stderr: "pipe" })
    const bashDir = Bun.spawnSync(["bash", "-c", '[ -r "$1" ] && [ -x "$1" ]', "_", probeDir], { stdout: "pipe", stderr: "pipe" })
    return fileBlocked && bashFile.exitCode !== 0 && bashDir.exitCode !== 0
  } finally {
    if (existsSync(probeFile)) chmodSync(probeFile, 0o600)
    if (existsSync(probeDir)) chmodSync(probeDir, 0o700)
    rmSync(probeFile, { force: true })
    rmSync(probeDir, { recursive: true, force: true })
  }
}

const chmodBlocksRead = canDenyReadByChmod()

function git(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const out = new TextDecoder().decode(r.stdout)
  const err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(err || out).trim()}`)
  return out.trim()
}

function hasBranch(projDir: string, branch: string): boolean {
  const r = Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: projDir,
    stdout: "pipe",
    stderr: "pipe",
  })
  return r.exitCode === 0
}

type Fixture = {
  id: string
  bareDir: string
  projDir: string
  originMain: string
  offOrigin: string
  offOriginEmpty: string
}

let repoSeq = 0
function makeRepo(name: string): Fixture {
  const id = `${name}-${++repoSeq}`
  const bareDir = `${root}/origins/${id}.git`
  const seedDir = `${root}/seeds/${id}`
  const projDir = `${root}/ichor/projects/${id}`
  mkdirSync(dirname(bareDir), { recursive: true })
  mkdirSync(dirname(seedDir), { recursive: true })
  mkdirSync(dirname(projDir), { recursive: true })

  git(["init", "--bare", "-q", "-b", "main", bareDir])
  git(["init", "-q", "-b", "main", seedDir])
  git(["remote", "add", "origin", bareDir], seedDir)
  writeFileSync(join(seedDir, "README.md"), "# Fixture\n")
  writeFileSync(join(seedDir, ".gitignore"), "node_modules/\n*.db*\n.env\n.env.*\n")
  git(["add", "."], seedDir)
  git(["commit", "-q", "-m", "initial commit"], seedDir)
  const originMain = git(["rev-parse", "HEAD"], seedDir)
  git(["push", "-q", "origin", "HEAD:main"], seedDir)

  git(["clone", "-q", bareDir, projDir])

  // Create an off-origin commit C and an empty follow-up commit C2 (same tree) not on any origin branch.
  git(["checkout", "-q", "--detach", "origin/main"], projDir)
  writeFileSync(join(projDir, "off-origin.txt"), "only local check commit\n")
  git(["add", "off-origin.txt"], projDir)
  git(["commit", "-q", "-m", "off-origin base"], projDir)
  const offOrigin = git(["rev-parse", "HEAD"], projDir)
  git(["commit", "-q", "--allow-empty", "-m", "off-origin empty child"], projDir)
  const offOriginEmpty = git(["rev-parse", "HEAD"], projDir)
  git(["checkout", "-q", "main"], projDir)

  return { id, bareDir, projDir, originMain, offOrigin, offOriginEmpty }
}

function addWt(projDir: string, branch: string, folderName: string, startPoint: string, baseDir = t3Worktrees): string {
  const wtPath = join(baseDir, folderName)
  mkdirSync(dirname(wtPath), { recursive: true })
  git(["worktree", "add", "-q", "-b", branch, wtPath, startPoint], projDir)
  return wtPath
}

function headLogPath(wtPath: string): string {
  return git(["rev-parse", "--path-format=absolute", "--git-path", "logs/HEAD"], wtPath)
}

function expectKept(
  res: Awaited<ReturnType<typeof runWorktreeCleanup>>,
  wtPath: string,
  whyPattern: RegExp,
  final: boolean,
  label: string,
) {
  need(res.ok, `${label}: expected ok:true, got ${JSON.stringify(res)}`)
  need(res.removed.length === 0, `${label}: expected nothing removed, got ${JSON.stringify(res)}`)
  need(res.kept.length === 1, `${label}: expected exactly 1 kept entry, got ${JSON.stringify(res)}`)
  need(res.kept[0]!.path === wtPath, `${label}: expected kept path ${wtPath}, got ${JSON.stringify(res.kept)}`)
  need(whyPattern.test(res.kept[0]!.why), `${label}: expected reason matching ${whyPattern}, got ${JSON.stringify(res.kept)}`)
  need(res.kept[0]!.final === final, `${label}: expected final=${final}, got ${JSON.stringify(res.kept)}`)
  need(existsSync(wtPath), `${label}: worktree folder must survive on disk: ${wtPath}`)
}

// 1. Exact target removal for quest 7 & quest 8 at untouched off-origin commits,
// leaving safe siblings, near matches, wrong quest numbers and unrelated branches intact,
// preserving local branches, and proving a second pass is a harmless no-op.
// (On the old code, exactBranch is ignored and safe quest-7 siblings are also removed.)
{
  const f = makeRepo("exact-scope")
  const wtQ7Target = addWt(f.projDir, Q7_BRANCH, `${f.id}-q7-target`, f.offOrigin)
  const wtQ7SiblingOrigin = addWt(f.projDir, "ichor/q7-1-sibling", `${f.id}-q7-sib-origin`, "origin/main")
  const wtQ7SiblingCheck = addWt(f.projDir, "ichor/q7-4-check-other", `${f.id}-q7-sib-check`, f.offOrigin)
  const wtQ7Plan = addWt(f.projDir, "ichor/q7-plan-1", `${f.id}-q7-plan`, f.offOrigin)
  const wtQ7NearLonger = addWt(f.projDir, `${Q7_BRANCH}-extra`, `${f.id}-q7-near-long`, "origin/main")
  const wtQ7NearShorter = addWt(f.projDir, "ichor/q7-3-check-1si6", `${f.id}-q7-near-short`, "origin/main")
  const wtQ7NearSuffix = addWt(f.projDir, `${Q7_BRANCH}2`, `${f.id}-q7-near-suffix`, "origin/main")
  const wtQ8Target = addWt(f.projDir, Q8_BRANCH, `${f.id}-q8-target`, f.offOrigin)
  const wtQ8SiblingOrigin = addWt(f.projDir, "ichor/q8-2-sibling", `${f.id}-q8-sib-origin`, "origin/main")
  const wtQ8NearLonger = addWt(f.projDir, `${Q8_BRANCH}-extra`, `${f.id}-q8-near-long`, "origin/main")
  const wtQ70 = addWt(f.projDir, "ichor/q70-3-check-1si6m", `${f.id}-q70`, "origin/main")
  const wtGod = addWt(f.projDir, "ichor/god-1", `${f.id}-god`, "origin/main")
  const wtCare = addWt(f.projDir, "ichor/care-1", `${f.id}-care`, "origin/main")

  // node_modules inside an eligible untouched check worktree may still go.
  mkdirSync(join(wtQ7Target, "node_modules/pkg"), { recursive: true })
  writeFileSync(join(wtQ7Target, "node_modules/pkg/index.js"), "export default 1\n")

  const res7 = await runWorktreeCleanup(localServer, f.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  need(res7.ok, `q7 exact cleanup failed: ${JSON.stringify(res7)}`)
  need(res7.kept.length === 0, `q7 exact cleanup should keep nothing, got ${JSON.stringify(res7)}`)
  need(
    res7.removed.length === 1 && res7.removed[0]!.branch === Q7_BRANCH && res7.removed[0]!.path === wtQ7Target,
    `q7 exact cleanup must remove only ${Q7_BRANCH}, got ${JSON.stringify(res7.removed)}`,
  )
  need(!existsSync(wtQ7Target), "q7 exact target folder must be removed.")
  need(hasBranch(f.projDir, Q7_BRANCH), "q7 exact branch must survive worktree removal.")

  for (const [label, wtPath] of [
    ["safe q7 sibling on origin", wtQ7SiblingOrigin],
    ["safe q7 untouched check sibling", wtQ7SiblingCheck],
    ["safe q7 untouched plan sibling", wtQ7Plan],
    ["q7 near match (longer)", wtQ7NearLonger],
    ["q7 near match (shorter)", wtQ7NearShorter],
    ["q7 near match (suffix)", wtQ7NearSuffix],
    ["q8 exact target during q7 pass", wtQ8Target],
    ["q8 sibling", wtQ8SiblingOrigin],
    ["q8 near match", wtQ8NearLonger],
    ["q70 wrong quest number", wtQ70],
    ["god branch", wtGod],
    ["care branch", wtCare],
  ] as const) {
    need(existsSync(wtPath), `${label} must survive q7 exact cleanup: ${wtPath}`)
  }

  // Second call for q7 is a harmless no-op.
  const res7Again = await runWorktreeCleanup(localServer, f.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  need(res7Again.ok && res7Again.removed.length === 0 && res7Again.kept.length === 0, `q7 second pass must be empty ok, got ${JSON.stringify(res7Again)}`)
  need(hasBranch(f.projDir, Q7_BRANCH), "q7 branch must still survive after second pass.")

  // Now run exact cleanup for quest 8.
  const res8 = await runWorktreeCleanup(localServer, f.id, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  need(res8.ok && res8.kept.length === 0, `q8 exact cleanup failed: ${JSON.stringify(res8)}`)
  need(
    res8.removed.length === 1 && res8.removed[0]!.branch === Q8_BRANCH && res8.removed[0]!.path === wtQ8Target,
    `q8 exact cleanup must remove only ${Q8_BRANCH}, got ${JSON.stringify(res8.removed)}`,
  )
  need(!existsSync(wtQ8Target), "q8 exact target folder must be removed.")
  need(hasBranch(f.projDir, Q8_BRANCH), "q8 exact branch must survive worktree removal.")
  for (const wtPath of [wtQ7SiblingOrigin, wtQ7SiblingCheck, wtQ7Plan, wtQ7NearLonger, wtQ7NearShorter, wtQ7NearSuffix, wtQ8SiblingOrigin, wtQ8NearLonger, wtQ70, wtGod, wtCare]) {
    need(existsSync(wtPath), `Unrelated/sibling worktree must survive q8 exact cleanup: ${wtPath}`)
  }

  // Second call for q8 is a harmless no-op.
  const res8Again = await runWorktreeCleanup(localServer, f.id, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  need(res8Again.ok && res8Again.removed.length === 0 && res8Again.kept.length === 0, `q8 second pass must be empty ok, got ${JSON.stringify(res8Again)}`)
  need(hasBranch(f.projDir, Q8_BRANCH), "q8 branch must still survive after second pass.")

  // Omitted exactBranch preserves broad quest-mode behavior.
  const res7Broad = await runWorktreeCleanup(localServer, f.id, { mode: "quest", questN: 7 })
  need(res7Broad.ok, `Broad q7 cleanup without exactBranch failed: ${JSON.stringify(res7Broad)}`)
  for (const wtPath of [wtQ7SiblingOrigin, wtQ7SiblingCheck, wtQ7Plan, wtQ7NearLonger, wtQ7NearShorter, wtQ7NearSuffix]) {
    need(!existsSync(wtPath), `Broad q7 cleanup without exactBranch should remove ${wtPath}`)
  }
  for (const wtPath of [wtQ8SiblingOrigin, wtQ8NearLonger, wtQ70, wtGod, wtCare]) {
    need(existsSync(wtPath), `Broad q7 cleanup must still leave non-q7 worktree ${wtPath}`)
  }
}

// 2. Reject every disallowed (questN, exactBranch) pair before running Git.
{
  const f = makeRepo("invalid-pairs")
  const wtQ7 = addWt(f.projDir, Q7_BRANCH, `${f.id}-q7`, f.offOrigin)
  const wtQ8 = addWt(f.projDir, Q8_BRANCH, `${f.id}-q8`, f.offOrigin)
  // Break origin so any Git fetch attempt would fail with a Git error rather than pre-Git validation.
  git(["remote", "set-url", "origin", `${root}/origins/does-not-exist.git`], f.projDir)

  const badPairs: Array<[number, string, string]> = [
    [7, Q8_BRANCH, "swapped q7 with q8 branch"],
    [8, Q7_BRANCH, "swapped q8 with q7 branch"],
    [9, Q7_BRANCH, "wrong quest number 9"],
    [70, Q7_BRANCH, "wrong quest number 70"],
    [7, `${Q7_BRANCH}-extra`, "near match with suffix"],
    [7, "ichor/q7-3-check-1si6", "near match truncated"],
    [7, "ichor/q7-4-check-other", "other q7 check branch"],
    [8, `${Q8_BRANCH}-2`, "q8 near match"],
    [7, `refs/heads/${Q7_BRANCH}`, "full ref instead of short branch"],
    [7, "", "empty exactBranch string"],
    [8, `${Q8_BRANCH} `, "trailing whitespace"],
  ]
  for (const [questN, exactBranch, label] of badPairs) {
    const res = await runWorktreeCleanup(localServer, f.id, { mode: "quest", questN, exactBranch })
    need(!res.ok, `${label}: expected ok:false, got ${JSON.stringify(res)}`)
    need(res.removed.length === 0 && res.kept.length === 0, `${label}: expected empty removed/kept, got ${JSON.stringify(res)}`)
    need(/invalid exact check branch/i.test(res.err ?? ""), `${label}: expected pre-Git validation error, got ${JSON.stringify(res)}`)
  }
  need(existsSync(wtQ7) && existsSync(wtQ8), "Disallowed pairs must never remove either exact target.")
}

// 3. Safety gates on exact targets: dirty tracked, untracked (with showUntrackedFiles=no),
// ignored private .env files, locked, unsettled, and outside worktree boundary.
{
  // Dirty tracked file
  const fDirty = makeRepo("dirty")
  const wtDirty = addWt(fDirty.projDir, Q7_BRANCH, `${fDirty.id}-wt`, fDirty.offOrigin)
  writeFileSync(join(wtDirty, "README.md"), "# Modified\n")
  const rDirty = await runWorktreeCleanup(localServer, fDirty.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rDirty, wtDirty, /uncommitted/i, true, "dirty tracked file")

  // Untracked file even when status.showUntrackedFiles=no
  const fUntracked = makeRepo("untracked")
  git(["config", "status.showUntrackedFiles", "no"], fUntracked.projDir)
  const wtUntracked = addWt(fUntracked.projDir, Q8_BRANCH, `${fUntracked.id}-wt`, fUntracked.offOrigin)
  writeFileSync(join(wtUntracked, "notes.tmp"), "unsaved notes\n")
  const rUntracked = await runWorktreeCleanup(localServer, fUntracked.id, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  expectKept(rUntracked, wtUntracked, /uncommitted/i, true, "untracked file")

  // Ignored private .env file at root and nested .env.local
  const fEnv = makeRepo("env")
  const wtEnv = addWt(fEnv.projDir, Q7_BRANCH, `${fEnv.id}-wt`, fEnv.offOrigin)
  writeFileSync(join(wtEnv, ".env"), "SECRET_TOKEN=keep-me\n")
  const rEnv = await runWorktreeCleanup(localServer, fEnv.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rEnv, wtEnv, /\.env/i, true, "ignored root .env")

  const fNestedEnv = makeRepo("nested-env")
  const wtNestedEnv = addWt(fNestedEnv.projDir, Q8_BRANCH, `${fNestedEnv.id}-wt`, fNestedEnv.offOrigin)
  mkdirSync(join(wtNestedEnv, "sub"), { recursive: true })
  writeFileSync(join(wtNestedEnv, "sub/.env.local"), "PRIVATE_KEY=1\n")
  const rNestedEnv = await runWorktreeCleanup(localServer, fNestedEnv.id, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  expectKept(rNestedEnv, wtNestedEnv, /\.env/i, true, "ignored nested .env.local")

  // Ignored nonempty database at root (private.db) and nested WAL file (*.db* in .gitignore)
  const fDb = makeRepo("private-db")
  const wtDb = addWt(fDb.projDir, Q7_BRANCH, `${fDb.id}-wt`, fDb.offOrigin)
  writeFileSync(join(wtDb, "private.db"), "sqlite-private-data\n")
  const rDb = await runWorktreeCleanup(localServer, fDb.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rDb, wtDb, /ignored private file/i, true, "ignored nonempty private.db")
  need(existsSync(join(wtDb, "private.db")), "ignored private.db must survive on disk.")

  const fNestedDb = makeRepo("nested-db")
  const wtNestedDb = addWt(fNestedDb.projDir, Q8_BRANCH, `${fNestedDb.id}-wt`, fNestedDb.offOrigin)
  mkdirSync(join(wtNestedDb, "data"), { recursive: true })
  writeFileSync(join(wtNestedDb, "data/state.db-wal"), "wal-data\n")
  const rNestedDb = await runWorktreeCleanup(localServer, fNestedDb.id, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  expectKept(rNestedDb, wtNestedDb, /ignored private file/i, true, "ignored nested database file")
  need(existsSync(join(wtNestedDb, "data/state.db-wal")), "ignored nested database file must survive on disk.")

  // Other ignored private file (via .git/info/exclude) outside disposable node_modules/
  const fExclude = makeRepo("exclude-private")
  const wtExclude = addWt(fExclude.projDir, Q7_BRANCH, `${fExclude.id}-wt`, fExclude.offOrigin)
  mkdirSync(join(fExclude.projDir, ".git/info"), { recursive: true })
  writeFileSync(join(fExclude.projDir, ".git/info/exclude"), "local.secret\n")
  writeFileSync(join(wtExclude, "local.secret"), "do-not-delete\n")
  const rExclude = await runWorktreeCleanup(localServer, fExclude.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rExclude, wtExclude, /ignored private file/i, true, "git-excluded private file")
  need(existsSync(join(wtExclude, "local.secret")), "git-excluded private file must survive on disk.")

  // Locked worktree
  const fLocked = makeRepo("locked")
  const wtLocked = addWt(fLocked.projDir, Q7_BRANCH, `${fLocked.id}-wt`, fLocked.offOrigin)
  git(["worktree", "lock", wtLocked], fLocked.projDir)
  const rLocked = await runWorktreeCleanup(localServer, fLocked.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rLocked, wtLocked, /locked/i, true, "locked worktree")

  // Unsettled branch (retryable, final:false)
  const fUnsettled = makeRepo("unsettled")
  const wtUnsettled = addWt(fUnsettled.projDir, Q8_BRANCH, `${fUnsettled.id}-wt`, fUnsettled.offOrigin)
  const rUnsettled = await runWorktreeCleanup(localServer, fUnsettled.id, {
    mode: "quest",
    questN: 8,
    unsettled: [Q8_BRANCH],
    exactBranch: Q8_BRANCH,
  })
  expectKept(rUnsettled, wtUnsettled, /not settled/i, false, "unsettled branch")

  // Outside real-path boundary (sibling prefix directory outside t3/worktrees/)
  const fOutside = makeRepo("outside")
  const wtOutside = addWt(fOutside.projDir, Q7_BRANCH, `${fOutside.id}-wt`, fOutside.offOrigin, `${root}/t3/worktrees-sibling`)
  const rOutside = await runWorktreeCleanup(localServer, fOutside.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rOutside, wtOutside, /outside/i, true, "outside worktree boundary")
}

// 4. Uncertain reflogs and changed history on exact targets must fail closed.
{
  // Missing HEAD reflog
  const fNoLog = makeRepo("reflog-missing")
  const wtNoLog = addWt(fNoLog.projDir, Q7_BRANCH, `${fNoLog.id}-wt`, fNoLog.offOrigin)
  rmSync(headLogPath(wtNoLog), { force: true })
  const rNoLog = await runWorktreeCleanup(localServer, fNoLog.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rNoLog, wtNoLog, /not on origin/i, true, "missing HEAD reflog")

  // Empty HEAD reflog
  const fEmptyLog = makeRepo("reflog-empty")
  const wtEmptyLog = addWt(fEmptyLog.projDir, Q8_BRANCH, `${fEmptyLog.id}-wt`, fEmptyLog.offOrigin)
  writeFileSync(headLogPath(wtEmptyLog), "")
  const rEmptyLog = await runWorktreeCleanup(localServer, fEmptyLog.id, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  expectKept(rEmptyLog, wtEmptyLog, /not on origin/i, true, "empty HEAD reflog")

  // Corrupt line appended to HEAD reflog
  const fCorruptLog = makeRepo("reflog-corrupt")
  const wtCorruptLog = addWt(fCorruptLog.projDir, Q7_BRANCH, `${fCorruptLog.id}-wt`, fCorruptLog.offOrigin)
  const corruptLogFile = headLogPath(wtCorruptLog)
  writeFileSync(corruptLogFile, `${readFileSync(corruptLogFile, "utf8")}not-a-valid-reflog-entry\n`)
  const rCorruptLog = await runWorktreeCleanup(localServer, fCorruptLog.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rCorruptLog, wtCorruptLog, /not on origin/i, true, "corrupt HEAD reflog")

  // Truncated/expired HEAD reflog (oldest entry does not start with all-zero OID)
  const fTruncLog = makeRepo("reflog-truncated")
  const wtTruncLog = addWt(fTruncLog.projDir, Q8_BRANCH, `${fTruncLog.id}-wt`, fTruncLog.offOrigin)
  const truncLogFile = headLogPath(wtTruncLog)
  const firstLine = readFileSync(truncLogFile, "utf8").split("\n").find(Boolean) ?? ""
  const zeros = "0".repeat(fTruncLog.originMain.length)
  need(firstLine.startsWith(`${zeros} `), `Expected initial reflog entry to start with zero OID, got: ${firstLine}`)
  writeFileSync(truncLogFile, `${fTruncLog.originMain}${firstLine.slice(zeros.length)}\n`)
  const rTruncLog = await runWorktreeCleanup(localServer, fTruncLog.id, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  expectKept(rTruncLog, wtTruncLog, /not on origin/i, true, "truncated HEAD reflog")

  // Dangling symlink at HEAD reflog (fails closed regardless of user/capabilities)
  const fSymLog = makeRepo("reflog-symlink")
  const wtSymLog = addWt(fSymLog.projDir, Q7_BRANCH, `${fSymLog.id}-wt`, fSymLog.offOrigin)
  const symLogFile = headLogPath(wtSymLog)
  rmSync(symLogFile, { force: true })
  symlinkSync(`${root}/missing-reflog-target`, symLogFile)
  const rSymLog = await runWorktreeCleanup(localServer, fSymLog.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rSymLog, wtSymLog, /not on origin/i, true, "dangling symlink HEAD reflog")

  // Unreadable HEAD reflog (when the OS enforces chmod 000)
  if (chmodBlocksRead) {
    const fUnreadableLog = makeRepo("reflog-unreadable")
    const wtUnreadableLog = addWt(fUnreadableLog.projDir, Q7_BRANCH, `${fUnreadableLog.id}-wt`, fUnreadableLog.offOrigin)
    const logFile = headLogPath(wtUnreadableLog)
    chmodPath(logFile, "000")
    try {
      const rUnreadableLog = await runWorktreeCleanup(localServer, fUnreadableLog.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
      expectKept(rUnreadableLog, wtUnreadableLog, /not on origin/i, true, "unreadable HEAD reflog")
    } finally {
      if (existsSync(logFile)) chmodSync(logFile, 0o600)
    }
  }

  // Changed history: extra unpushed commit on top
  const fCommit = makeRepo("history-commit")
  const wtCommit = addWt(fCommit.projDir, Q7_BRANCH, `${fCommit.id}-wt`, fCommit.offOrigin)
  writeFileSync(join(wtCommit, "added.txt"), "new local commit\n")
  git(["add", "added.txt"], wtCommit)
  git(["commit", "-q", "-m", "unpushed check edit"], wtCommit)
  const rCommit = await runWorktreeCleanup(localServer, fCommit.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rCommit, wtCommit, /not on origin/i, true, "extra commit in check worktree")

  // Changed history: committed unpushed work then reset back to starting commit
  const fReset = makeRepo("history-reset")
  const wtReset = addWt(fReset.projDir, Q8_BRANCH, `${fReset.id}-wt`, fReset.offOrigin)
  writeFileSync(join(wtReset, "wip.txt"), "dropped commit\n")
  git(["add", "wip.txt"], wtReset)
  git(["commit", "-q", "-m", "temporary unpushed commit"], wtReset)
  git(["reset", "-q", "--hard", fReset.offOrigin], wtReset)
  const rReset = await runWorktreeCleanup(localServer, fReset.id, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  expectKept(rReset, wtReset, /not on origin/i, true, "unpushed commit in reflog after reset")

  // Changed history: external update-ref moved branch while working tree stays clean
  const fMovedRef = makeRepo("history-update-ref")
  const wtMovedRef = addWt(fMovedRef.projDir, Q7_BRANCH, `${fMovedRef.id}-wt`, fMovedRef.offOrigin)
  git(["update-ref", `refs/heads/${Q7_BRANCH}`, fMovedRef.offOriginEmpty], fMovedRef.projDir)
  const rMovedRef = await runWorktreeCleanup(localServer, fMovedRef.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rMovedRef, wtMovedRef, /not on origin/i, true, "externally updated branch ref")
}

// 5. Absent targets vs inspection failures (invalid/corrupt/inaccessible repo, fetch error,
// ambiguous match, uncertain worktree identity, main checkout on exact branch).
{
  // Absent target: valid repo with neither worktree nor branch
  const fAbsent = makeRepo("absent")
  const rAbsent7 = await runWorktreeCleanup(localServer, fAbsent.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  need(rAbsent7.ok && rAbsent7.removed.length === 0 && rAbsent7.kept.length === 0, `Absent target must return empty ok, got ${JSON.stringify(rAbsent7)}`)

  // Absent target: branch exists locally, but no worktree is checked out on it
  git(["branch", Q8_BRANCH, fAbsent.offOrigin], fAbsent.projDir)
  const rAbsent8 = await runWorktreeCleanup(localServer, fAbsent.id, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  need(rAbsent8.ok && rAbsent8.removed.length === 0 && rAbsent8.kept.length === 0, `Branch without worktree must return empty ok, got ${JSON.stringify(rAbsent8)}`)
  need(hasBranch(fAbsent.projDir, Q8_BRANCH), "Branch without worktree must remain untouched.")

  // Invalid repository: directory exists without .git (must NOT appear absent)
  const invalidId = "invalid-non-git"
  mkdirSync(`${root}/ichor/projects/${invalidId}`, { recursive: true })
  const rInvalid = await runWorktreeCleanup(localServer, invalidId, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  need(!rInvalid.ok && Boolean(rInvalid.err), `Non-git project folder must fail closed, got ${JSON.stringify(rInvalid)}`)

  // Corrupt repository: .git directory exists but is not a valid Git repository
  const corruptId = "corrupt-git-dir"
  mkdirSync(`${root}/ichor/projects/${corruptId}/.git`, { recursive: true })
  const rCorrupt = await runWorktreeCleanup(localServer, corruptId, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  need(!rCorrupt.ok && Boolean(rCorrupt.err), `Corrupt .git directory must fail closed, got ${JSON.stringify(rCorrupt)}`)

  // Broken symlink at project repository path (must NOT appear absent regardless of user/capabilities)
  const brokenLinkId = "broken-link-repo"
  symlinkSync(`${root}/missing-repo-target`, `${root}/ichor/projects/${brokenLinkId}`)
  const rBrokenLink = await runWorktreeCleanup(localServer, brokenLinkId, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  need(!rBrokenLink.ok && Boolean(rBrokenLink.err), `Broken symlink project repo must fail closed, got ${JSON.stringify(rBrokenLink)}`)

  // Inaccessible repository (when the OS enforces chmod 000): must NOT appear absent
  if (chmodBlocksRead) {
    const fNoAccess = makeRepo("inaccessible")
    chmodPath(fNoAccess.projDir, "000")
    try {
      const rNoAccess = await runWorktreeCleanup(localServer, fNoAccess.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
      need(!rNoAccess.ok && Boolean(rNoAccess.err), `Inaccessible repository must fail closed, got ${JSON.stringify(rNoAccess)}`)
    } finally {
      if (existsSync(fNoAccess.projDir)) chmodSync(fNoAccess.projDir, 0o700)
    }
  }

  // Incomplete inspection: Git fetch fails -> ok:false and eligible worktree survives
  const fFetchFail = makeRepo("fetch-fail")
  const wtFetchFail = addWt(fFetchFail.projDir, Q7_BRANCH, `${fFetchFail.id}-wt`, fFetchFail.offOrigin)
  git(["remote", "set-url", "origin", `${root}/origins/missing-remote.git`], fFetchFail.projDir)
  const rFetchFail = await runWorktreeCleanup(localServer, fFetchFail.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  need(!rFetchFail.ok && Boolean(rFetchFail.err), `Broken origin fetch must fail closed, got ${JSON.stringify(rFetchFail)}`)
  need(existsSync(wtFetchFail), "Eligible worktree must survive when fetch fails.")

  // Ambiguous match: two worktrees both pointing to refs/heads/ichor/q7-3-check-1si6m
  const fAmb = makeRepo("ambiguous")
  const wtAmb1 = addWt(fAmb.projDir, Q7_BRANCH, `${fAmb.id}-wt1`, fAmb.offOrigin)
  const wtAmb2 = join(t3Worktrees, `${fAmb.id}-wt2`)
  git(["worktree", "add", "-q", "--detach", wtAmb2, fAmb.offOrigin], fAmb.projDir)
  git(["symbolic-ref", "HEAD", `refs/heads/${Q7_BRANCH}`], wtAmb2)
  const rAmb = await runWorktreeCleanup(localServer, fAmb.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  need(!rAmb.ok && /ambiguous/i.test(rAmb.err ?? ""), `Ambiguous worktree match must fail closed, got ${JSON.stringify(rAmb)}`)
  need(existsSync(wtAmb1) && existsSync(wtAmb2), "Ambiguous match must remove neither worktree.")

  // Uncertain worktree identity: worktree folder replaced by a separate standalone Git repo on same branch name
  const fIdentity = makeRepo("identity")
  const wtIdentity = addWt(fIdentity.projDir, Q7_BRANCH, `${fIdentity.id}-wt`, fIdentity.offOrigin)
  rmSync(join(wtIdentity, ".git"), { force: true })
  git(["init", "-q", "-b", Q7_BRANCH], wtIdentity)
  git(["add", "."], wtIdentity)
  git(["commit", "-q", "-m", "separate repo"], wtIdentity)
  const rIdentity = await runWorktreeCleanup(localServer, fIdentity.id, { mode: "quest", questN: 7, exactBranch: Q7_BRANCH })
  expectKept(rIdentity, wtIdentity, /identity is uncertain/i, true, "uncertain worktree repository identity")

  // Main repository folder itself checked out on exact target must never be removed or reported absent
  const fMainOnTarget = makeRepo("main-on-target")
  git(["checkout", "-q", "-b", Q8_BRANCH, fMainOnTarget.offOrigin], fMainOnTarget.projDir)
  const rMain = await runWorktreeCleanup(localServer, fMainOnTarget.id, { mode: "quest", questN: 8, exactBranch: Q8_BRANCH })
  expectKept(rMain, fMainOnTarget.projDir, /main repository/i, true, "main checkout on exact target")
}

console.log("target-check-cleanup: exact-branch worktree cleanup and fail-closed safety checks passed.")
process.exit(0)
