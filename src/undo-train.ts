/**
 * Taking back one quest of a train (see train.ts): after landing all of them share one commit, and only some versions belong to one
 * quest alone. This says who went together, which version is a quest's own, and what the quest that takes one out is told.
 * Pure decisions, no store.
 */

/** `with`: the others of the train. `own`: its version before they were joined. `made`: the quest made to take it out. */
export type Train = { with: number[]; own?: string; made?: number }
export type TrainQuest = {
  n: number
  title: string
  goal: string
  project: string
  state: string
  base?: string
  commit?: string
  tip?: string
  passed?: string
  turn?: { with?: number[]; before?: string }
  ride?: number
  train?: Train
}

const TITLE_MOST = 120
const GOAL_MOST = 8000
const WANTED_MOST = 1500

const others = (members: readonly TrainQuest[], n: number) => members.map(m => m.n).filter(x => x !== n).sort((a, b) => a - b)
const trainOf = (members: readonly TrainQuest[], n: number, own?: string): Train => ({ with: others(members, n), ...(own && { own }) })

/** The trains among the quests that land now. Asked just before landing, while `turn` and `ride` still say who rides with whom. */
export function trainsOf(group: readonly TrainQuest[]): Map<number, Train> {
  const out = new Map<number, Train>()
  for (const lead of group) {
    const with_ = lead.turn?.with
    if (!with_?.length) continue
    const riders = group.filter(o => o.project === lead.project && o.ride === lead.n && with_.includes(o.n))
    if (!riders.length) continue
    const members = [lead, ...riders]
    // The lead's `passed` is the joined version by now, so only `turn.before` is its own.
    out.set(lead.n, trainOf(members, lead.n, lead.turn?.before))
    for (const r of riders) out.set(r.n, trainOf(members, r.n, r.passed))
  }
  return out
}

/** The train of a quest that went live before trains were recorded: one commit, and at least one without a `tip`. */
export function foundTrain(q: TrainQuest, all: readonly TrainQuest[]): Map<number, Train> {
  const out = new Map<number, Train>()
  if (q.train || !q.commit) return out
  const members = [q, ...all.filter(o => o.n !== q.n && o.project === q.project && o.commit === q.commit)]
  // A recorded one among them means that the landing was recorded, and the rest went alone.
  if (members.length < 2 || members.every(m => m.tip) || members.some(m => m.train)) return out
  // One with a `tip` gets no `own`: its tip may be the joined version, which holds the others too.
  for (const m of members) out.set(m.n, trainOf(members, m.n, m.tip ? undefined : m.passed))
  return out
}

/** Where its own work ends. For a quest of a train never the joined version. */
export function ownTip(q: TrainQuest): string | undefined {
  if (!q.train) return q.tip
  return q.train.own === q.commit ? undefined : q.train.own
}

/** The quests that went live together with it and are still live as that version. */
export function liveMates(q: TrainQuest, all: readonly TrainQuest[]): { n: number; title: string }[] {
  const with_ = q.train?.with
  if (!with_ || !q.commit) return []
  return all
    .filter(o => o.project === q.project && with_.includes(o.n) && o.commit === q.commit && (o.state === "delivered" || o.state === "going"))
    .sort((a, b) => a.n - b.n)
    .map(o => ({ n: o.n, title: o.title }))
}

/** The quest that was made to take this one out, while it still counts. */
export function madeOf(q: TrainQuest, all: readonly TrainQuest[]): number | undefined {
  const made = q.train?.made
  return made !== undefined && all.some(o => o.project === q.project && o.n === made && o.state !== "stopped") ? made : undefined
}

/** The quest that takes one quest of a train out and keeps the others. */
export function outQuest(q: TrainQuest, mates: readonly { n: number; title: string }[]): { title: string; goal: string; words: string[] } {
  const named = (x: { n: number; title: string }) => x.title ? `quest ${x.n} ("${x.title.slice(0, TITLE_MOST)}")` : `quest ${x.n}`
  const own = ownTip(q)
  const where = own && q.base ? `Its own changes are those from ${q.base} to ${own}.` : "Its own version is not known, so find its changes by what it wanted."
  const last = `For the one who builds it: it went live in version ${q.commit ?? "(not known)"}. ${where}`
  const body = [
    `Take out everything that ${named(q)} changed, and only that.`,
    ...(mates.length ? [`These quests went live together with it and must keep working exactly as now:\n${mates.map(m => `- ${named(m)}`).join("\n")}`] : []),
    "Everything that came later stays too. Stored data stays as it is. Where several quests changed the same place, keep what the others need.",
    `What quest ${q.n} wanted:\n${q.goal.slice(0, WANTED_MOST)}`,
  ].join("\n\n")
  return {
    title: q.title ? `Take quest ${q.n} out: ${q.title}`.slice(0, TITLE_MOST) : `Take quest ${q.n} out`,
    // The last line is never the part that is cut.
    goal: `${body.slice(0, GOAL_MOST - last.length - 2)}\n\n${last}`,
    words: [`Take quest ${q.n} out and keep the others and all newer work.`],
  }
}
