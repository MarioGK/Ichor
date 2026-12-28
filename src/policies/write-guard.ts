import { isDeepStrictEqual as equal } from "node:util"
import { requireAdmin } from "../admin/input.ts"
import { preview } from "../capabilities/preview.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { workspaceOverlay } from "../capabilities/workspace.ts"
import { allowedFor } from "../models.ts"
import { documentRevision, get } from "../store.ts"
import type { Project } from "../types.ts"

const party = "setting.god.models.party"
const fallback = "setting.god.models.fallback"

/** Pin the actual document before the reservation's first await. Context.project
 * is intentionally redacted and cannot prove preservation of unrelated fields. */
export function bindWrite(c: Context, change: Change) {
  const project = c.project?.id, actor = c.me.id
  const p = project && get("project", project)
  requireAdmin(project && p && !p.archived && (change.target === undefined || change.target === project))
  const revision = documentRevision("project", project)
  const account = documentRevision("user", actor)
  const before = structuredClone(p)
  const expected: Project = { ...before, archived: before.archived }
  if (change.id === party) {
    requireAdmin(typeof change.value === "string" && change.value !== p.models.party)
    expected.models = { ...before.models, party: change.value }
    // A primary is implicitly allowed even when missing from the saved list.
    requireAdmin(equal(new Set(allowedFor(p, "party")), new Set(allowedFor(expected, "party"))))
  } else {
    requireAdmin(change.id === fallback && change.value === "ask" && p.fallback !== "ask")
    expected.fallback = "ask"
  }
  return {
    revision,
    previous: change.id === party ? before.models.party : before.fallback ?? null,
    check(fresh: Context, next?: Project) {
      requireAdmin(fresh.me.id === actor && fresh.me.owner && fresh.audience === "private" && !fresh.quest &&
        fresh.project?.id === project && documentRevision("user", actor) === account &&
        documentRevision("project", project) === revision && get("project", project) === p && equal(p, before))
      const projection = preview(fresh, [change])
      const item = projection.items[0]
      requireAdmin(projection.eligible && item?.status === "changed" && item.after.current === change.value &&
        item.after.effective === change.value)
      // Ask can turn an automatic stand-in into a wait. It cannot choose a
      // different model or change any saved route, including the Angel.
      requireAdmin(projection.effects.every(effect => change.id === fallback &&
        /^setting[.]god[.]models[.](party|leader|helper|god|judge)$/.test(effect.id) &&
        effect.before.current === effect.after.current && typeof effect.before.effective === "string" &&
        effect.after.effective === null))
      const draft = workspaceOverlay({ ...fresh, project: p }, change).project
      requireAdmin(equal(draft, expected) && (next === undefined || equal(next, expected)))
    },
    verify() {
      requireAdmin(equal(get("project", project), expected))
    },
  }
}
