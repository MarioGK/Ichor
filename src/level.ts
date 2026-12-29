export function levelOf(xp: number): { level: number; have: number; need: number } {
  let level = 1, have = Math.max(0, Math.floor(xp) || 0)
  while (have >= level * 10) have -= level++ * 10
  return { level, have, need: level * 10 }
}

export function pointsFor(x: { hard: boolean; round: number; skill: boolean; memory: boolean }): number {
  const base = x.hard ? 16 : 10
  return Math.max(4, base - 3 * Math.max(0, x.round - 1)) + (x.skill ? 5 : 0) + (x.memory ? 3 : 0)
}

export const memoryRoom = (level: number) => Math.min(80, 40 + 4 * (Math.max(1, level) - 1))

export const AVATARS = 146
