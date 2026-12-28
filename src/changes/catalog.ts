/** Quest/task lookup helpers and resolution of commit ranges and commit lists from Git. */

import { git, gitRead } from "../git.ts"
import { isMultiRepoQuest, questTouchedRepos, taskRepo, type WorkspaceRepo } from "../repos.ts"
import { hide } from "../secret.ts"
import { all, get } from "../store.ts"
import type { Project, Quest, Server } from "../types.ts"
import { cache } from "./cache.ts"
import { DETECT_MAIN_MERGE_FN } from "./scripts.ts"
import { MAX_COMMITS, SHA_RE, type ChangeCommit, type QuestDoc, type TaskDoc } from "./types.ts"

// --- Quest & project helpers ---

export const questBranch = (q: Quest) => `ichor/q${q.n}`
export const tasksOf = (q: Quest) => (all("task") as TaskDoc[]).filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)

export function earlierDeliveredCommits(q: QuestDoc): string[] {
  const myTime = q.ended ?? q.pushed ?? q.at
  return (all("quest") as QuestDoc[])
    .filter(o => o.project === q.project && o.id !== q.id && o.state === "delivered" && o.commit && SHA_RE.test(o.commit))
    .filter(o => {
      const ot = o.ended ?? o.pushed ?? o.at
      return ot < myTime || (ot === myTime && o.n < q.n)
    })
    .sort((a, b) => ((b.ended ?? b.pushed ?? b.at) - (a.ended ?? a.pushed ?? a.at)) || (b.n - a.n))
    .map(o => o.commit!)
    .slice(0, 20)
}

export function otherDeliveredCommits(q: QuestDoc): string[] {
  return (all("quest") as QuestDoc[])
    .filter(o => o.project === q.project && o.id !== q.id && o.state === "delivered" && o.commit && SHA_RE.test(o.commit))
    .map(o => o.commit!)
    .slice(0, 50)
}

export function isRunningBuilder(q: QuestDoc, t: TaskDoc): boolean {
  if (q.state === "delivered" || q.state === "stopped") return false
  return t.state === "running" && !!t.run && !t.run.ended && !!t.run.branch
}

export function openServerFor(t: TaskDoc): Server | undefined {
  if (!t.run) return undefined
  const s = get("server", t.run.server)
  if (!s || !s.on) return undefined
  if (s.rented && s.rented.state !== "awake") return undefined
  return s
}

// --- Resolution of views & commits ---

export type ResolvedSides = {
  base?: string
  mergeOther?: string
  head?: string
  note?: string
}

export type ResolvedCatalog = {
  quest: ResolvedSides
  questRepo?: string
  repos?: Map<string, { repo: WorkspaceRepo; sides: ResolvedSides }>
  tasks: Map<number, ResolvedSides>
  taskRepos?: Map<number, string>
  commits: ChangeCommit[]
}

const OLD_QUEST_NOTE = "This quest is older than this view and may also show what came to the main branch in between."
const OLD_QUEST_NONE = "This quest is older than this view and has no earlier delivery to compare against."

