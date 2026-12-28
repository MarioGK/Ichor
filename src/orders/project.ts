/** Orders about a workspace. */
import type { Orders } from "../orders.ts"
import { godModelChanged } from "../god.ts"
import { invalidateHome } from "../gods-home.ts"
import { archiveProject } from "../quests.ts"
import { projectReposDigest } from "../repos.ts"
import { all, save, newId } from "../store.ts"
import { workspace } from "../asked.ts"
import { modelList } from "../catalog.ts"
import { projectChange } from "../project-change.ts"

export function setProject(x: Record<string, unknown>, beforeSave?: (next: ReturnType<typeof projectChange>) => void) {
  const old = x.id === undefined ? undefined : workspace(x.id)
  const next = projectChange(old, x, {
    now: Date.now(), id: old?.id ?? newId(), projects: all("project"), servers: all("server"), catalog: modelList,
    preserveReviewer: !!beforeSave,
  })
  beforeSave?.(next)
  if (old && x.archived === true) { archiveProject(next); return next }
  const saved = save("project", next)
  if (old) {
    godModelChanged(saved, old.models.god, saved.models.god)
    if (projectReposDigest(old) !== projectReposDigest(saved)) invalidateHome(saved.id)
  }
  return saved
}

export const orders = {
  project(x) { setProject(x) },
} satisfies Orders
