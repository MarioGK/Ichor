import type { Task } from "../types.ts"
import type { State } from "./live.ts"

/** How many agents work on a server now. */
export function running(live: Pick<State, "project" | "quest">, tasks: readonly Task[], server: string): number {
  const over = new Set(live.quest.filter(q => ["delivered", "stopped", "stuck", "paused", "going"].includes(q.state)).map(q => q.id))
  const runs = [
    ...live.project.flatMap(p => [p.god, p.memberGod]),
    ...live.quest.filter(q => !over.has(q.id)).flatMap(q => [q.leader, q.judge]),
    ...tasks.filter(t => t.state === "running" && !over.has(t.quest)).flatMap(t => [t.run, t.check]),
  ]
  return runs.filter(r => r && !r.ended && r.server === server).length
}
