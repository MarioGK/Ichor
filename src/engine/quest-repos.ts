/** Multi-repo quest state, branch preparation, judging joins, proving, landing and cleanup. */
import { git } from "../git.ts"
import { isMultiRepoQuest, projectRepos, questTouchedRepos, repoGitId, repoTarget, type WorkspaceRepo } from "../repos.ts"
import { get, save } from "../store.ts"
import type { Project, Proof, Quest, QuestRepoState, Task } from "../types.ts"
import { type Kept, type KeptTask, branchOf, fresh, tasksOf } from "./kept.ts"
import { move, stepEvent } from "./record.ts"
import { gitWait, wait } from "./waits.ts"

/** Reads the per-repo state for `repo`, falling back to scalar fields when `q.repos` is absent for the primary repo. */
export function repoStateOf(q: Pick<Quest, "commit" | "base" | "tip" | "onto" | "repos">, repo: WorkspaceRepo): QuestRepoState {
  const rec = q.repos?.[repo.id]
  if (rec) return rec
  if (repo.primary) {
    return {
      ...(q.base && { base: q.base }),
      ...(q.commit && { commit: q.commit }),
      ...(q.tip && { tip: q.tip }),
      ...(q.onto && { onto: q.onto }),
    }
  }
  return {}
}

/** Merges a patch into `q.repos[repo.id]`. */
export function withRepoState(
  prev: Record<string, QuestRepoState> | undefined,
  repo: WorkspaceRepo,
  patch: Partial<QuestRepoState>,
): Record<string, QuestRepoState> {
  return {
    ...(prev ?? {}),
    [repo.id]: { ...(prev?.[repo.id] ?? {}), ...patch },
  }
}

/** Clears transient per-repo fields when returning to working/judging. */
export function clearReposTransient(
  repos: Record<string, QuestRepoState> | undefined,
  fields: (keyof QuestRepoState)[],
): Record<string, QuestRepoState> | undefined {
  if (!repos) return undefined
  const out: Record<string, QuestRepoState> = {}
  for (const [id, st] of Object.entries(repos)) {
    const next = { ...st }
    for (const f of fields) delete next[f]
    out[id] = next
  }
  return out
}

/** Ensures quest branch `origin/$B` exists on every repository touched by the quest's tasks. */
export async function ensureQuestBranches(
  p: Project,
  q: Kept,
  tasks: readonly Task[],
  opts: { reset?: boolean; mergeMain?: boolean } = {},
): Promise<"ok" | "wait"> {
  const touched = questTouchedRepos(p, tasks, q)
  const B = branchOf(q)
  for (const r of touched) {
    const script = opts.reset
      ? `git push -q -f origin "refs/remotes/origin/$MAIN:refs/heads/$B"`
      : `if ! git rev-parse -q --verify "refs/remotes/origin/$B" >/dev/null; then
  git push -q origin "refs/remotes/origin/$MAIN:refs/heads/$B"
elif [ "\${MERGE_MAIN:-0}" = "1" ]; then
  git checkout -q -B plan "origin/$B"
  if ! git merge-base --is-ancestor "origin/$MAIN" HEAD; then
    if git merge -q --no-edit -m "Merge $MAIN into $B" "origin/$MAIN" >/dev/null 2>&1; then
      git push -q origin "HEAD:refs/heads/$B"
    else
      git merge --abort 2>/dev/null || true
    fi
  fi
fi`
    const res = await git(p, script, { B, ...(opts.mergeMain && { MERGE_MAIN: "1" }) }, false, r)
    if (get("project", p.id)?.archived) return "wait"
    if (!res.ready) { wait(fresh(q), gitWait(res.err)); return "wait" }
    if (!res.ok) throw new Error(`The branch of the quest in ${r.name} could not be prepared: ${res.err}`)
  }
  return "ok"
}

