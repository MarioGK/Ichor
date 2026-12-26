/**
 * The train: finished quests that wait for the turn to land go together. The first in line leads, the others ride on its branch: joined
 * once by one agent, tested once, looked at once, landed at once. The guilty one leaves the train, and the others go without it.
 * Only quests that the Angel has passed on their own version ride, so after the join only the join is new. Pure decisions, no store.
 */
export const TRAIN = { most: 4 }

export type Waiting = { n: number; at: number; round: number; passed?: boolean; noRide?: boolean }

/** Who rides with the lead: the nearest to live first, then the oldest. */
export function pickRiders(lead: number, line: readonly Waiting[]): number[] {
  return line.filter(q => q.n !== lead && q.passed && !q.noRide)
    .sort((a, b) => b.round - a.round || a.at - b.at || a.n - b.n).slice(0, TRAIN.most).map(q => q.n)
}

export const RIDE_WAIT = "Finished. It goes live together with"
export const rideWhy = (n: number) => `${RIDE_WAIT} quest ${n}: joined, tested and looked at once for all.`

/** What the Angel or a test says about a rider begins with its number. Everything else belongs to the join, which the lead repairs. */
export function riderFaults(texts: readonly string[], riders: readonly number[]): Map<number, string[]> {
  const out = new Map<number, string[]>()
  for (const t of texts) {
    const n = Number(/^\W*quest\s*#?(\d+)\b/i.exec(t)?.[1])
    if (riders.includes(n)) out.set(n, [...(out.get(n) ?? []), t])
  }
  return out
}

export type Car = { n: number; title: string; wish: string; built?: string }
const said = (c: Car) => `Quest ${c.n} (origin/ichor/q${c.n}), ${c.title}: ${(c.built || c.wish).replace(/\s+/g, " ").trim().slice(0, 300)}`

/** What the one who joins is told. */
export const joinAllWhy = (main: string, B: string, cars: readonly Car[]) => `Join these finished quests into your branch, in this order, each with its own merge commit:
  0. origin/${main}
${cars.map((c, i) => `  ${i + 1}. ${said(c)}`).join("\n")}
  All of them were tried and passed on their own, so nothing of anybody may be lost or changed: where two of them changed the same place, make it do what both want. After each merge read git diff for the files that clashed. An earlier try of this join may stand on origin/${B}-was; take from it what fits.`

/** What the Angel is told about the riders. */
export const carsSay = (cars: readonly Car[]) => `This version also carries ${cars.length === 1 ? "another finished quest" : `${cars.length} other finished quests`}, which you or another Angel passed before they were joined:
${cars.map(c => `- ${said(c)}`).join("\n")}
Try the main thing of each once, and read where the join touched it. Is something of one of them gone or broken by the join, begin that finding with "Quest N:" (its number): then it leaves, and the others go live without it.`
