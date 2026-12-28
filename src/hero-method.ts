import { hasEvidence, provenRows } from "./proven.ts"
import { required, type ProofScope } from "./proof-scope.ts"
import { formatMethod, topics } from "./skill-method.ts"
import type { Leader, Proof, Quest, Task } from "./types.ts"

export const insufficientHeroEvidence = "Too little verified evidence for a reusable method. Choose a Hero with verified deliveries."

type Topic = ReturnType<typeof topics>[number]
type Support = Map<Topic, Proof[]>

function observed(text: string) {
  return topics(text.split(/[.!?\n]/).filter(line =>
    !/\b(?:unsupported|unverified|failed|unfinished|pending|proposed|might|could|should|unconfirmed|claimed)\b/i.test(line)
  ).join("\n"))
}

// A focused check names its subject. For opaque runners use the declared
// purpose. Never mine logs, host names, query strings or directory names.
function checkedTopics(p: Proof) {
  if (!hasEvidence(p)) return []
  let label: string
  if (p.what.run && p.now) {
    label = p.what.run.split(/\s+/).filter(word => !/[=@]/.test(word))
      .map(word => word.slice(word.lastIndexOf("/") + 1)).join(" ")
  } else if (p.what.page && Number.isInteger(p.status)) {
    label = p.what.page.replace(/^https?:\/\/[^/]+/i, "").split(/[?#]/)[0]!.split("/").pop() ?? ""
  } else return []
  const named = topics(label)
  return named.length ? named : observed(p.what.why ?? "")
}

function collect(q: Quest & { scope?: ProofScope }, tasks: Task[], support: Support) {
  const done = tasks.filter(t => t.quest === q.id && t.state === "done" && t.role !== "scout")
    .filter(t => !t.proofs?.some(p => !p?.what) && !t.prove?.some(w => !w))
    .sort((a, b) => a.n - b.n)
  const asked = q.asked?.length ? q.asked : undefined
  // Missing links must leave a row incomplete, even in older stored records.
  const rows = provenRows({
    ...q, proofs: q.proofs?.filter(p => p?.what),
    asked: asked?.map(w => ({ ...w, what: w?.what ?? "", saw: w?.saw ?? "" })),
  }, done)
  for (const [i, row] of rows.entries()) {
    if (row.state !== "proven") continue
    const wish = asked?.[i]
    const scope = wish && topics(wish.what ?? "")
    for (const p of row.proofs) {
      const task = wish ? done.find(t => t.n === p.n) : done[i]
      if (p.n !== undefined && task?.n !== p.n) continue
      if (!required(q.scope, task?.n, [p.what]).length) continue
      const result = task ? [task.result, task.summary].join("\n") : row.said ?? ""
      const completed = observed(result)
      for (const topic of checkedTopics(p)) {
        if (!completed.includes(topic) || (scope?.length && !scope.includes(topic))) continue
        const proofs = support.get(topic) ?? []
        proofs.push(p)
        support.set(topic, proofs)
      }
    }
  }
}

export function heroMethod(leader: Leader, quests: Quest[], tasks: Task[]): { name: string, text: string } {
  const changes: Support = new Map(), research: Support = new Map()
  for (const q of quests) {
    if (q.hero !== leader.id || q.project !== leader.project || q.state !== "delivered") continue
    collect(q, tasks, q.report || q.reviewOnly ? research : changes)
  }
  // Prefer practical changes when both kinds are available. Never turn
  // observations from a report into implementation steps.
  const support = changes.size ? changes : research
  if (!support.size) throw new Error(insufficientHeroEvidence)
  const selected = [...support.keys()].sort((a, b) => a.topic.localeCompare(b.topic)).slice(0, 4)
  return formatMethod(selected, support === research, selected.flatMap(topic => support.get(topic)!))
}
