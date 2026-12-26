import type { Rest } from "./prompts.ts"
import type { Quest } from "./types.ts"

export type Deferred = { items: string[]; moved: number[]; wait: string }

const key = (text: string) => text.replace(/\s+/g, " ").trim()
const contains = (items: string[], text: string) => items.some(item => key(item) === key(text))
export function uniqueItems(items: string[]) {
  const seen = new Set<string>()
  return items.filter(item => {
    const k = key(item)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

const resume = "Resume when: "
const reasons = (why = "") => why.split("\n").filter(line => line.startsWith(resume))

/** Closed findings are valid only for a replay of the cut that moved them. */
export function replayedMove(q: Quest & { rest?: Rest }, work: string, wait: string, numbers: unknown[]) {
  const rest = q.rest
  if (!rest || !numbers.length || new Set(numbers).size !== numbers.length) return false
  return rest.moves?.some(move =>
    key(rest.what[move.item] ?? "") === key(work) && move.wait === key(wait) &&
    move.numbers.length === numbers.length && move.numbers.every(n =>
      numbers.includes(n) && rest.movedFindings?.includes(n) &&
      q.findings?.some(f => f.n === n && !f.open && f.weight === "must")))
}

/** Keep a page finding's number and history when only its prerequisite changes. */
function onPage(q: Quest, items: string[], waitsFor: (item: string) => string[]) {
  const findings = [...(q.findings ?? [])]
  let n = Math.max(0, ...findings.map(f => f.n))
  let changed = false
  for (const item of items) {
    const i = findings.findIndex(f => f.open && f.weight === "later" &&
      (key(f.text) === key(item) || key(f.text.split("\nResume when: ")[0]!) === key(item)))
    const prior = findings[i]
    const extra = waitsFor(item).filter(line => !contains(reasons(prior?.text), line))
    if (prior && !extra.length) continue
    const text = [prior?.text ?? item, ...extra].join("\n")
    if (prior) findings[i] = { ...prior, text }
    else findings.push({ n: ++n, text, weight: "later", rounds: [q.round], open: true })
    changed = true
  }
  return { findings, changed }
}

/** Only an open child can receive work. A delivered prefix stays in scope without reopening it. */
export function deferred(q: Quest & { rest?: Rest }, cut: Deferred, child?: Quest, linked?: Quest) {
  const old = q.rest
  const prior = old?.quest || old?.pageOnly ? old.what : []
  const omitted = uniqueItems([...(old?.omitted ?? []), ...(!old?.quest && !old?.pageOnly ? old?.what ?? [] : [])])
  const items = uniqueItems(cut.items)
  const added = items.filter(item => !contains(prior, item))
  const what = uniqueItems([...prior, ...added])
  const movedFindings = [...new Set([...(old?.movedFindings ?? []), ...cut.moved])]
  const reason = cut.wait ? resume + key(cut.wait) : ""
  const fallback = !!old?.quest && !child
  const delivered = linked?.state === "delivered" ? { quest: linked.n, count: prior.length } : old?.delivered
  const inherited = uniqueItems([...(old?.waits ?? []), ...reasons(linked?.why)])
  const newWait = reason && !contains(inherited, reason) ? reason : ""
  const waits = newWait ? [...inherited, newWait] : inherited
  // A child's banner combines waits. Keep the individual associations even when two items share a wait.
  const assigned = old?.waitsByItem?.flat() ?? []
  const shared = inherited.filter(line => !contains(assigned, line))
  const byItem = new Map<string, string[]>()
  const waitsFor = (item: string) => byItem.get(key(item)) ?? []
  if (!delivered) prior.forEach((item, index) => {
    byItem.set(key(item), uniqueItems([...(old?.waitsByItem?.[index] ?? []), ...shared]))
  })
  const work = items[0]!
  const newAssociation = reason && !contains(waitsFor(work), reason)
  if (newAssociation) byItem.set(key(work), [...waitsFor(work), reason])
  const rest: Rest = {
    what, omitted, movedFindings,
    moves: cut.moved.length ? [...(old?.moves ?? []), {
      item: what.findIndex(item => key(item) === key(work)), wait: key(cut.wait), numbers: cut.moved,
    }] : old?.moves,
    ...(child ? { quest: child.n, waits, waitsByItem: what.map(waitsFor) } : { pageOnly: true, delivered }),
  }
  const remaining = q.left?.findings.filter(n => !cut.moved.includes(n))
  const left = !cut.moved.length ? q.left : remaining?.length ? { ...q.left, findings: remaining } : undefined
  const deliveredItems = what.slice(0, delivered?.count ?? 0)
  const outstanding = (fallback ? what : items).filter(item => !contains(deliveredItems, item))
  const page = child ? undefined : onPage(q, outstanding, waitsFor)
  const findings = (page?.findings ?? q.findings)?.map(f => cut.moved.includes(f.n) ? { ...f, open: false } : f)
  const changed = (fallback && outstanding.length) || page?.changed || added.length || (child && newAssociation) ||
    cut.moved.some(n => !old?.movedFindings?.includes(n))
  const where = child ? `Deferred to quest ${child.n}.` : "Deferred on this quest’s page."
  const detail = child ? [...outstanding, ...waits] : outstanding.flatMap(item => [item, ...waitsFor(item)])
  const notice = changed ? [where, ...detail].join("\n") : undefined
  return { parent: { rest, findings, left }, notice, added, newWait }
}

/** A newly posted quest already contains its goal. Resume existing quests where they paused. */
export function extend(child: Quest, parent: number, added: string[] | undefined, newWait: string): Quest {
  const paused = child.state === "paused"
  const why = [paused && child.why, newWait].filter(Boolean).join("\n")
  const before = paused ? child.before : added ? child.state : "posted"
  return {
    ...child,
    goal: added?.length ? `Additional work:\n${added.join("\n")}\n\n${child.goal}` : child.goal,
    after: [...new Set([...(child.after ?? []), parent])],
    ...(newWait && { state: "paused" as const, before, why }),
  }
}