const RESOLVE_ALL_SCRIPT = DETECT_MAIN_MERGE_FN + `
resolve_ref() {
  git rev-parse -q --verify "\${1}^{commit}" 2>/dev/null || true
}
# 1. Quest range
Q_OUT_BASE=""; Q_OUT_HEAD=""; Q_OUT_MERGE=""; Q_OUT_NOTE=""
if [ -n "\${Q_BASE:-}" ] && [ -n "\${Q_COMMIT:-}" ]; then
  qb=$(resolve_ref "$Q_BASE"); qh=$(resolve_ref "$Q_COMMIT")
  if [ -n "$qb" ] && [ -n "$qh" ]; then
    Q_OUT_BASE="$qb"; Q_OUT_HEAD="$qh"
    Q_OUT_MERGE=$(detect_merge_other "$qb" "$qh" "quest")
  fi
elif [ -n "\${Q_BASE:-}" ]; then
  qb=$(resolve_ref "$Q_BASE"); qh=$(resolve_ref "refs/remotes/origin/$Q_BRANCH")
  if [ -n "$qb" ] && [ -n "$qh" ]; then
    Q_OUT_BASE="$qb"; Q_OUT_HEAD="$qh"
    Q_OUT_MERGE=$(detect_merge_other "$qb" "$qh" "quest")
  fi
elif [ "\${Q_DELIVERED:-0}" = "1" ]; then
  qh=""
  [ -n "\${Q_COMMIT:-}" ] && qh=$(resolve_ref "$Q_COMMIT")
  if [ -n "$qh" ]; then
    found_base=""
    if [ -n "\${EARLIER:-}" ]; then
      while IFS= read -r ec; do
        [ -n "$ec" ] || continue
        er=$(resolve_ref "$ec")
        [ -n "$er" ] || continue
        mb=$(git merge-base "$er" "$qh" 2>/dev/null || true)
        if [ -n "$mb" ] && [ "$mb" != "$qh" ]; then
          found_base="$mb"
          break
        fi
      done <<< "$EARLIER"
    fi
    if [ -n "$found_base" ]; then
      Q_OUT_BASE="$found_base"; Q_OUT_HEAD="$qh"; Q_OUT_NOTE="old"
    else
      Q_OUT_HEAD="$qh"; Q_OUT_NOTE="none"
    fi
  else
    Q_OUT_NOTE="nocommit"
  fi
else
  qh=""
  [ -n "\${Q_COMMIT:-}" ] && qh=$(resolve_ref "$Q_COMMIT")
  [ -n "$qh" ] || qh=$(resolve_ref "refs/remotes/origin/$Q_BRANCH")
  if [ -n "$qh" ]; then
    mb=$(git merge-base "refs/remotes/origin/$MAIN" "$qh" 2>/dev/null || true)
    if [ -n "$mb" ]; then
      Q_OUT_BASE="$mb"; Q_OUT_HEAD="$qh"
    fi
  fi
fi
printf '@q\\t%s\\t%s\\t%s\\t%s\\n' "$Q_OUT_BASE" "$Q_OUT_MERGE" "$Q_OUT_HEAD" "$Q_OUT_NOTE"

# 2. Tasks (each line of TASKS_SPEC: n<US>base<US>commit<US>branch)
if [ -n "\${TASKS_SPEC:-}" ]; then
  while IFS=$'\\x1f' read -r tn tb tc tbr; do
    [ -n "$tn" ] || continue
    out_b=""; out_h=""; out_m=""
    [ -n "$tc" ] && out_h=$(resolve_ref "$tc")
    [ -n "$out_h" ] || { [ -n "$tbr" ] && out_h=$(resolve_ref "refs/remotes/origin/$tbr"); }
    if [ -n "$out_h" ]; then
      [ -n "$tb" ] && out_b=$(resolve_ref "$tb")
      if [ -z "$out_b" ] && [ -n "$Q_OUT_BASE" ]; then
        out_b=$(git merge-base "$Q_OUT_BASE" "$out_h" 2>/dev/null || true)
      fi
      if [ -z "$out_b" ]; then
        if ! git merge-base --is-ancestor "$out_h" "refs/remotes/origin/$MAIN" 2>/dev/null; then
          out_b=$(git merge-base "refs/remotes/origin/$MAIN" "$out_h" 2>/dev/null || true)
        else
          out_b=$(resolve_ref "\${out_h}^1")
        fi
      fi
      if [ -n "$out_b" ]; then
        out_m=$(detect_merge_other "$out_b" "$out_h" "task")
      fi
    fi
    printf '@t\\t%s\\t%s\\t%s\\t%s\\n' "$tn" "$out_b" "$out_m" "$out_h"
    if [ -n "$out_b" ] && [ -n "$out_h" ]; then
      args=("$out_h" "^$out_b")
      [ -n "$out_m" ] && args+=("^$out_m")
      git log --format="@c\${tn}%x09%H%x09%ct%x09%s" -n 200 "\${args[@]}" 2>/dev/null || true
    fi
  done <<< "$TASKS_SPEC"
fi

# 3. Quest commits
if [ -n "$Q_OUT_BASE" ] && [ -n "$Q_OUT_HEAD" ]; then
  args=("$Q_OUT_HEAD" "^$Q_OUT_BASE")
  [ -n "$Q_OUT_MERGE" ] && args+=("^$Q_OUT_MERGE")
  git log --format="@cq%x09%H%x09%ct%x09%s" -n 200 "\${args[@]}" 2>/dev/null || true
elif [ -n "$Q_OUT_HEAD" ]; then
  git log --format="@cq%x09%H%x09%ct%x09%s" -n 1 "$Q_OUT_HEAD" 2>/dev/null || true
fi
`

