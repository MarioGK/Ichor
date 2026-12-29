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

export function trainsOf(group: readonly TrainQuest[]): Map<number, Train> {
  const out = new Map<number, Train>()
  for (const lead of group) {
    const with_ = lead.turn?.with
    if (!with_?.length) continue
    const riders = group.filter(o => o.project === lead.project && o.ride === lead.n && with_.includes(o.n))
    if (!riders.length) continue
    const members = [lead, ...riders]
    out.set(lead.n, trainOf(members, lead.n, lead.turn?.before))
    for (const r of riders) out.set(r.n, trainOf(members, r.n, r.passed))
  }
  return out
}

export function foundTrain(q: TrainQuest, all: readonly TrainQuest[]): Map<number, Train> {
  const out = new Map<number, Train>()
  if (q.train || !q.commit) return out
  const members = [q, ...all.filter(o => o.n !== q.n && o.project === q.project && o.commit === q.commit)]
  if (members.length < 2 || members.every(m => m.tip) || members.some(m => m.train)) return out
  for (const m of members) out.set(m.n, trainOf(members, m.n, m.tip ? undefined : m.passed))
  return out
}

export function ownTip(q: TrainQuest): string | undefined {
  if (!q.train) return q.tip
  return q.train.own === q.commit ? undefined : q.train.own
}

export function liveMates(q: TrainQuest, all: readonly TrainQuest[]): { n: number; title: string }[] {
  const with_ = q.train?.with
  if (!with_ || !q.commit) return []
  return all
    .filter(o => o.project === q.project && with_.includes(o.n) && o.commit === q.commit && (o.state === "delivered" || o.state === "going"))
    .sort((a, b) => a.n - b.n)
    .map(o => ({ n: o.n, title: o.title }))
}

export function madeOf(q: TrainQuest, all: readonly TrainQuest[]): number | undefined {
  const made = q.train?.made
  return made !== undefined && all.some(o => o.project === q.project && o.n === made && o.state !== "stopped") ? made : undefined
}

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
    goal: `${body.slice(0, GOAL_MOST - last.length - 2)}\n\n${last}`,
    words: [`Take quest ${q.n} out and keep the others and all newer work.`],
  }
}
