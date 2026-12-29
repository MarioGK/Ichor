/** Start a reviewed plan once. A durable reservation precedes all quest writes.
 * The separate release record opens the whole set only after storage confirms it. */
import { myGod } from "../access.ts"
import { sha, type Me } from "../auth.ts"
import { deletedQuests } from "../deleted-quests.ts"
import type { PlanBrief, PlanDraft } from "../plan-draft.ts"
import { hasPlanDecisionFields } from "../plan-questions.ts"
import { createPrivateOnce, privateTable } from "../private-store.ts"
import { newQuestId } from "../quest-id.ts"
import { looksSecret } from "../secret.ts"
import { confirmWrite, get, newId, save } from "../store.ts"
import { type Kept, sameNums } from "./kept.ts"
import { post } from "./orders.ts"
import { planRelease, type PlanRelease } from "./plan-release.ts"

type Reservation = { by: string; version: number; review: string; release: string; ids: string[] }
const reservations = () => privateTable<Reservation>("plan_launch")
const changed = "The reviewed plan changed. Reopen it before starting."

/** Includes interruptions after reserving the IDs but before every quest was written. */
export function planLaunched(id: string): string[] | undefined {
  return reservations().get(id)?.ids.slice()
}

/** The private draft can miss its final update if the app restarts after release. */
export function planReleased(id: string): string[] | undefined {
  const reservation = reservations().get(id)
  return reservation && planRelease(reservation.release) ? reservation.ids.slice() : undefined
}

function authorize(d: PlanDraft, me: Me) {
  if (me.trying || d.by !== me.id || !d.projects.length || (d.projects.length > 1 && !me.owner))
    throw new Error("This plan is unavailable.")
  for (const id of d.projects) {
    if (myGod(me, id).archived) throw new Error("A selected workspace is archived. Bring it back first.")
  }
}

const goalOf = (b: PlanBrief) => b.goal + "\n\nProof required\n" + b.proof

export function reviewed(d: PlanDraft) {
  const reply = d.turns.at(-1)?.reply
  if (d.busy || reply?.phase !== "review" || hasPlanDecisionFields(reply) || !reply.proof?.trim() ||
      !reply.briefs?.length || reply.briefs.length > 12) throw new Error("Finish reviewing the plan first.")
  const briefs = reply.briefs
  const titles = new Set<string>()
  for (const [i, b] of briefs.entries()) {
    const title = JSON.stringify([b.project, b.title.toLowerCase()])
    if (titles.has(title) || !d.projects.includes(b.project) || !b.title.trim() || !b.goal.trim() || !b.proof.trim() ||
        b.title.length > 120 || goalOf(b).length > 8_000 || looksSecret(b.title) || looksSecret(goalOf(b)) ||
        !Array.isArray(b.after) || new Set(b.after).size !== b.after.length ||
        b.after.some(n => !Number.isInteger(n) || n < 0 || n >= i)) throw new Error(changed)
    titles.add(title)
  }
  // Encode fields in a stable order even when the stored object keys were reordered.
  const data = [d.projects, reply.proof, briefs.map(b => [b.project, b.title, b.goal, b.proof, b.after, !!b.reviewOnly])]
  return { briefs, review: sha(JSON.stringify(data)) }
}

export async function launchPlan(d: PlanDraft, me: Me, recheck?: () => void): Promise<string[]> {
  const verify = () => { authorize(d, me); recheck?.() }
  verify()
  const { briefs, review } = reviewed(d)
  const receipt = reservations().get(d.id) ?? await createPrivateOnce<Reservation>("plan_launch", d.id, {
    by: me.id, version: d.version, review, release: newId(), ids: briefs.map(() => newQuestId()),
  })
  verify()
  const { ids, release } = receipt
  if (receipt.by !== me.id || receipt.version !== d.version || receipt.review !== review ||
      ids.length !== briefs.length || new Set(ids).size !== ids.length) throw new Error(changed)
  // Never recreate a quest deleted after a successful Start.
  if (planRelease(release)) return ids.slice()

  const rows: PlanRelease["rows"] = briefs.map((b, i) => ({ id: ids[i]!, project: b.project, after: b.after }))
  function checkQuest(i: number) {
    const q = get("quest", ids[i]!) as Kept | undefined
    if (deletedQuests().has(ids[i]!) || (q && (q.project !== briefs[i]!.project ||
        q.by !== me.id || q.planHold !== release))) throw new Error("One of the reserved quests is no longer available.")
    const b = briefs[i]!
    if (q && (q.title !== b.title.trim() || q.goal !== goalOf(b).trim() || q.words?.length !== 1 ||
        q.words[0] !== goalOf(b) || !!q.reviewOnly !== !!b.reviewOnly || q.media?.length)) throw new Error(changed)
    return q
  }
  // Allocate local numbers only as each quest is saved, just like ordinary posting.
  // During a restart only the missing reservations need numbers.
  for (const [i, b] of briefs.entries()) {
    const staged = checkQuest(i)
    // A retry may have filled an earlier gap using a new local number.
    const after = b.after.filter(n => rows[n]!.project === b.project).map(n => get("quest", ids[n]!)!.n).sort((a, b) => a - b)
    if (staged) {
      if (!sameNums(staged.after, after)) save("quest", { ...staged, after })
      continue
    }
    const goal = goalOf(b)
    post(myGod(me, b.project), { title: b.title, goal, words: [goal], by: me.id, after },
      { id: ids[i]!, release, reviewOnly: b.reviewOnly })
  }
  await Promise.all(ids.map(id => confirmWrite("quest", id)))
  verify()
  if (!planRelease(release)) {
    if (!ids.every((_, i) => checkQuest(i))) throw new Error("The quest set is incomplete. Retry Start.")
    await createPrivateOnce<PlanRelease>("plan_release", release, { rows })
  }
  return ids.slice()
}
