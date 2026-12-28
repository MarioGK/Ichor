import { git } from "../git.ts"
import { repoTarget } from "../repos.ts"
import type { Project } from "../types.ts"

type Refs = { ready: false; err: string } | { ready: true; commit?: string; base?: string; qhead?: string }
type Request = { quest: string; task: string; resolve(refs: Refs): void; reject(error: unknown): void }
const pending = new Map<string, { project: Project; repo?: string; batch: Request[] }>()
const BATCH_MAX = 32
const BATCH_WAIT_MS = 5

const READ = `while IFS=$'\\t' read -r i b t; do
  if [ -n "$t" ] && c=$(git rev-parse -q --verify "refs/remotes/origin/$t" 2>/dev/null); then
    base=$(git merge-base "$c" "refs/remotes/origin/$b" 2>/dev/null) || base=-
    printf '@part %s %s %s -\\n' "$i" "$c" "$base"
  else
    head=$(git rev-parse -q --verify "refs/remotes/origin/$b" 2>/dev/null) || head=-
    printf '@part %s - - %s\\n' "$i" "$head"
  fi
done <<< "$PARTS"`

async function readBatch(project: Project, repo: string | undefined, batch: Request[]) {
  try {
    const result = await git(project, READ, { PARTS: batch.map(({ quest, task }, i) => `${i}\t${quest}\t${task}`).join("\n") }, false, repo)
    if (!result.ready) {
      for (const request of batch) request.resolve({ ready: false, err: result.err })
      return
    }
    if (!result.ok) throw new Error(result.err || "Could not read the builder branches.")
    const refs = new Map<number, Refs>()
    for (const [, i, commit, base, qhead] of result.out.matchAll(/^@part (\d+) (-|[0-9a-f]{40,64}) (-|[0-9a-f]{40,64}) (-|[0-9a-f]{40,64})$/gm)) {
      refs.set(Number(i), { ready: true, commit: commit === "-" ? undefined : commit, base: base === "-" ? undefined : base, qhead: qhead === "-" ? undefined : qhead })
    }
    for (const [i, request] of batch.entries()) {
      const part = refs.get(i)
      if (part) request.resolve(part)
      else request.reject(new Error("Git did not return the builder branch."))
    }
  } catch (error) {
    for (const request of batch) request.reject(error)
  }
}

/** One fresh fetch for builders finishing together. Each task still checks its state before saving and merging. */
export function partRefs(project: Project, quest: string, task: string, repo?: string): Promise<Refs> {
  // Do not let a malformed ref introduce a row or column into the shell input.
  if ([quest, task].some(ref => /[\x00-\x20\x7f]/.test(ref))) return Promise.reject(new Error("Invalid builder or quest branch name."))
  const target = repoTarget(project, repo)
  const key = `${target.id}::${target.url}`
  let entry = pending.get(key)
  if (!entry) {
    entry = { project, repo, batch: [] }
    pending.set(key, entry)
    const ref = entry
    setTimeout(() => {
      if (pending.get(key) === ref) pending.delete(key)
      if (ref.batch.length) void readBatch(ref.project, ref.repo, ref.batch)
    }, BATCH_WAIT_MS)
  }
  return new Promise((resolve, reject) => {
    entry!.batch.push({ quest, task, resolve, reject })
    if (entry!.batch.length === BATCH_MAX) {
      pending.delete(key)
      void readBatch(entry!.project, entry!.repo, entry!.batch.splice(0))
    }
  })
}
