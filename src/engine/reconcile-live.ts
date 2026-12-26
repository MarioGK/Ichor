/** A deployment timeout is inconclusive. Only a fresh version check can resolve it. */
import { git } from "../git.ts"
import { all, manualOnly } from "../store.ts"
import type { Project } from "../types.ts"
import type { Kept } from "./kept.ts"

export function timedOut(q: Kept) {
  if (manualOnly || q.state !== "stuck" || !q.pushed || !q.commit || q.broke || q.backWanted || q.undo || q.resuming) return false
  const last = q.events?.findLast(e => e.what === "stuck")
  return last?.cause === "live" && !!last.why?.startsWith("It is on ") && last.why.includes("after 30 minutes")
}

export function lateMates(p: Project, commit: string) {
  return (all("quest") as Kept[]).filter(q => q.project === p.id && q.commit === commit && timedOut(q))
}

export async function onMain(p: Project, want: string, running: string) {
  const g = await git(p, `c=$(git rev-parse -q --verify "$RUN^{commit}" 2>/dev/null) || { echo @unknown; exit 0; }
git merge-base --is-ancestor "$COMMIT" "$c" && git merge-base --is-ancestor "$c" "origin/$MAIN" && echo @live || echo @not`,
    { RUN: running, COMMIT: want })
  if (g.ready && g.ok) return /^@live$/m.test(g.out)
}
