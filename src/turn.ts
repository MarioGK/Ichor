/**
 * The turn to land. A join with main takes an agent minutes, and in that time others landed in the same places, so finished quests were
 * overtaken again and again (quest 49 eight times on 25 December 2026). Now a finished quest that clashes gets the turn: until it is live
 * nothing lands that would clash with it, and those that wait for the turn are not joined meanwhile. Pure decisions, no store.
 */
export const TURN = { most: 20 * 60_000, train: 30 * 60_000 }

export type Clash = { files: string[]; other?: string; from?: "task" | "quest" | "other" | "clean" }
export type Turn = { at: number; files: string[]; /** Quests that ride with it, see train.ts. */ with?: number[]; /** Its branch before they were joined. */ before?: string; /** How many finished ones went live before it in the same places. */ let?: number }
export type InLine = { n: number; at: number; passed?: boolean; round: number; clash?: Clash; turn?: Turn }

const shares = (a: readonly string[], b: readonly string[]) => !a.length || !b.length || a.some(f => b.includes(f))

/**
 * Something that is ready lands in seconds, so it goes before one that still has minutes to go, though that one has to be joined once more.
 * Only when the turn is nearly over, or when two have gone before it already, does it wait. Without that end nothing went live for 19 minutes.
 */
export const keepsTurn = (h: { state: string; proven: boolean; turn?: Turn }) => h.state === "pushing" || h.proven || (h.turn?.let ?? 0) >= 2

/** Who gets the turn now, and who has had it for too long while somebody waits. `ready` says that a finished quest is held up by a turn. */
export function turns(line: readonly InLine[], now: number, ready = false): { give: number[]; end: number[] } {
  const waiting = line.filter(q => q.clash && !q.turn)
    // Nearest to live first: the Angel has passed it, then the one that has come through more rounds, then the oldest.
    .sort((a, b) => Number(!!b.passed) - Number(!!a.passed) || b.round - a.round || a.at - b.at || a.n - b.n)
  const end = line.filter(q => q.turn && now - q.turn.at > (q.turn.with?.length ? TURN.train : TURN.most) && (ready || waiting.some(w => shares(w.clash!.files, q.turn!.files)))).map(q => q.n)
  const held = line.filter(q => q.turn && !end.includes(q.n)).map(q => q.turn!.files)
  const give: number[] = []
  for (const w of waiting) {
    // One whose places nobody of the others touches needs to wait for nobody.
    if (held.some(files => shares(files, w.clash!.files))) continue
    give.push(w.n)
    held.push(w.clash!.files)
  }
  return { give, end }
}

export const TURN_WAIT = "Finished. It waits for its turn to go live, because"
export const turnWhy = (n: number) => `${TURN_WAIT} quest ${n} changes the same places and is just before it.`

/** Bash: says for each quest in GROUP ("number commit") what it changes, and whether it would clash with one that has the turn (TURNS, "number branch"). */
export const IN_THE_WAY = `while read -r n c; do
  [ -n "$n" ] || continue
  git cat-file -e "$c^{commit}" 2>/dev/null || git fetch -q origin "$c" 2>/dev/null || true
  git diff --name-only "origin/$MAIN...$c" 2>/dev/null | head -400 | sed "s/^/@file $n /"
done <<< "$GROUP"
while read -r h b; do
  [ -n "$h" ] || continue
  git merge-tree --write-tree "origin/$MAIN" "origin/$b" >/dev/null 2>&1 || continue
  echo "@joined $h"
  while read -r n c; do
    [ -n "$n" ] || continue
    rc=0; git merge-tree --write-tree "$c" "origin/$b" >/dev/null 2>&1 || rc=$?
    [ "$rc" -ne 1 ] || echo "@way $n $h"
  done <<< "$GROUP"
done <<< "$TURNS"`

/** Which quests of a group have to let another one go first: once that one is joined, Git says it exactly; while it is being joined, its clashing files do. */
export function inTheWay(out: string, holders: readonly { n: number; files: readonly string[] }[]): Map<number, number> {
  const way = new Map<number, number>()
  for (const m of out.matchAll(/^@way (\d+) (\d+)$/gm)) way.set(Number(m[1]), Number(m[2]))
  const joined = new Set([...out.matchAll(/^@joined (\d+)$/gm)].map(m => Number(m[1])))
  for (const h of holders) if (!joined.has(h.n)) for (const m of out.matchAll(/^@file (\d+) (.+)$/gm))
    if (Number(m[1]) !== h.n && h.files.includes(m[2]!.trim()) && !way.has(Number(m[1]))) way.set(Number(m[1]), h.n)
  return way
}
