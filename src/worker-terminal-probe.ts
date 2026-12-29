import { commandHistory } from "./background-command-history.ts"
import { ownerTurnHistory } from "./owner-turn-history.ts"
import { repairHistoryProbe, type RepairRun } from "./repair-history-probe.ts"
import { workerProbe, type WorkerProjection } from "./t3-projection.ts"
import { workerEvidence } from "./worker-evidence.ts"

// Share the exact bytes with the immutable writer receipt. Include staged and unstaged versions separately.
function fileVersionScript() {
  return `  git rev-parse HEAD || exit 1
  git ls-files -s -z || exit 1
  git diff --no-ext-diff --no-textconv --binary || exit 1
  git ls-files --others --exclude-standard -z | while IFS= read -r -d '' f; do
    printf '%s\\0' "$f"
    stat -c %f -- "$f"
    if [ -L "$f" ]; then readlink -- "$f"; else [ -f "$f" ] && sha256sum -- "$f" || exit 1; fi
  done`
}
export const fileVersions = fileVersionScript()

// A plain thread show can omit a queued turn behind a failed one.
function turnSnapshot<T>(tools: WorkerProjection, history?: (...args: Parameters<typeof repairHistoryProbe>) => T) {
  const { env, path, open, P } = tools
  const evidence = workerEvidence(tools)
  const { check, id, one, query, record } = evidence
  const thread = id(env.THREAD), branch = id(env.BRANCH), checkout = path.join(env.HOME!, "ichor", "projects", id(env.ID))
  const db = open()
  try {
    const rows = query(db)
    const row = record(one(rows(`SELECT t.payload_json FROM ${P}threads t JOIN projection_projects p ON p.project_id=t.project_id
      WHERE t.thread_id=? AND p.workspace_root=? AND COALESCE(t.deleted_at,'')='' AND COALESCE(p.deleted_at,'')=''`,
      thread, checkout))[0])
    check(row.branch === branch && !row.activeRunId)
    const runs = rows<[string, string]>(`SELECT run_id,status FROM ${P}runs WHERE thread_id=? ORDER BY run_id`, thread)
    if (env.REPORT_QUEUE === "1" && runs.some(([, status]) => status === "queued")) {
      console.log("@queued")
      throw Error()
    }
    check(runs.length && runs.every(([, state]) => ["completed", "cancelled", "interrupted", "failed", "rolled_back"].includes(state)))
    check(!rows(`SELECT 1 FROM ${P}runtime_requests WHERE thread_id=? AND status='pending' LIMIT 1`, thread).length)
    for (const [raw] of rows(`SELECT payload_json FROM ${P}provider_threads WHERE thread_id=?`, thread)) {
      const bg = record(raw).pendingBackgroundTasks
      check(bg == null || bg === 0 || (Array.isArray(bg) && !bg.length))
    }
    const proof = history?.(tools, evidence, rows, row, rows<RepairRun>(`SELECT ordinal,run_id,status,requested_at,completed_at
      FROM ${P}runs WHERE thread_id=? ORDER BY ordinal`, thread))
    return { evidence, checkout, branch, runs, row, tree: id(row.worktreePath), proof }
  } finally { db.close() }
}

function verifyOwnerTurns(tools: WorkerProjection) {
  const { evidence, proof } = turnSnapshot(tools, ownerTurnHistory)
  console.log("@turns", evidence.sha(evidence.receiptBytes(proof)).slice(0, 16))
}
export const accountedTurns = workerProbe(verifyOwnerTurns, workerEvidence, turnSnapshot, ownerTurnHistory)

