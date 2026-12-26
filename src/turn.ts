/**
 * The turn to land. A join with main takes an agent minutes, and in that time others landed in the same places, so finished quests were
 * overtaken again and again (quest 49 eight times on 25 December 2026). Now one that clashes gets the turn to be joined, and those that wait
 * for the same places are not joined meanwhile. What the Angel has passed and Git joins cleanly waits for nobody. Pure decisions, no store.
 */
export const TURN = { most: 20 * 60_000, train: 30 * 60_000 }

export type Clash = { files: string[]; other?: string; from?: "task" | "quest" | "other" | "clean" }
export type Turn = { at: number; files: string[]; /** Quests that ride with it, see train.ts. */ with?: number[]; /** Its branch before they were joined. */ before?: string }
export type InLine = { n: number; at: number; passed?: boolean; round: number; /** Made by Ichor out of leftovers: every wish of a person goes first. */ low?: boolean; clash?: Clash; turn?: Turn; /** It is joined, and only its test, the Angel or the way to live is left. */ joined?: boolean }

const shares = (a: readonly string[], b: readonly string[]) => !a.length || !b.length || a.some(f => b.includes(f))

/** Who gets the turn now, and who has had it for too long while somebody waits. */
export function turns(line: readonly InLine[], now: number): { give: number[]; end: number[] } {
  const waiting = line.filter(q => q.clash && !q.turn)
    // Nearest to live first: the Angel has passed it, then the one that has come through more rounds, then the oldest.
    .sort((a, b) => Number(!!a.low) - Number(!!b.low) || Number(!!b.passed) - Number(!!a.passed) || b.round - a.round || a.at - b.at || a.n - b.n)
  // What is joined keeps its turn: at 22:59 on 25 December a train of four lost it in the middle of its test, after 16 minutes in line for a workshop.
  const end = line.filter(q => q.turn && !q.joined && now - q.turn.at > (q.turn.with?.length ? TURN.train : TURN.most) && waiting.some(w => shares(w.clash!.files, q.turn!.files))).map(q => q.n)
  const held = line.filter(q => q.turn && !end.includes(q.n)).map(q => ({ files: q.turn!.files, passed: !!q.passed }))
  const give: number[] = []
  for (const w of waiting) {
    // It waits only for one in the same places, and one that the Angel has passed does not wait for one that still has to be tried.
    if (held.some(h => (h.passed || !w.passed) && shares(h.files, w.clash!.files))) continue
    give.push(w.n)
    held.push({ files: w.clash!.files, passed: !!w.passed })
  }
  return { give, end }
}

export const TURN_WAIT = "Finished. It waits for its turn to go live, because"
export const turnWhy = (n: number) => `${TURN_WAIT} quest ${n} changes the same places and is just before it.`
