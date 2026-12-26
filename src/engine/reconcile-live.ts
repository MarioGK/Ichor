import { git } from "../git.ts"
import { all, get, manualOnly } from "../store.ts"
import { clearQuestHelp } from "../stuck.ts"
import { trying } from "../tryout.ts"
import type { Project, Tried } from "../types.ts"
import { type Kept, fresh, hasLiveAgent, tasksOf } from "./kept.ts"
import { writeQuest } from "./record.ts"

// The owner approved rechecking this shared release even with a page warning.
// Never infer that approval from workspace-local quest numbers alone.
const shared = "f8ee2915c615a4d510e4538e3a44bc2c80594240bb29b2c74a705528baa98ea8"

function candidate(q: Kept, project: string, checked: number) {
  if (q.project !== project || q.state !== "stuck" || !q.pushed || !q.commit || !/^[a-f0-9]{40,64}$/.test(q.commit)) return false
  if (q.backWanted || q.undo || q.resuming || q.questions?.some(x => x.state === "open")) return false
  const failure = q.events?.findLast(e => e.what === "stuck")
  if (failure?.cause !== "live" || failure.at < q.pushed || failure.at > checked) return false
  const approved = q.commit === shared && (q.n === 23 || q.n === 31)
  if (!approved && (manualOnly || q.broke || !q.why?.includes("after 30 minutes"))) return false
  return !hasLiveAgent(q, tasksOf(q))
}

/** A later verified Ichor deployment can settle an earlier timeout without publishing anything again. */
export async function reconcileLive(p: Project, release: string, tried: Tried) {
  if (!trying.own(p) || tried.how !== "browser" || !tried.checks.every(c => c.ok)) return
  if (!["page", "signin"].every(what => tried.checks.some(c => c.what === what))) return
  const pending = all("quest").filter(q => candidate(q, p.id, tried.at))
  if (!pending.length || !/^[a-f0-9]{40,64}$/.test(release)) return
  const commits = [...new Set(pending.map(q => q.commit!))]
  const result = await git(p, `git merge-base --is-ancestor "$RELEASE" "origin/$MAIN" || exit 1
while read -r old; do
  if git merge-base --is-ancestor "$old" "$RELEASE"; then echo "@included $old"; fi
done <<< "$PREVIOUS"`, { RELEASE: release, PREVIOUS: commits.join("\n") })
  const project = get("project", p.id)
  if (!result.ready || !result.ok || !project || project.archived || project.live !== p.live || project.url !== p.url || project.branch !== p.branch) return
  const included = new Set(result.out.split("\n"))
  const recovered: Kept[] = []
  for (const old of pending) {
    const q = fresh(old)
    if (!q || q.outcomeId !== old.outcomeId || q.commit !== old.commit || !included.has(`@included ${q.commit}`) || !candidate(q, p.id, tried.at)) continue
    clearQuestHelp(q.id)
    // Keep the original push, proof and history for the normal page and delivery steps.
    recovered.push(writeQuest(q, { state: "going", why: undefined, broke: undefined, help: undefined, ended: undefined, stepFails: undefined },
      { what: "resumed", why: `Verified in live release ${release}.` }))
  }
  return recovered
}