/** Runs early-merge of `origin/$MAIN` into `origin/$B` across every touched repository of a multi-repo quest. */
export async function earlyMergeRepos(p: Project, q: Kept): Promise<"done" | "stop"> {
  const movedAt = q.moved?.at
  const B = branchOf(q)
  const touched = questTouchedRepos(p, tasksOf(q), q)
  stepEvent(q, "branch")
  let newer = false
  for (const r of touched) {
    const m = await git(p, `if ! git rev-parse -q --verify "refs/remotes/origin/$B" >/dev/null; then
  echo @clean
  exit 0
fi
git checkout -q -B early "origin/$B"
if git merge-base --is-ancestor "origin/$MAIN" HEAD; then
  echo @clean
  exit 0
fi
if git merge -q --no-edit -m "Merge $MAIN into $B" "origin/$MAIN" >/dev/null 2>&1; then
  git push -q origin "HEAD:refs/heads/$B"
  echo @newer
  echo @clean
else
  git merge --abort 2>/dev/null || true
  echo @conflict
fi`, { B }, false, r)
    if (get("project", p.id)?.archived) return "stop"
    if (!m.ready) { wait(fresh(q), gitWait(m.err)); return "stop" }
    if (!m.ok && !/^@conflict$/m.test(m.out)) { wait(fresh(q), gitWait(m.err)); return "stop" }
    if (/^@newer$/m.test(m.out)) newer = true
  }
  const now = fresh(q)
  if (!now || now.state !== "working") return "stop"
  const clearMoved = now.moved?.at === movedAt ? { moved: undefined } : {}
  if (newer) move(now, { ...clearMoved, joinedMain: true })
  else if ("moved" in clearMoved) move(now, clearMoved)
  return "done"
}

/** Joins `origin/$MAIN` into `origin/$B` across every touched repository before Angel review. */
export async function joinReposForJudging(
  p: Project,
  q: Kept,
  tasks: readonly Task[],
  early: boolean,
): Promise<
  | { ok: true; repos: Record<string, QuestRepoState>; primaryCommit: string; newer: boolean }
  | { ok: false; wait: ReturnType<typeof gitWait> }
  | { ok: false; conflict: { repo: WorkspaceRepo; files: string[]; subj: string } }
> {
  const touched = questTouchedRepos(p, tasks, q)
  const B = branchOf(q)
  let repos: Record<string, QuestRepoState> = { ...(q.repos ?? {}) }
  let newer = false
  for (const r of touched) {
    if (early) {
      const own = await git(p, `echo "@head $(git rev-parse "origin/$B")"`, { B }, false, r)
      if (!own.ready) return { ok: false, wait: gitWait(own.err) }
      const commit = /^@head ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(own.out)?.[1]
      if (!commit) throw new Error(`The quest branch in ${r.name} is gone: ${own.err}`)
      repos = withRepoState(repos, r, { commit })
      continue
    }
    const m = await git(p, `git checkout -q -B judge "origin/$B"
onto=$(git rev-parse "origin/$MAIN")
git merge-base --is-ancestor "$onto" HEAD || echo @newer
if ! git merge -q --no-edit "origin/$MAIN" >/dev/null 2>&1; then
  git diff --name-only --diff-filter=U | sed 's/^/@file /'
  git merge --abort 2>/dev/null || true
  printf '@subj %s\\n' "$(git log -1 --format='%s' "origin/$MAIN" 2>/dev/null | head -n 1)"
  echo @conflict
  exit 9
fi
git push -q origin "HEAD:refs/heads/$B"
printf '@onto %s\\n@head %s\\n' "$onto" "$(git rev-parse HEAD)"`, { B }, false, r)
    if (!m.ready) return { ok: false, wait: gitWait(m.err) }
    if (/^@conflict$/m.test(m.out)) {
      const files = [...m.out.matchAll(/^@file (.+)$/gm)].map(x => x[1]!.trim()).filter(Boolean)
      const subj = /^@subj (.*)$/m.exec(m.out)?.[1]?.trim() ?? ""
      return { ok: false, conflict: { repo: r, files, subj } }
    }
    const commit = /^@head ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(m.out)?.[1]
    const onto = /^@onto ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(m.out)?.[1]
    if (!m.ok || !commit) throw new Error(`The quest could not be joined with ${r.name}/${r.branch}: ${m.err}`)
    if (/^@newer$/m.test(m.out)) newer = true
    const prev = repos[r.id]
    repos = withRepoState(repos, r, {
      commit,
      ...(onto && { onto }),
      provedCommit: prev?.commit === commit ? prev.provedCommit : undefined,
      moved: undefined,
    })
  }
  const primary = touched[0]!
  return { ok: true, repos, primaryCommit: repos[primary.id]!.commit!, newer }
}