function verifyTerminal(tools: WorkerProjection, history?: (...args: Parameters<typeof repairHistoryProbe>) => string) {
  const { env, fs, path } = tools
  const { evidence, checkout, branch, runs, tree, proof } = turnSnapshot(tools, history)
  const { check, same, sha, receiptBytes, command } = evidence
  const git = (...args: string[]) => command(["git", ...args], tree, 2000).trim()
  check((!env.VERIFY_WORK || same(tree, env.VERIFY_WORK)) && fs.realpathSync(tree) !== fs.realpathSync(checkout) &&
    git("symbolic-ref", "HEAD") === "refs/heads/" + branch &&
    same(git("rev-parse", "--path-format=absolute", "--git-common-dir"), path.join(checkout, ".git")))
  // Hash on the worker. Only the digest goes over the transport.
  const script = `set -eo pipefail
export GIT_OPTIONAL_LOCKS=0
{
${fileVersionScript()}
} | sha256sum`
  const versions = command(["bash", "-c", script], tree, 20_000).split(" ")[0]!
  check(/^[0-9a-f]{64}$/.test(versions))
  console.log("@terminal", sha(receiptBytes(proof ? [runs, versions, proof] : [runs, versions])).slice(0, 16))
}

export function commandTerminal(parse: typeof import("./t3.ts").answer) {
  function verifyCommand(tools: WorkerProjection) {
    verifyTerminal(tools, (...args) => commandHistory(answer, ...args))
  }
  const answer = parse
  return workerProbe(verifyCommand, workerEvidence, turnSnapshot, fileVersionScript, verifyTerminal, commandHistory, answer)
}

// A settled builder may have lost its worktree before a repair offer was made.
// This receipt does not authorize parking, an interruption or a retry of a submitted turn.
function verifyCleared(tools: WorkerProjection) {
  const { path, env } = tools
  const { evidence, checkout, branch, row, tree, runs } = turnSnapshot(tools)
  const { check, absent, command, id, sha, receiptBytes } = evidence
  const commit = id(env.COMMIT), ref = "refs/heads/" + branch
  check(row.settledAt && tree === env.WORK && path.isAbsolute(tree) && runs.every(([, state]) => state === "completed"))
  absent(tree)
  const git = (...args: string[]) => command(["git", ...args], checkout, 5000).trim()
  check(git("rev-parse", "--verify", ref) === commit && !git("worktree", "list", "--porcelain").split("\n").includes("branch " + ref))
  console.log("@cleared", sha(receiptBytes([runs, row.settledAt, tree, commit])).slice(0, 16))
}

function verifyRepair(tools: WorkerProjection) {
  const { env, path, fs } = tools
  const { evidence, checkout, branch, tree, proof } = turnSnapshot(tools, repairHistoryProbe)
  const { check, same, command, sha, receiptBytes } = evidence
  const git = (...args: string[]) => command(["git", ...args], tree, 5000).trim()
  check(path.isAbsolute(tree) && fs.realpathSync(tree) !== fs.realpathSync(checkout) &&
    git("symbolic-ref", "HEAD") === "refs/heads/" + branch &&
    same(git("rev-parse", "--path-format=absolute", "--git-common-dir"), path.join(checkout, ".git")) &&
    git("config", "--get-all", "remote.origin.url") === env.URL &&
    !git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none") &&
    !/^[Sa-z]/m.test(git("ls-files", "-v")))
  const head = git("rev-parse", "HEAD")
  if (env.REPAIR_TURNS !== undefined) {
    const ref = "refs/heads/" + branch
    check(fs.realpathSync(tree) === tree && git("rev-parse", "--show-toplevel") === tree &&
      git("remote", "get-url", "--all", "origin") === env.URL &&
      git("ls-remote", "--refs", "--exit-code", "origin", ref) === head + "\t" + ref &&
      git("rev-parse", "--verify", "HEAD^{commit}") === head)
  }
  console.log("@clean", head, sha(tree), sha(receiptBytes(proof)))
}

// PARK sets these as shell variables when checking a particular worktree.
export const terminal = "export VERIFY_WORK BRANCH THREAD ID\n" + workerProbe(verifyTerminal, workerEvidence, turnSnapshot, fileVersionScript)
export const clearedBuilder = workerProbe(verifyCleared, workerEvidence, turnSnapshot)
export const failedRepairCheckout = workerProbe(verifyRepair, workerEvidence, turnSnapshot, repairHistoryProbe)
