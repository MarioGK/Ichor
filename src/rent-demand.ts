import type { Quest, Task } from "./types.ts"

/** Count test work already promised by actively running builders. Never speculate on a plan or a paused quest. */
export function upcoming(quests: Quest[], tasks: Task[]) {
  const projects = new Map(quests.filter(q => q.state === "working").map(q => [q.id, q.project]))
  const pending = new Map<string, number>()
  for (const t of tasks) {
    const p = projects.get(t.quest)
    if (!p || t.state !== "running" || !t.run || t.run.ended || !t.prove?.some(x => x.run) || t.proofs?.length) continue
    pending.set(p, (pending.get(p) ?? 0) + 1)
  }
  return pending
}

/** When another workspace needs memory, yield one idle machine on the same account, never its disk or credentials. */
export function releaseCandidate<T extends { idle: number; gb: number }>(choices: T[], shortage: number) {
  return choices.filter(x => x.idle >= 30_000).sort((a,b) =>
    Number(a.gb < shortage) - Number(b.gb < shortage) || b.idle - a.idle || b.gb - a.gb)[0]
}