async function resolveSingleRepo(p: Project, q: QuestDoc, tasks: TaskDoc[], repo?: WorkspaceRepo): Promise<ResolvedCatalog> {
  const repoState = repo ? q.repos?.[repo.id] : undefined
  const effBase = repoState?.base ?? (!repo || repo.primary ? q.base : undefined)
  const effCommit = repoState?.tip ?? repoState?.commit ?? (!repo || repo.primary ? (q.tip ?? q.commit) : undefined)
  const repoKey = repo && !repo.primary ? repo.id : ""
  const cacheKey = `cat:${q.id}:${repoKey}:${q.state}:${effBase ?? ""}:${effCommit ?? ""}:${tasks.map(t => `${t.n}:${t.base ?? ""}:${t.commit ?? ""}:${t.run?.branch ?? ""}`).join(",")}`
  const hit = cache.get<ResolvedCatalog>(cacheKey)
  if (hit) return hit

  const need: string[] = []
  if (effBase && SHA_RE.test(effBase)) need.push(effBase)
  if (effCommit && SHA_RE.test(effCommit)) need.push(effCommit)
  const earlier = !effBase && q.state === "delivered" && (!repo || repo.primary) ? earlierDeliveredCommits(q) : []
  if (earlier.length) need.push(earlier[0]!)
  for (const t of tasks) {
    if (t.base && SHA_RE.test(t.base)) need.push(t.base)
    if (t.commit && SHA_RE.test(t.commit)) need.push(t.commit)
  }

  const tasksSpec = tasks
    .map(t => `${t.n}\x1f${t.base && SHA_RE.test(t.base) ? t.base : ""}\x1f${t.commit && SHA_RE.test(t.commit) ? t.commit : ""}\x1f${t.run?.branch ?? ""}`)
    .join("\n")
  const taskCommits = tasks.map(t => t.commit).filter((c): c is string => !!c && SHA_RE.test(c)).join("\n")
  const otherDel = (!repo || repo.primary) ? otherDeliveredCommits(q).join("\n") : ""

  let r = await gitRead(
    p,
    RESOLVE_ALL_SCRIPT,
    {
      Q_BASE: effBase && SHA_RE.test(effBase) ? effBase : "",
      Q_COMMIT: effCommit && SHA_RE.test(effCommit) ? effCommit : "",
      Q_BRANCH: questBranch(q),
      Q_DELIVERED: q.state === "delivered" ? "1" : "0",
      EARLIER: earlier.join("\n"),
      TASKS_SPEC: tasksSpec,
      TASK_COMMITS: taskCommits,
      OTHER_DELIVERED: otherDel,
    },
    { need, ...(repo && { repo }) },
  )

  // If a working quest or task points at a branch not yet in the clone, fetch once via git() and re-read.
  const wantsBranchRefresh = r.ok && r.ready && q.state !== "delivered" && q.state !== "stopped" && (
    (!effCommit && !/@q\t[^\t]*\t[^\t]*\t[0-9a-f]{40,64}\t/.test(r.out))
    || tasks.some(t => !t.commit && !!t.run?.branch && !new RegExp(`^@t\\t${t.n}\\t[^\\t]*\\t[^\\t]*\\t[0-9a-f]{40,64}$`, "m").test(r.out))
  )
  if (wantsBranchRefresh) {
    const fetched = await git(p, "", {}, false, repo)
    if (fetched.ready) {
      r = await gitRead(
        p,
        RESOLVE_ALL_SCRIPT,
        {
          Q_BASE: effBase && SHA_RE.test(effBase) ? effBase : "",
          Q_COMMIT: effCommit && SHA_RE.test(effCommit) ? effCommit : "",
          Q_BRANCH: questBranch(q),
          Q_DELIVERED: "0",
          EARLIER: "",
          TASKS_SPEC: tasksSpec,
          TASK_COMMITS: taskCommits,
          OTHER_DELIVERED: otherDel,
        },
        { need, ...(repo && { repo }) },
      )
    }
  }

  const questSides: ResolvedSides = {}
  const taskMap = new Map<number, ResolvedSides>()
  const commitTask = new Map<string, number>()
  const commitMap = new Map<string, ChangeCommit>()
  const order: string[] = []

  if (r.ok && r.ready) {
    for (const line of r.out.split("\n")) {
      if (line.startsWith("@q\t")) {
        const [, b = "", m = "", h = "", noteCode = ""] = line.split("\t")
        if (SHA_RE.test(b)) questSides.base = b
        if (SHA_RE.test(m)) questSides.mergeOther = m
        if (SHA_RE.test(h)) questSides.head = h
        if (noteCode === "old") questSides.note = OLD_QUEST_NOTE
        else if (noteCode === "none") questSides.note = OLD_QUEST_NONE
        else if (noteCode === "nocommit") questSides.note = "This quest has no recorded commit, so its changes cannot be shown."
      } else if (line.startsWith("@t\t")) {
        const [, tn = "", b = "", m = "", h = ""] = line.split("\t")
        const n = Number(tn)
        if (Number.isInteger(n) && n > 0) {
          taskMap.set(n, {
            ...(SHA_RE.test(b) ? { base: b } : {}),
            ...(SHA_RE.test(m) ? { mergeOther: m } : {}),
            ...(SHA_RE.test(h) ? { head: h } : {}),
          })
        }
      } else if (line.startsWith("@cq\t") || line.startsWith("@c")) {
        const tab1 = line.indexOf("\t")
        if (tab1 < 0) continue
        const tag = line.slice(0, tab1)
        const rest = line.slice(tab1 + 1)
        const tab2 = rest.indexOf("\t")
        if (tab2 < 0) continue
        const sha = rest.slice(0, tab2)
        if (!SHA_RE.test(sha)) continue
        const rest2 = rest.slice(tab2 + 1)
        const tab3 = rest2.indexOf("\t")
        if (tab3 < 0) continue
        const at = Number(rest2.slice(0, tab3)) * 1000
        const title = hide(rest2.slice(tab3 + 1)).replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200)
        if (tag !== "@cq") {
          const n = Number(tag.slice(2))
          if (Number.isInteger(n) && n > 0 && !commitTask.has(sha)) commitTask.set(sha, n)
        }
        if (!commitMap.has(sha)) {
          order.push(sha)
          commitMap.set(sha, { sha, title, at: Number.isFinite(at) ? at : 0, ...(repoKey ? { repo: repoKey } : {}) })
        }
      }
    }
  } else if (!r.ready) {
    questSides.note = r.err || "Could not read the repository."
  }

  const commits: ChangeCommit[] = order
    .map(sha => {
      const c = commitMap.get(sha)!
      const task = commitTask.get(sha)
      return task !== undefined ? { ...c, task } : c
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_COMMITS)

  const result: ResolvedCatalog = { quest: questSides, ...(repoKey ? { questRepo: repoKey } : {}), tasks: taskMap, commits }
  // Cache briefly only when committed/delivered or we got a ready answer.
  if (r.ready && (q.state === "delivered" || q.state === "stopped" || (effBase && effCommit))) {
    cache.set(cacheKey, result, Buffer.byteLength(JSON.stringify({ quest: questSides, commits })))
  }
  return result
}

