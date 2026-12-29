import { git } from "../git.ts"
import { probe, type Going } from "../going.ts"
import { get } from "../store.ts"
import type { Project } from "../types.ts"

export function currentTarget(p: Project) {
  const now = get("project", p.id)
  return now && !now.archived && now.url === p.url && now.branch === p.branch && now.live === p.live ? now : undefined
}

export const versionKey = (p: Project, commit: string) => JSON.stringify([p.id, p.url, p.branch, p.live, commit])

type Version = { response: Going; included: boolean; later?: boolean; older?: string }
const checking = new Map<string, Promise<Version>>()

export function releaseVersion(p: Project, commit: string, run = git, cached?: string): Promise<Version> {
  const key = versionKey(p, commit)
  const current = checking.get(key)
  if (current) return current
  const next = readVersion(p, commit, run, cached).finally(() => checking.delete(key))
  checking.set(key, next)
  return next
}

async function readVersion(p: Project, commit: string, run: typeof git, cached?: string): Promise<Version> {
  const response = p.live ? await probe.running(p.live) : { commit }
  const running = "commit" in response ? response.commit.trim().toLowerCase() : ""
  if (!currentTarget(p) || !/^[0-9a-f]{7,64}$/.test(running) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))
    return { response, included: false }
  if (running === cached) return { response, included: false, older: running }
  const g = await run(p, `c=$(git rev-parse --disambiguate="$RUN")
[ "$(git cat-file -t "$c")" = commit ] || exit 0
if git merge-base --is-ancestor "$COMMIT" "$c" &&
git merge-base --is-ancestor "$c" "refs/remotes/origin/$MAIN"; then echo "@live $c"
elif [ "$c" != "$COMMIT" ] && git merge-base --is-ancestor "$c" "$COMMIT"; then echo @older
fi`,
    { RUN: running, COMMIT: commit })
  if (!currentTarget(p) || !g.ready || !g.ok || g.lost) return { response, included: false }
  const answers = g.out.split("\n").filter(line => /^@(live|older)\b/.test(line))
  const live = answers.length === 1 && /^@live ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(answers[0]!)?.[1]
  const included = !!live && live.length === commit.length && live.startsWith(running)
  return { response, included, later: included && live !== commit, older: answers.length === 1 && answers[0] === "@older" ? running : undefined }
}
