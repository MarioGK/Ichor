/** An accepted solo branch can clash while another release lands. Verify the
 * conflict on its turn before spending another workshop or Angel on that tip. */
import { git } from "../git.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { pendingRefinement } from "../god/pending-refinement.ts"
import { isMultiRepoQuest, projectReposDigest } from "../repos.ts"
import { get } from "../store.ts"
import type { Project } from "../types.ts"
import { branchOf, fresh, tasksOf, type Kept } from "./kept.ts"
import { closeWait, move } from "./record.ts"
import { mainFrom } from "./say.ts"
import { askTurn } from "./turn.ts"
import { gitWait, wait } from "./waits.ts"

export function soloConflict(p: Project, q: Kept) {
  return q.state === "judging" && !!q.turn && !q.turn.with?.length && !q.turn.before &&
    !!q.passed && (!q.commit || q.commit === q.passed) && !q.clash && !q.ride && !q.unjoin &&
    !q.judge && !q.short && !q.reviewOnly && !isMultiRepoQuest(p, tasksOf(q), q)
}

// git() fetches both branch tips under the repository lock. merge-tree
// produces a temporary tree and the conflicting paths without moving refs.
const probe = `head=$(git rev-parse --verify "origin/$B^{commit}")
main=$(git rev-parse --verify "origin/$MAIN^{commit}")
printf '@solo %s %s\\n' "$head" "$main"
code=0
git merge-tree --write-tree --name-only --no-messages -z "$main" "$head" || code=$?
printf '\\n@merge %s\\n' "$code"`

export async function checkSoloConflict(p: Project, q: Kept) {
  if (q.resuming || q.voiceHold || q.voiceLaunch || pendingRefinement(p, q)) return
  const r = await git(p, probe, { B: branchOf(q) })
  const project = get("project", p.id)
  if (!project || project.archived || projectReposDigest(project) !== projectReposDigest(p) ||
      fresh(q) !== q || !soloConflict(project, q) || pendingRefinement(project, q)) return
  const match = /(?:^|\n)@solo ([a-f0-9]+) ([a-f0-9]+)\n([a-f0-9]+)\0([\s\S]*)\n@merge ([01])$/.exec(r.out.trim())
  if (!r.ready || !r.ok || r.lost || !match || (match[4] && !match[4].endsWith("\0")) ||
      !sameGitObjectFormat(match[1], match[2], match[3], q.passed))
    return wait(q, gitWait(r.err || "Waiting for Git to verify the merge with main."))
  const head = match[1]!
  if (head === q.passed && match[5] === "1") {
    const files = [...new Set(match[4]!.split("\0").filter(Boolean))].slice(0, 40)
    return askTurn(project, q, { files, from: mainFrom(q), other: q.moved?.by })
  }
  // A changed tip or a resolved conflict needs the ordinary independent
  // proof and approval path. This probe is never permission to push.
  move(q, { commit: head, turn: undefined, smallChecked: undefined, provedCommit: undefined,
    trying: undefined, tested: undefined, reviewCheckpoint: undefined, why: undefined }, ...closeWait(q))
}
