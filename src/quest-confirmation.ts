import type { Project, Quest } from "./types.ts"

/** Compare the view used by the control, including older plans without a planned event.
 * This is a concurrency check only. The server derives identity and permissions separately. */
export function questConfirmation(q: Quest, project: Project) {
  const plan = q.events?.findLast(e => e.what === "planned")
  const passed = q.events?.findLast(e => e.what === "passed")
  const last = q.events?.at(-1)
  const release = q.state === "push?" ? [project.branch, project.live, project.push, passed?.at, q.built] : undefined
  return JSON.stringify([
    q.project, q.id, q.at, q.title, q.goal, q.state, q.round, q.commit, release,
    plan?.at, plan && "planId" in plan ? plan.planId : undefined,
    q.plan && [q.plan.summary, q.plan.gets, q.plan.tests, q.plan.risks, q.plan.assumed, q.plan.judge],
    last?.what, last?.at, q.waitSeq, q.outcomeId, q.help?.n, q.wants?.tier,
    q.questions?.filter(item => item.state === "open").map(item => [item.id, item.at]),
  ])
}

/** Keep unreviewed orders compatible. Capture the rendered documents, never a later socket snapshot. */
export function reviewed(q: Quest | undefined, project: Project | undefined) {
  if (q && (q.state === "asking" || q.state === "push?")) {
    return { confirmation: project && project.id === q.project ? questConfirmation(q, project) : null }
  }
  return {}
}
