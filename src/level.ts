/** What a level is made of. Pure, without imports, because the page counts with it too. */

/** From level n to the next one it takes 10 × n points, so the first delivery is felt and later levels take more. */
export function levelOf(xp: number): { level: number; have: number; need: number } {
  let level = 1, have = Math.max(0, Math.floor(xp) || 0)
  while (have >= level * 10) have -= level++ * 10
  return { level, have, need: level * 10 }
}

/** Points of one delivery: only what Ichor can check. A quest that came back counts less, but never nothing. */
export function pointsFor(x: { hard: boolean; round: number; skill: boolean; memory: boolean }): number {
  const base = x.hard ? 16 : 10
  return Math.max(4, base - 3 * Math.max(0, x.round - 1)) + (x.skill ? 5 : 0) + (x.memory ? 3 : 0)
}

/** A higher level has room for more notes. */
export const memoryRoom = (level: number) => Math.min(80, 40 + 4 * (Math.max(1, level) - 1))

/** How many faces there are: the beings in src/web/game/sigil/being.ts, counted from 1. A test holds both together. */
export const AVATARS = 146
