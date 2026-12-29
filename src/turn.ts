export const TURN = { most: 20 * 60_000, train: 30 * 60_000 }

export type Clash = { files: string[]; other?: string; from?: "task" | "quest" | "other" | "clean" }
export type Turn = { at: number; files: string[];  with?: number[];  before?: string }
export type InLine = { n: number; at: number; passed?: boolean; round: number;  low?: boolean; clash?: Clash; turn?: Turn;  joined?: boolean }

const shares = (a: readonly string[], b: readonly string[]) => !a.length || !b.length || a.some(f => b.includes(f))

export function turns(line: readonly InLine[], now: number): { give: number[]; end: number[] } {
  const waiting = line.filter(q => q.clash && !q.turn)
    .sort((a, b) => Number(!!a.low) - Number(!!b.low) || Number(!!b.passed) - Number(!!a.passed) || b.round - a.round || a.at - b.at || a.n - b.n)
  const end = line.filter(q => q.turn && !q.joined && now - q.turn.at > (q.turn.with?.length ? TURN.train : TURN.most) && waiting.some(w => shares(w.clash!.files, q.turn!.files))).map(q => q.n)
  const held = line.filter(q => q.turn && !end.includes(q.n)).map(q => ({ files: q.turn!.files, passed: !!q.passed }))
  const give: number[] = []
  for (const w of waiting) {
    if (held.some(h => (h.passed || !w.passed) && shares(h.files, w.clash!.files))) continue
    give.push(w.n)
    held.push({ files: w.clash!.files, passed: !!w.passed })
  }
  return { give, end }
}

export const TURN_WAIT = "Finished. It waits for its turn to go live, because"
export const turnWhy = (n: number) => `${TURN_WAIT} quest ${n} changes the same places and is just before it.`
