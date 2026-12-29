/** Faults that Angels saw go to those who repair, all at the same time and on this quest. */
import type { Project, Quest, Run } from "../types.ts"
import { covers as sameFault, applyFindings, type RawFinding } from "./findings.ts"
import { type Kept, branchOf, fresh, tasksOf } from "./kept.ts"
import { addRepairTask } from "./orders.ts"
import { repair } from "./repair.ts"
import { save } from "../store.ts"
import { changedFiles, partFiles, shareOut } from "./together.ts"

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
    fixes: shareOut(noted, applied.musts.map(m => ({ text: m.text })), parts),
  })
  return true
}

/** The repair has begun and another Angel of the same review saw more. It joins the same round, each fault once. */
export async function addLate(p: Project, q: Kept, raw: RawFinding[], round: number, note: (q: Kept) => Partial<Kept>, current: () => Kept | undefined) {
  const parts = raw.some(f => f.weight === "must") ? await partFiles(p, q) : new Map<number, string[]>()
  const now = current()
  if (!now) return false
  const open = (now.findings ?? []).filter(f => f.open && f.weight === "must")
  const applied = applyFindings(now.findings, raw, round, new Set(), false)
  // The wording differs between Angels. The finding is kept either way, only the second repair of the same fault is spared.
  const more = applied.musts.filter(m => !open.some(f => f.n === m.n || sameFault(f.text, m.text) || sameFault(m.text, f.text)))
  const noted = save("quest", { ...now, findings: applied.findings, ...note(now) } as Kept) as Kept
  if (more.length) {
    const fixes = shareOut(noted, more.map(m => ({ text: m.text })), parts)
    // Its author may be repairing already. addRepairTask gives such a fault a worker of its own.
    if (fixes.length) for (const f of fixes) addRepairTask(noted, f.problems, { files: f.files, repo: f.repo, owner: f.owner && !busyAuthor(noted, f.owner.run?.thread) ? f.owner : undefined })
    else addRepairTask(noted, more.map(m => m.text))
  }
  return true
}

const busyAuthor = (q: Kept, thread?: string) => !!thread && tasksOf(fresh(q) ?? q).some(t => t.state !== "done" && t.run?.thread === thread)
