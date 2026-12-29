/** Faults that Angels saw go to those who repair, all at the same time and on this quest. */
import type { Project, Quest, Run } from "../types.ts"
import { covers as sameFault, applyFindings, type RawFinding } from "./findings.ts"
import { type Kept, branchOf, fresh, tasksOf } from "./kept.ts"
import { addRepairTask } from "./orders.ts"
import { repair } from "./repair.ts"
import { save } from "../store.ts"
import { changedFiles, partFiles } from "./together.ts"
import { splitAngelFixes } from "./repair-split.ts"

const filesIn = (s: string) => new Set(s.toLowerCase().match(/[\w@.-]*[\w@-](?:\/[\w@.-]+)*\.[a-z]\w{0,5}\b/g) ?? [])
/** The same fault in other words. The same words about another file are another fault. */
export function repeats(a: string, b: string): boolean {
  const x = filesIn(a), y = filesIn(b)
  if (x.size && y.size && ![...x].some(f => [...y].some(g => f === g || f.endsWith(`/${g}`) || g.endsWith(`/${f}`)))) return false
  return sameFault(a, b) || sameFault(b, a)
}

type Applied = ReturnType<typeof applyFindings>

/** The review sends the quest back. `current` answers the quest while it is still the one that was reviewed. */
export async function sendBack(p: Project, q: Kept, applied: Applied, judge: Run, asked: Quest["asked"], note: (q: Kept) => Partial<Kept>, current: () => Kept | undefined) {
  const [files, parts] = await Promise.all([changedFiles(p, q, branchOf(q)), partFiles(p, q)])
  const after = current()
  if (!after) return false
  const noted = save("quest", { ...after, ...note(after) } as Kept) as Kept
  repair(noted, applied.musts.map(m => m.text), judge, false, {
    files,
    findings: applied.findings,
    findingNums: applied.musts.map(m => m.n),
    allNew: applied.musts.every(m => m.isNew),
    asked,
    fixes: splitAngelFixes(noted, applied.musts.map(m => m.text), parts, files),
  })
  return true
}

/** The repair has begun and another Angel of the same review saw more. It joins the same round, each fault once. */
export async function addLate(p: Project, q: Kept, raw: RawFinding[], round: number, note: (q: Kept) => Partial<Kept>, current: () => Kept | undefined) {
  let parts = new Map<number, string[]>(), files: string[] = []
  if (raw.some(f => f.weight === "must")) [parts, files] = await Promise.all([partFiles(p, q), changedFiles(p, q, branchOf(q))])
  const now = current()
  if (!now) return false
  const open = (now.findings ?? []).filter(f => f.open && f.weight === "must")
  const applied = applyFindings(now.findings, raw, round, new Set(), false)
  // The wording differs between Angels. The finding is kept either way, only the second repair of the same fault is spared.
  const more = applied.musts.filter(m => !open.some(f => f.n === m.n || repeats(f.text, m.text)))
  const noted = save("quest", { ...now, findings: applied.findings, ...note(now) } as Kept) as Kept
  if (more.length) {
    const fixes = splitAngelFixes(noted, more.map(m => m.text), parts, files)
    // Its author may be repairing already. addRepairTask gives such a fault a worker of its own.
    if (fixes.length) for (const f of fixes) addRepairTask(noted, f.problems, { files: f.files, repo: f.repo, owner: f.owner && !busyAuthor(noted, f.owner.run?.thread) ? f.owner : undefined })
    else addRepairTask(noted, more.map(m => m.text))
  }
  return true
}

const busyAuthor = (q: Kept, thread?: string) => !!thread && tasksOf(fresh(q) ?? q).some(t => t.state !== "done" && t.run?.thread === thread)
