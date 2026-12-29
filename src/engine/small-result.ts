import { git } from "../git.ts"
import { needsIchorTypecheck } from "../ichor-repo.ts"
import { changesPage, extractBlock, forbiddenSmall, parseNameStatusZ, SMALL_PICTURE } from "../small.ts"
import type { Project, Prove } from "../types.ts"
import { FETCH_COMMIT } from "./part-join.ts"

export type SmallResult = { leave: string } | { prove: Prove[] }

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
