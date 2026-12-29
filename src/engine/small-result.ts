/**
 * What a small quest really changed, read as soon as its builder has pushed. A change that does not belong in the fast
 * lane leaves it before anything is joined or tested, and a visible one gets the picture that the Angel has to take.
 * src/engine/judging.ts reads the joined change again before the Angel: that check decides, this one only saves time.
 */
import { git } from "../git.ts"
import { needsIchorTypecheck } from "../ichor-repo.ts"
import { changesPage, extractBlock, forbiddenSmall, parseNameStatusZ, SMALL_PICTURE } from "../small.ts"
import type { Project, Prove } from "../types.ts"
import { FETCH_COMMIT } from "./part-join.ts"

export type SmallResult = { leave: string } | { prove: Prove[] }

/** Nothing when git could not say it: then the check before the Angel finds it. */
export async function readSmallResult(p: Project, commit: string): Promise<SmallResult | undefined> {
  const g = await git(p, `${FETCH_COMMIT}
printf '@diff-start\\0'
git diff --name-status -z --no-renames "origin/$MAIN...$COMMIT"
printf '@diff-end\\n'`, { COMMIT: commit })
  const raw = g.ready && g.ok ? extractBlock(g.out, "@diff-start", "@diff-end") : undefined
  if (raw === undefined) return
  const files = parseNameStatusZ(raw)
  const leave = forbiddenSmall(files, needsIchorTypecheck(p))
  return leave ? { leave } : { prove: changesPage(files) ? [SMALL_PICTURE] : [] }
}
