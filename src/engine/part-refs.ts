import { git } from "../git.ts"
import type { Project } from "../types.ts"

type Refs = { ready: false; err: string } | { ready: true; commit?: string; base?: string; qhead?: string }
type Request = { quest: string; task: string; resolve(refs: Refs): void; reject(error: unknown): void }
const pending = new Map<Project, Request[]>()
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

async function readBatch(project: Project, batch: Request[]) {
  try {
    const result = await git(project, READ, { PARTS: batch.map(({ quest, task }, i) => `${i}\t${quest}\t${task}`).join("\n") })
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
export function partRefs(project: Project, quest: string, task: string): Promise<Refs> {
  // Do not let a malformed ref introduce a row or column into the shell input.
  if ([quest, task].some(ref => /[\x00-\x20\x7f]/.test(ref))) return Promise.reject(new Error("Invalid builder or quest branch name."))
  const batch = pending.get(project) ?? []
  if (!batch.length) {
    pending.set(project, batch)
    setTimeout(() => {
      if (pending.get(project) === batch) pending.delete(project)
      if (batch.length) void readBatch(project, batch)
    }, BATCH_WAIT_MS)
  }
  return new Promise((resolve, reject) => {
    batch.push({ quest, task, resolve, reject })
    if (batch.length === BATCH_MAX) {
      pending.delete(project)
      void readBatch(project, batch.splice(0))
    }
  })
}