export async function resolveCatalog(p: Project, q: QuestDoc, tasks: TaskDoc[]): Promise<ResolvedCatalog> {
  if (!isMultiRepoQuest(p, tasks, q)) return resolveSingleRepo(p, q, tasks)
  const touched = questTouchedRepos(p, tasks, q)
  const repos = new Map<string, { repo: WorkspaceRepo; sides: ResolvedSides }>()
  const taskMap = new Map<number, ResolvedSides>()
  const taskRepos = new Map<number, string>()
  const allCommits: ChangeCommit[] = []
  let firstQuest: ResolvedSides = {}
  let firstRepoId: string | undefined
  let hasFirst = false
  for (const r of touched) {
    const repoTasks = tasks.filter(t => taskRepo(p, t).id === r.id)
    const part = await resolveSingleRepo(p, q, repoTasks, r)
    repos.set(r.id, { repo: r, sides: part.quest })
    if (!hasFirst) {
      hasFirst = true
      firstQuest = part.quest
      firstRepoId = r.primary ? undefined : r.id
    }
    for (const [n, sides] of part.tasks) {
      taskMap.set(n, sides)
      if (!r.primary) taskRepos.set(n, r.id)
    }
    for (const c of part.commits) allCommits.push(c)
  }
  const commits = allCommits.sort((a, b) => b.at - a.at).slice(0, MAX_COMMITS)
  return { quest: firstQuest, ...(firstRepoId ? { questRepo: firstRepoId } : {}), repos, tasks: taskMap, taskRepos, commits }
}