/** Builds a concise multi-repo review context block for the Angel prompt. */
export function multiRepoJudgeContext(p: Project, q: Kept, tasks: readonly Task[], seraph = false): string | undefined {
  if (!isMultiRepoQuest(p, tasks, q)) return undefined
  const touched = questTouchedRepos(p, tasks, q)
  const B = branchOf(q)
  const lines = touched.map(r => {
    const st = repoStateOf(q, r)
    const dir = `~/ichor/projects/${repoGitId(p.id, r)}`
    const ref = st.commit ?? `origin/${B}`
    return `- ${r.id}${r.primary ? " (primary)" : ""} (${r.url}, main: ${r.branch}, quest branch: origin/${B}, commit: ${st.commit ?? "pending"}):\n  Diff: git -C ${dir} diff origin/${r.branch}...${ref}`
  })
  // Keep every diff available for the next check in the same thread.
  const instruction = seraph
    ? "Use the diffs needed for your assigned check. The lead Angel checks how the repositories work together."
    : "Inspect EVERY touched repository below before passing:"
  return `This quest spans ${touched.length === 1 ? `repository "${touched[0]!.id}"` : `${touched.length} repositories`}. ${instruction}\n${lines.join("\n")}\nWhen reporting a finding, name the repository id (e.g. [${touched[0]!.id}]) so repairs route to the right repository.`
}

/** Drops quest branches and parked refs across every touched repository. */
export async function dropQuestBranchesAcrossRepos(
  p: Project,
  q: Kept,
  env: Record<string, string>,
  dropScript: string,
  delivered: boolean,
) {
  const touched = questTouchedRepos(p, tasksOf(q), q)
  for (const r of touched) {
    const script = delivered
      ? `refs=$(git for-each-ref --format='%(refname:lstrip=3)' "refs/remotes/origin/$B" "refs/remotes/origin/$B-*"); ${dropScript}`
      : `refs=$(git for-each-ref --format='%(refname:lstrip=3)' "refs/remotes/origin/$B-*-parked"); ${dropScript}`
    const res = await git(p, script, env, false, r)
    if (!res.ok) throw new Error(`The branches of quest ${q.n} in ${r.name} are still there: ${res.err}`)
  }
}

/** Tags proofs with their repo id and merges per-repo proof arrays cleanly without ID collisions. */
export function combineRepoProofs(byRepo: { repo: WorkspaceRepo; proofs: Proof[] }[]): Proof[] {
  const out: Proof[] = []
  let idx = 1
  for (const { repo, proofs } of byRepo) {
    for (const pr of proofs) {
      out.push({
        ...pr,
        id: `P${idx++}`,
        ...(repo.primary ? {} : { repo: repo.id }),
      })
    }
  }
  return out
}

/** Returns true if every touched repository on a multi-repo quest has already been marked pushed. */
export function allReposPushed(p: Project, q: Kept, tasks: readonly Task[]): boolean {
  const touched = questTouchedRepos(p, tasks, q)
  return touched.every(r => !!q.repos?.[r.id]?.landing?.pushed)
}

/** Returns the list of touched repos that have a `live` address configured. */
export function liveReposOf(p: Project, q: Kept, tasks: readonly Task[]): WorkspaceRepo[] {
  return questTouchedRepos(p, tasks, q).filter(r => !!r.live)
}

/** Ensures every repo in a workspace has been resolved cleanly on the task's repo target. */
export function taskRepoTarget(p: Project, t?: Pick<Task, "repo">) {
  return repoTarget(p, t?.repo)
}

/** All configured workspace repos for a project (re-exported convenience for engine modules). */
export { isMultiRepoQuest, projectRepos, questTouchedRepos }
